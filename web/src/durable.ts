import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ImageContent, ModelThinkingLevel, TextContent } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import {
  AgentDoc,
  createRegistry,
  Harness,
  LiveDoc,
  type AgentChange,
  type Conversation,
  type ConversationId,
  type EntryId,
  type HarnessSettings,
  type ModelRef,
  type Report,
  type Storage,
  type SubmissionId,
  type UserInput,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { createFitImagesExtension, fitImage } from "@earendil-works/pi-durable/images/fit";
import { createNodePiImages } from "@earendil-works/pi-durable/images/pi-images/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import {
  createCodingTools,
  imageLimits,
  type ImageProcessor,
} from "@earendil-works/pi-durable/tools";
import { SandboxEnvPool } from "./env-pool.ts";
import { createOrchestratorExtension } from "./extensions/orchestrator.ts";
import { createSbxContextExtension, SbxSessionDoc } from "./extensions/sbx-context.ts";
import { createUnslothAutoloadExtension } from "./extensions/unsloth-autoload.ts";
import {
  createWebAccessExtension,
  type CreateWebAccessExtensionOptions,
} from "./extensions/web-access.ts";
import { defaultDurableDbPath, type HostDB } from "./host-db.ts";
import { decodeImageBase64, type MediaStore } from "./media.ts";
import {
  createHostModels,
  DEFAULT_MODEL,
  DEFAULT_MODEL_REF,
  formatModelRef,
  parseModelSpec,
} from "./models.ts";
import {
  extractLatestPreviewFromView,
  projectConversationView,
  projectEntries,
} from "./projection.ts";
import { uploadSandboxImage } from "./sbx.ts";
import type {
  ChatItem,
  DurableViewSnapshot,
  LogEntry,
  SessionSummary,
} from "./types.ts";
import type { ensureUnslothModelLoaded } from "./unsloth.ts";

export interface SandboxStreamEvent {
  event: string;
  data: unknown;
}

type SandboxSubscriber = (evt: SandboxStreamEvent) => void;

export interface DurableRuntimeOptions {
  hostDb: HostDB;
  media: MediaStore;
  durableDbPath?: string;
  /** Injectable Storage for unit tests (e.g. MemoryStorage). */
  storage?: Storage;
  /** Injectable MutableModels for unit tests. */
  models?: MutableModels;
  /** Injectable SandboxEnvPool. */
  envPool?: SandboxEnvPool;
  /** Injectable per-sandbox ExecutionEnv factory for tests (overrides envPool). */
  envFactory?: (
    sandboxName: string,
    cwd: string
  ) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
  /**
   * Image processor for `read` and user uploads.
   * - `undefined` (default): initializes `createNodePiImages()`
   * - `null`: disables WASM image processor (fast for tests)
   * - custom `ImageProcessor`: uses the provided processor
   */
  images?: ImageProcessor | null;
  /** Injectable MCP client factory for web-access tests. */
  webAccessClientFactory?: CreateWebAccessExtensionOptions["getClientForSandbox"];
  /** Injectable Unsloth autoloader for tests. */
  ensureUnslothLoadedFn?: typeof ensureUnslothModelLoaded;
  /** Injectable image upload helper for tests. */
  uploadSandboxImageFn?: typeof uploadSandboxImage;
  repoRoot?: string;
  kitsDir?: string;
  settings?: HarnessSettings;
}

export interface SubmitImageInput {
  data: string;
  mimeType?: string;
  name?: string;
}

const INLINE_IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);

const VALID_THINKING_LEVELS = new Set<ModelThinkingLevel>([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

function parseThinkingLevel(raw: unknown): ModelThinkingLevel | null | undefined {
  if (raw === undefined) return undefined;
  if (raw === null || raw === "") return null;
  if (typeof raw === "string" && VALID_THINKING_LEVELS.has(raw as ModelThinkingLevel)) {
    return raw as ModelThinkingLevel;
  }
  throw new Error(
    `Invalid thinkingLevel '${String(raw)}'. Expected one of: ${[...VALID_THINKING_LEVELS].join(", ")}`
  );
}

function formatReport(report: Report): string {
  const errMsg =
    report.error instanceof Error ? report.error.message : String(report.error ?? "unknown error");
  switch (report.kind) {
    case "task_faulted":
      return `Durable task ${report.task.kind}#${report.task.id} faulted (${report.reason}): ${errMsg}`;
    case "task_interrupted":
      return `Durable task ${report.task.kind}#${report.task.id} interrupted (${report.reason}, restarts=${report.restarts}): ${errMsg}`;
    case "extension_error":
      return `Extension error${report.extension ? ` (${report.extension})` : ""}: ${errMsg}`;
    case "storage_failed":
      return `Durable storage failure: ${errMsg}`;
    case "host_error":
      return `Host callback error (${report.callback}): ${errMsg}`;
    default:
      return `Durable report (${report.kind}): ${errMsg}`;
  }
}

function reportConversationId(report: Report): number | null {
  if ("task" in report && report.task) return report.task.conversationId;
  if ("conversationId" in report && typeof report.conversationId === "number") {
    return report.conversationId;
  }
  return null;
}

export class DurableRuntime {
  readonly hostDb: HostDB;
  readonly media: MediaStore;
  readonly models: MutableModels;
  readonly envPool: SandboxEnvPool;
  readonly harness: Harness;
  private readonly images: ImageProcessor | undefined;
  private readonly envFactory?: DurableRuntimeOptions["envFactory"];
  private readonly uploadSandboxImageFn: typeof uploadSandboxImage;
  private readonly subscribers = new Map<string, Set<SandboxSubscriber>>();
  private readonly transientStatus = new Map<number, string>();
  private readonly activeWatchStops = new Set<() => void>();
  private closed = false;

  private constructor(params: {
    hostDb: HostDB;
    media: MediaStore;
    models: MutableModels;
    envPool: SandboxEnvPool;
    harness: Harness;
    images: ImageProcessor | undefined;
    envFactory?: DurableRuntimeOptions["envFactory"];
    uploadSandboxImageFn: typeof uploadSandboxImage;
  }) {
    this.hostDb = params.hostDb;
    this.media = params.media;
    this.models = params.models;
    this.envPool = params.envPool;
    this.harness = params.harness;
    this.images = params.images;
    this.envFactory = params.envFactory;
    this.uploadSandboxImageFn = params.uploadSandboxImageFn;
  }

  static async open(opts: DurableRuntimeOptions): Promise<DurableRuntime> {
    const models = opts.models ?? createHostModels();
    const durablePath = opts.durableDbPath ?? defaultDurableDbPath(opts.hostDb.path);
    let storage: Storage;
    if (opts.storage) {
      storage = opts.storage;
    } else {
      mkdirSync(dirname(durablePath), { recursive: true });
      storage = await openNodeSqliteStorage(durablePath);
    }

    let images: ImageProcessor | undefined;
    if (opts.images === null) {
      images = undefined;
    } else if (opts.images) {
      images = opts.images;
    } else {
      try {
        images = await createNodePiImages();
      } catch {
        images = undefined;
      }
    }

    let runtimeRef: DurableRuntime | null = null;

    const envPool =
      opts.envPool ??
      new SandboxEnvPool({
        onLog: (sandboxName, text) => {
          const cleaned = text.trim();
          if (cleaned) {
            runtimeRef?.log(sandboxName, "system", `[pi-env] ${cleaned}`);
          }
        },
      });

    const registry = createRegistry();
    registry.install(createCodingTools(images ? { images } : undefined));
    if (images) {
      registry.install(createFitImagesExtension(images));
    }
    registry.install(
      createSbxContextExtension({
        repoRoot: opts.repoRoot,
        kitsDir: opts.kitsDir,
      })
    );
    registry.install(
      createWebAccessExtension({
        envPool,
        getClientForSandbox: opts.webAccessClientFactory,
      })
    );
    registry.install(
      createUnslothAutoloadExtension({
        models,
        ensureLoadedFn: opts.ensureUnslothLoadedFn,
        onStatus: (sandboxName, conversationId, message) => {
          runtimeRef?.setTransientStatus(sandboxName, conversationId, message);
        },
      })
    );
    registry.install(
      createOrchestratorExtension({
        hostDb: opts.hostDb,
        getHarness: () => runtimeRef?.harness ?? null,
        onSessionsChanged: (sandboxName) => {
          runtimeRef?.broadcastSessions(sandboxName);
        },
      })
    );

    const defaultSettings: HarnessSettings = {
      compaction: {
        enabled: true,
        reserveTokens: 16_384,
        keepRecentTokens: 20_000,
        backgroundTokens: 32_768,
      },
      retry: {
        enabled: true,
        maxRetries: 3,
      },
      progress: {
        partialIntervalMs: 100,
        outputIntervalMs: 100,
        persistWithinMs: 1_000,
      },
      toolExecution: "parallel",
      afterFailedRun: "keep",
    };

    const mergedSettings: HarnessSettings = {
      ...defaultSettings,
      ...opts.settings,
      compaction: {
        ...defaultSettings.compaction,
        ...opts.settings?.compaction,
      },
      retry: {
        ...defaultSettings.retry,
        ...opts.settings?.retry,
      },
      progress: {
        ...defaultSettings.progress,
        ...opts.settings?.progress,
      },
    };

    const harness = await Harness.open(
      storage,
      {
        models: () => models,
        registry,
        settings: mergedSettings,
        env: async (target, context) => {
          const session = await target.read.snapshot(
            SbxSessionDoc,
            target.conversationId,
            context
          );
          const sandboxName = session?.sandboxName;
          if (!sandboxName) return undefined;
          const cwd = target.cwd || "/home/agent/workspace";
          if (opts.envFactory) {
            return opts.envFactory(sandboxName, cwd);
          }
          return envPool.getEnv(sandboxName, cwd);
        },
        onReport: (report) => {
          const msg = formatReport(report);
          const convId = reportConversationId(report);
          const session = convId !== null ? opts.hostDb.getSession(convId) : null;
          if (session) {
            runtimeRef?.log(session.sandbox_name, "stderr", msg);
          } else {
            console.error(`[sbx-web durable] ${msg}`);
          }
        },
      },
      BACKGROUND_CONTEXT
    );

    const runtime = new DurableRuntime({
      hostDb: opts.hostDb,
      media: opts.media,
      models,
      envPool,
      harness,
      images,
      envFactory: opts.envFactory,
      uploadSandboxImageFn: opts.uploadSandboxImageFn ?? uploadSandboxImage,
    });
    runtimeRef = runtime;

    harness.resume();
    return runtime;
  }

  // --- Event pub/sub (logs & transient status) ---

  subscribe(sandboxName: string, fn: SandboxSubscriber): () => void {
    let set = this.subscribers.get(sandboxName);
    if (!set) {
      set = new Set();
      this.subscribers.set(sandboxName, set);
    }
    set.add(fn);
    return () => {
      set?.delete(fn);
      if (set && set.size === 0) {
        this.subscribers.delete(sandboxName);
      }
    };
  }

  publish(sandboxName: string, event: string, data: unknown): void {
    const set = this.subscribers.get(sandboxName);
    if (!set) return;
    for (const fn of set) {
      try {
        fn({ event, data });
      } catch {
        // ignore broken listener
      }
    }
  }

  log(sandboxName: string, stream: LogEntry["stream"], line: string): LogEntry {
    const entry = this.hostDb.appendLog(sandboxName, stream, line);
    this.publish(sandboxName, "log", entry);
    return entry;
  }

  setTransientStatus(sandboxName: string, conversationId: number, message: string | null): void {
    if (message) {
      this.transientStatus.set(conversationId, message);
    } else {
      this.transientStatus.delete(conversationId);
    }
    this.publish(sandboxName, "status", {
      sessionId: conversationId,
      statusMessage: message,
    });
  }

  getTransientStatus(conversationId: number): string | null {
    return this.transientStatus.get(conversationId) ?? null;
  }

  broadcastSessions(sandboxName: string): void {
    if (!this.subscribers.has(sandboxName)) return;
    void this.listSessions(sandboxName)
      .then((sessions) => {
        const activeSessionId = this.hostDb.getSandbox(sandboxName)?.active_conversation_id ?? null;
        this.publish(sandboxName, "sessions", { activeSessionId, sessions });
      })
      .catch(() => {});
  }

  async getExecutionEnv(sandboxName: string, cwd: string): Promise<ExecutionEnv | undefined> {
    if (this.envFactory) {
      return this.envFactory(sandboxName, cwd);
    }
    if (this.envPool.hasConnection(sandboxName)) {
      return this.envPool.getEnv(sandboxName, cwd);
    }
    return undefined;
  }

  // --- Helpers ---

  private resolveModelContextWindow(modelSpec: string | null): number | null {
    const ref = parseModelSpec(modelSpec);
    if (!ref) return null;
    const found = this.models.getModel(ref.provider, ref.modelId);
    return found?.contextWindow ?? null;
  }

  private async getConversationOrThrow(convId: number): Promise<Conversation> {
    const conv = await this.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
    if (!conv) {
      const err = new Error(`Session ${convId} not found`);
      (err as Error & { status?: number }).status = 404;
      throw err;
    }
    return conv;
  }

  private async verifySandboxSession(sandboxName: string, convId: number): Promise<Conversation> {
    const row = this.hostDb.getSession(convId);
    if (!row || row.sandbox_name !== sandboxName) {
      const err = new Error(`Session ${convId} not found in sandbox '${sandboxName}'`);
      (err as Error & { status?: number }).status = 404;
      throw err;
    }
    return this.getConversationOrThrow(convId);
  }

  // --- Session CRUD ---

  async ensureDefaultSession(
    sandboxName: string,
    opts?: {
      model?: string | null;
      cwd?: string | null;
      profile?: string | null;
    }
  ): Promise<number> {
    const sbx = this.hostDb.getSandbox(sandboxName);
    if (sbx?.active_conversation_id) {
      const sessionRow = this.hostDb.getSession(sbx.active_conversation_id);
      if (sessionRow && sessionRow.sandbox_name === sandboxName && !sessionRow.archived) {
        const conv = await this.harness.conversation(
          sbx.active_conversation_id as ConversationId,
          BACKGROUND_CONTEXT
        );
        if (conv) return conv.id;
      }
    }

    const existing = this.hostDb.listSessions(sandboxName);
    const ordered = [
      ...existing.filter((r) => r.kind === "user"),
      ...existing.filter((r) => r.kind !== "user"),
    ];
    for (const row of ordered) {
      const conv = await this.harness.conversation(
        row.conversation_id as ConversationId,
        BACKGROUND_CONTEXT
      );
      if (conv) {
        this.hostDb.setActiveConversation(sandboxName, conv.id);
        return conv.id;
      }
    }

    const created = await this.createSession(sandboxName, {
      title: "Main",
      model: opts?.model ?? sbx?.model ?? DEFAULT_MODEL,
      cwd: opts?.cwd ?? sbx?.working_dir ?? "/home/agent/workspace",
      profile: opts?.profile !== undefined ? opts.profile : (sbx?.profile ?? null),
    });
    return created.id;
  }

  async createSession(
    sandboxName: string,
    opts?: {
      title?: string | null;
      model?: string | null;
      thinkingLevel?: ModelThinkingLevel | null;
      cwd?: string | null;
      profile?: string | null;
      forkFromSessionId?: number | null;
      forkFromEntryId?: number | null;
    }
  ): Promise<SessionSummary> {
    const sbx = this.hostDb.getSandbox(sandboxName);
    const existingCount = this.hostDb.listSessions(sandboxName).length;
    const title =
      opts?.title && opts.title.trim()
        ? opts.title.trim().slice(0, 80)
        : existingCount === 0
          ? "Main"
          : `Thread ${existingCount + 1}`;
    const effectiveModel = opts?.model ?? sbx?.model ?? DEFAULT_MODEL;
    const modelRef: ModelRef = parseModelSpec(effectiveModel) ?? DEFAULT_MODEL_REF;
    const cwd = opts?.cwd || sbx?.working_dir || "/home/agent/workspace";
    const profile = opts?.profile !== undefined ? opts.profile : (sbx?.profile ?? null);
    const now = Date.now();

    const agentChange: AgentChange = {
      model: modelRef,
      cwd,
      ...(opts?.thinkingLevel !== undefined ? { thinkingLevel: opts.thinkingLevel } : {}),
    };

    const init = async (tx: Parameters<Parameters<Harness["commit"]>[0]>[0], convId: ConversationId) => {
      const doc = await tx.doc(SbxSessionDoc, convId);
      doc.sandboxName = sandboxName;
      doc.profile = profile;
      doc.title = title;
      doc.createdAt = now;
      doc.parentConversationId = opts?.forkFromSessionId ?? null;
      doc.kind = "user";
      doc.workerName = null;
      doc.depth = 0;
    };

    let conv: Conversation;
    if (opts?.forkFromSessionId && opts?.forkFromEntryId) {
      const parent = await this.verifySandboxSession(sandboxName, opts.forkFromSessionId);
      conv = await parent.fork(
        opts.forkFromEntryId as EntryId,
        {
          ownership: { kind: "ownerless" },
          agent: agentChange,
          init,
        },
        BACKGROUND_CONTEXT
      );
    } else {
      conv = await this.harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: agentChange,
          init,
        },
        BACKGROUND_CONTEXT
      );
    }

    this.hostDb.upsertSession({
      conversation_id: conv.id,
      sandbox_name: sandboxName,
      title,
      parent_conversation_id: opts?.forkFromSessionId ?? null,
      kind: "user",
    });
    if (sbx) {
      this.hostDb.setActiveConversation(sandboxName, conv.id);
    } else {
      this.hostDb.upsertSandbox({
        name: sandboxName,
        profile,
        model: formatModelRef(modelRef),
        working_dir: cwd,
        active_conversation_id: conv.id,
      });
    }

    return {
      id: conv.id,
      title,
      parentConversationId: opts?.forkFromSessionId ?? null,
      kind: "user",
      busy: false,
      model: formatModelRef(modelRef),
      thinkingLevel: opts?.thinkingLevel ?? null,
      lastPreview: null,
      createdAt: now,
      updatedAt: now,
      isActive: true,
    };
  }

  async listSessions(sandboxName: string): Promise<SessionSummary[]> {
    const sbx = this.hostDb.getSandbox(sandboxName);
    const activeId = sbx?.active_conversation_id ?? null;
    const rows = this.hostDb.listSessions(sandboxName);

    const summaries: SessionSummary[] = [];
    for (const row of rows) {
      const convId = row.conversation_id as ConversationId;
      const [live, agent] = await Promise.all([
        this.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT).catch(() => undefined),
        this.harness.snapshot(AgentDoc, convId, BACKGROUND_CONTEXT).catch(() => undefined),
      ]);
      const busy = Boolean(live?.run);
      const model = formatModelRef(agent?.model) ?? sbx?.model ?? DEFAULT_MODEL;
      const thinkingLevel = agent?.thinkingLevel ?? null;

      let lastPreview: string | null = null;
      const conv = await this.harness.conversation(convId, BACKGROUND_CONTEXT).catch(() => undefined);
      if (conv) {
        try {
          const watch = await conv.watch(BACKGROUND_CONTEXT, { min: 6, max: 12 });
          lastPreview = extractLatestPreviewFromView(watch.value);
          await watch.stop();
        } catch {
          // ignore
        }
      }

      summaries.push({
        id: row.conversation_id,
        title: row.title,
        parentConversationId: row.parent_conversation_id,
        kind: row.kind,
        busy,
        model,
        thinkingLevel,
        lastPreview,
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        isActive: activeId === row.conversation_id,
      });
    }

    return summaries;
  }

  async isSandboxBusy(sandboxName: string): Promise<boolean> {
    const rows = this.hostDb.listSessions(sandboxName);
    for (const row of rows) {
      const live = await this.harness
        .snapshot(LiveDoc, row.conversation_id as ConversationId, BACKGROUND_CONTEXT)
        .catch(() => undefined);
      if (live?.run) return true;
    }
    return false;
  }

  async getSandboxLastPreview(sandboxName: string): Promise<string | null> {
    const sbx = this.hostDb.getSandbox(sandboxName);
    const rows = this.hostDb.listSessions(sandboxName);
    const targetId = sbx?.active_conversation_id ?? rows[0]?.conversation_id ?? null;
    if (!targetId) return null;
    const conv = await this.harness
      .conversation(targetId as ConversationId, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    if (!conv) return null;
    try {
      const watch = await conv.watch(BACKGROUND_CONTEXT, { min: 6, max: 12 });
      const preview = extractLatestPreviewFromView(watch.value);
      await watch.stop();
      return preview;
    } catch {
      return null;
    }
  }

  async updateSession(
    sandboxName: string,
    convId: number,
    patch: {
      title?: string;
      model?: string | null;
      thinkingLevel?: unknown;
      maxTurns?: number | null;
      active?: boolean;
    }
  ): Promise<SessionSummary> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    const sbx = this.hostDb.getSandbox(sandboxName);

    if (typeof patch.title === "string" && patch.title.trim()) {
      const nextTitle = patch.title.trim().slice(0, 80);
      this.hostDb.updateSessionTitle(convId, nextTitle);
      await conv.commit(async (tx) => {
        const doc = await tx.doc(SbxSessionDoc, conv.id);
        doc.title = nextTitle;
      }, BACKGROUND_CONTEXT);
    }

    const agentPatch: Record<string, unknown> = {};
    let hasAgentPatch = false;

    if (patch.model !== undefined) {
      if (patch.model === null || patch.model === "") {
        agentPatch.model = DEFAULT_MODEL_REF;
      } else {
        const ref = parseModelSpec(patch.model);
        if (!ref) {
          throw new Error(`Invalid model specification: '${patch.model}'`);
        }
        agentPatch.model = ref;
      }
      hasAgentPatch = true;
    }

    if (patch.thinkingLevel !== undefined) {
      agentPatch.thinkingLevel = parseThinkingLevel(patch.thinkingLevel);
      hasAgentPatch = true;
    }

    if (patch.maxTurns !== undefined) {
      agentPatch.maxTurns = patch.maxTurns;
      hasAgentPatch = true;
    }

    if (hasAgentPatch) {
      await conv.configure(agentPatch as AgentChange, BACKGROUND_CONTEXT);
      if (patch.model !== undefined && sbx && sbx.active_conversation_id === convId) {
        this.hostDb.updateSandboxSettings(sandboxName, {
          model: patch.model || DEFAULT_MODEL,
        });
      }
    }

    if (patch.active === true) {
      this.hostDb.setActiveConversation(sandboxName, convId);
    }

    this.hostDb.touchSession(convId);
    const sessions = await this.listSessions(sandboxName);
    const updated = sessions.find((s) => s.id === convId);
    if (!updated) {
      throw new Error(`Session ${convId} not found`);
    }
    return updated;
  }

  async deleteSession(
    sandboxName: string,
    convId: number
  ): Promise<{ ok: true; activeSessionId: number | null }> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    // Abort both foreground runs and any background worker anchors owned by this session
    await conv.abort(BACKGROUND_CONTEXT, { background: true }).catch(() => {});
    this.hostDb.archiveSession(convId);
    const remaining = this.hostDb.listSessions(sandboxName);
    const nextActive = remaining[0]?.conversation_id ?? null;
    const sbx = this.hostDb.getSandbox(sandboxName);
    if (sbx && sbx.active_conversation_id === convId) {
      this.hostDb.setActiveConversation(sandboxName, nextActive);
    }
    this.broadcastSessions(sandboxName);
    return { ok: true, activeSessionId: nextActive };
  }

  // --- Messaging & Durable Operations ---

  async submitMessage(
    sandboxName: string,
    convId: number,
    opts: {
      prompt: string;
      images?: SubmitImageInput[];
      model?: string | null;
      thinkingLevel?: unknown;
      whenBusy?: "steer" | "followUp";
      requestId?: string;
      workingDir?: string;
    }
  ): Promise<{ sessionId: number; submissionId: number; queued: boolean }> {
    const conv = await this.verifySandboxSession(sandboxName, convId);

    // Apply optional model / thinkingLevel change before submitting
    const agentChange: Record<string, unknown> = {};
    let shouldConfigure = false;
    if (opts.model !== undefined && opts.model !== null && opts.model.trim()) {
      const ref = parseModelSpec(opts.model);
      if (!ref) {
        throw new Error(`Invalid model specification: '${opts.model}'`);
      }
      agentChange.model = ref;
      shouldConfigure = true;
      this.hostDb.updateSandboxSettings(sandboxName, { model: formatModelRef(ref) });
    }
    if (opts.thinkingLevel !== undefined) {
      agentChange.thinkingLevel = parseThinkingLevel(opts.thinkingLevel);
      shouldConfigure = true;
    }
    if (opts.workingDir) {
      agentChange.cwd = opts.workingDir;
      shouldConfigure = true;
    }
    if (shouldConfigure) {
      await conv.configure(agentChange as AgentChange, BACKGROUND_CONTEXT);
    }

    const rawImages = opts.images ?? [];
    let content: UserInput;

    if (rawImages.length === 0) {
      content = opts.prompt;
    } else {
      const agent = await conv.agent(BACKGROUND_CONTEXT);
      const resolvedModel = agent.model
        ? this.models.getModel(agent.model.provider, agent.model.modelId)
        : undefined;
      const limits = imageLimits(resolvedModel);

      const blocks: Array<TextContent | ImageContent> = [];
      const uploadedPaths: string[] = [];
      const notes: string[] = [];
      const env = await this.getExecutionEnv(
        sandboxName,
        opts.workingDir || agent.cwd || "/home/agent/workspace"
      );

      for (const item of rawImages) {
        if (typeof item.data !== "string" || !item.data.trim()) {
          throw new Error("Each attached image must include base64 data");
        }
        const imgName = item.name?.trim() || "image.png";
        const { bytes, mimeType } = decodeImageBase64(item.data, item.mimeType);

        // Upload original full-res file into /tmp/sbx-uploads/ so bash/python/read can also access it
        let remotePath: string | null = null;
        try {
          remotePath = await this.uploadSandboxImageFn(sandboxName, imgName, bytes, env);
          uploadedPaths.push(remotePath);
        } catch {
          // Non-fatal if sandbox isn't reachable yet; inline image still goes to the model
        }

        // Persist display copy on host MediaStore
        this.media.saveBytes({
          sandboxName,
          bytes,
          mimeType,
          alt: imgName,
          ...(remotePath ? { path: remotePath } : {}),
        });

        // Fit image for LLM transcript
        if (this.images) {
          const fitted = await fitImage(bytes, mimeType, limits, this.images);
          if (fitted.kind === "fitted") {
            blocks.push(fitted.image);
            notes.push(...fitted.notes);
          } else {
            notes.push(fitted.note);
          }
        } else if (INLINE_IMAGE_TYPES.has(mimeType)) {
          blocks.push({
            type: "image",
            data: Buffer.from(bytes).toString("base64"),
            mimeType,
          });
        } else {
          notes.push(`Image '${imgName}' (${mimeType}) was saved at ${remotePath || "sandbox"}`);
        }
      }

      const textParts: string[] = [];
      if (uploadedPaths.length > 0) {
        textParts.push(...uploadedPaths.map((p) => `[Attached image: ${p}]`));
      }
      if (notes.length > 0) {
        textParts.push(...notes);
      }
      textParts.push(opts.prompt || "Please inspect the attached image(s).");
      blocks.push({ type: "text", text: textParts.join("\n") });
      content = blocks;
    }

    const whenBusy = opts.whenBusy === "steer" ? "steer" : "followUp";
    const submission = await conv.submit(
      {
        type: "input",
        content,
        whenBusy,
        ...(opts.requestId ? { requestId: opts.requestId } : {}),
      },
      BACKGROUND_CONTEXT
    );

    const status = await submission.status(BACKGROUND_CONTEXT);

    // Auto-title generic threads from first prompt
    const sessionRow = this.hostDb.getSession(convId);
    if (
      sessionRow &&
      opts.prompt &&
      (sessionRow.title === "Main" || /^Thread \d+$/.test(sessionRow.title))
    ) {
      const autoTitle = opts.prompt.replace(/\s+/g, " ").trim().slice(0, 48);
      if (autoTitle) {
        this.hostDb.updateSessionTitle(convId, autoTitle);
      }
    }

    this.hostDb.touchSession(convId);
    this.hostDb.touchSandbox(sandboxName);

    return {
      sessionId: convId,
      submissionId: submission.id,
      queued: status.status === "queued",
    };
  }

  async withdrawSubmission(
    sandboxName: string,
    convId: number,
    submissionId: number
  ): Promise<{ ok: boolean; status: "aborted" | "already_placed" | "settled" | "not_found" }> {
    await this.verifySandboxSession(sandboxName, convId);
    const result = await this.harness.abortSubmission(
      submissionId as SubmissionId,
      BACKGROUND_CONTEXT,
      convId as ConversationId
    );
    return { ok: result === "aborted", status: result };
  }

  async abortSession(
    sandboxName: string,
    convId: number,
    opts?: { includeBackground?: boolean }
  ): Promise<{ ok: true; cancelled: boolean; withdrawn: number }> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    const liveBefore = await this.harness
      .snapshot(LiveDoc, conv.id, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    const wasBusy = Boolean(liveBefore?.run);
    const res = await conv.abort(
      BACKGROUND_CONTEXT,
      opts?.includeBackground ? { background: true } : undefined
    );
    return {
      ok: true,
      cancelled: wasBusy || res.withdrawn.length > 0,
      withdrawn: res.withdrawn.length,
    };
  }

  async continueSession(
    sandboxName: string,
    convId: number
  ): Promise<{ ok: true; sessionId: number; submissionId: number }> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    const sub = await conv.submit({ type: "continue" }, BACKGROUND_CONTEXT);
    this.hostDb.touchSession(convId);
    this.hostDb.touchSandbox(sandboxName);
    return { ok: true, sessionId: convId, submissionId: sub.id };
  }

  async compactSession(
    sandboxName: string,
    convId: number,
    instructions?: string
  ): Promise<{ ok: true; sessionId: number; taskId: number }> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    const taskId = await conv.compact(instructions?.trim() || undefined, BACKGROUND_CONTEXT);
    this.hostDb.touchSession(convId);
    return { ok: true, sessionId: convId, taskId };
  }

  async resetSession(
    sandboxName: string,
    convId: number,
    handoff?: string
  ): Promise<{ ok: true; sessionId: number }> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    await conv.reset(handoff?.trim() || undefined, BACKGROUND_CONTEXT);
    this.hostDb.touchSession(convId);
    return { ok: true, sessionId: convId };
  }

  async configureSession(
    sandboxName: string,
    convId: number,
    change: {
      model?: string | null;
      thinkingLevel?: unknown;
      maxTurns?: number | null;
      cwd?: string | null;
    }
  ): Promise<void> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    const patch: Record<string, unknown> = {};
    if (change.model !== undefined) {
      patch.model = change.model ? parseModelSpec(change.model) : null;
    }
    if (change.thinkingLevel !== undefined) {
      patch.thinkingLevel = parseThinkingLevel(change.thinkingLevel);
    }
    if (change.maxTurns !== undefined) {
      patch.maxTurns = change.maxTurns;
    }
    if (change.cwd !== undefined) {
      patch.cwd = change.cwd;
    }
    await conv.configure(patch as AgentChange, BACKGROUND_CONTEXT);
  }

  // --- Views & Streaming ---

  async getViewSnapshot(sandboxName: string, convId: number): Promise<DurableViewSnapshot> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    const sbx = this.hostDb.getSandbox(sandboxName);
    const watch = await conv.watch(BACKGROUND_CONTEXT, { min: 100, max: 200 });
    try {
      const view = watch.value;
      const agentDoc = view.docs["pi.agent"] as { model?: ModelRef } | undefined;
      const effectiveModel = formatModelRef(agentDoc?.model) ?? sbx?.model ?? DEFAULT_MODEL;
      return projectConversationView(view, {
        sandboxName,
        media: this.media,
        fallbackModel: effectiveModel,
        modelContextWindow: this.resolveModelContextWindow(effectiveModel),
        transientStatusMessage: this.getTransientStatus(convId),
      });
    } finally {
      await watch.stop();
    }
  }

  async loadEarlierMessages(
    sandboxName: string,
    convId: number,
    beforeEntryId: number,
    limit = 60
  ): Promise<{ messages: ChatItem[]; hasEarlier: boolean; beforeEntryId: number | null }> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    const bounded = Math.max(1, Math.min(limit, 200));
    if (beforeEntryId <= 1) {
      return { messages: [], hasEarlier: false, beforeEntryId: null };
    }
    const page = await conv.entries(
      {
        maxEntryId: (beforeEntryId - 1) as EntryId,
        order: "descending",
      },
      bounded,
      undefined,
      BACKGROUND_CONTEXT
    );
    const ascending = [...page.items].reverse();
    const { items } = projectEntries(ascending, {
      sandboxName,
      media: this.media,
    });
    const oldest = ascending[0]?.id ?? null;
    return {
      messages: items,
      hasEarlier: Boolean(page.next),
      beforeEntryId: page.next ? oldest : null,
    };
  }

  async watchSession(
    sandboxName: string,
    convId: number,
    onView: (snapshot: DurableViewSnapshot, isInitial: boolean) => void,
    onEnd?: (reason: string) => void
  ): Promise<() => void> {
    const conv = await this.verifySandboxSession(sandboxName, convId);
    const sbx = this.hostDb.getSandbox(sandboxName);
    const abortController = new AbortController();
    const watchCtx = withAbortSignal(abortController.signal, BACKGROUND_CONTEXT);

    const watch = await conv.watch(watchCtx, { min: 100, max: 200 });
    let stopped = false;

    const project = (view: typeof watch.value): DurableViewSnapshot => {
      const agentDoc = view.docs["pi.agent"] as { model?: ModelRef } | undefined;
      const effectiveModel = formatModelRef(agentDoc?.model) ?? sbx?.model ?? DEFAULT_MODEL;
      return projectConversationView(view, {
        sandboxName,
        media: this.media,
        fallbackModel: effectiveModel,
        modelContextWindow: this.resolveModelContextWindow(effectiveModel),
        transientStatusMessage: this.getTransientStatus(convId),
      });
    };

    // Deliver initial snapshot immediately
    onView(project(watch.value), true);

    watch.start(async (call) => {
      if (stopped) return;
      if (call.kind === "value") {
        onView(project(call.value), false);
      }
    });

    void watch.closed.then((end) => {
      if (!stopped) {
        stopped = true;
        this.activeWatchStops.delete(stop);
        onEnd?.(end.kind);
      }
    });

    const stop = () => {
      if (stopped) return;
      stopped = true;
      this.activeWatchStops.delete(stop);
      abortController.abort();
      void watch.stop().catch(() => {});
    };

    this.activeWatchStops.add(stop);
    return stop;
  }

  async closeSandbox(sandboxName: string): Promise<void> {
    // Abort any active foreground and background sessions for this sandbox before tearing down its pi-env connection
    const rows = this.hostDb.listSessions(sandboxName);
    await Promise.allSettled(
      rows.map(async (row) => {
        const conv = await this.harness
          .conversation(row.conversation_id as ConversationId, BACKGROUND_CONTEXT)
          .catch(() => undefined);
        if (conv) {
          await conv.abort(BACKGROUND_CONTEXT, { background: true }).catch(() => {});
        }
      })
    );
    await this.envPool.closeSandbox(sandboxName);
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const stop of [...this.activeWatchStops]) {
      try {
        stop();
      } catch {
        // ignore
      }
    }
    this.activeWatchStops.clear();
    await this.harness.close(BACKGROUND_CONTEXT).catch(() => {});
    await this.envPool.closeAll().catch(() => {});
  }
}
