import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type {
  AssistantMessage,
  ModelThinkingLevel,
  TextContent,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  configure,
  defineDoc,
  defineExtension,
  defineSignal,
  defineTask,
  defineTool,
  LiveDoc,
  section,
  SubmissionSettled,
  UserEntry,
  type AgentChange,
  type ConversationId,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Harness,
  type ModelRef,
  type SettledSubmissionRecord,
  type TaskId,
  type ToolExecutionApi,
  type ToolExecutionResult,
  type ToolPark,
} from "@earendil-works/pi-durable";
import { arr, bool, int, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { HostDB } from "../host-db.ts";
import { formatModelRef, parseModelSpec } from "../models.ts";
import { SbxSessionDoc, type SbxSessionKind } from "./sbx-context.ts";

export const ORCHESTRATOR_EXTENSION_NAME = "sbx-orchestrator";

const MAX_ORCHESTRATION_DEPTH = 1; // depth 0 -> depth 1 allowed when allowOrchestration=true; depth 1 children are always leaves
const MAX_CHILD_REPLY_CHARS = 32_000;
const MAX_READ_MESSAGES = 40;
const POLL_FALLBACK_MS = 1_000;

const VALID_THINKING_LEVELS = [
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
] as const;

export type WorkerWaiter = {
  taskId: number;
  key: string;
  registeredAt: number;
};

export type WorkerRecord = {
  name: string;
  conversationId: number;
  anchorTaskId: number;
  sandboxName: string;
  title: string;
  model: string | null;
  cwd: string | null;
  status: "active" | "stopped";
  lastMessageSeq: number;
  lastSettledSeq: number;
  lastConsumedSeq: number;
  lastReporterTaskId: number | null;
  lastStatus: string | null;
  lastPreview: string | null;
  waiters: WorkerWaiter[];
  createdAt: number;
  updatedAt: number;
};

export type OrchestratorWorkersState = {
  workers: Record<string, WorkerRecord>;
  nextWorkerNum: number;
};

export const OrchestratorWorkersDoc = defineDoc<OrchestratorWorkersState>({
  kind: "sbx.orchestrator.workers",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "initial",
  initial: () => ({
    workers: {},
    nextWorkerNum: 1,
  }),
  checkpointWhen: () => true,
});

const WorkerStopSignal = defineSignal({
  name: "sbx.worker.stop",
  version: 1,
  schema: obj({ reason: opt(str()) }),
});

const WorkerTurnDoneSignal = defineSignal({
  name: "sbx.worker.turn-done",
  version: 1,
  schema: obj({
    workerName: str(),
    conversationId: int(),
    seq: int(),
    status: str(),
    preview: opt(str()),
  }),
});

type WorkerAnchorInput = {
  name: string;
  parentConversationId: number;
};

type WorkerAnchorState = { phase: "hold" } | { phase: "done" };

export const WorkerAnchorTask = defineTask<WorkerAnchorInput, WorkerAnchorState, { stopped: true }>({
  name: "sbx.worker-anchor",
  version: 1,
  initial: () => ({ phase: "hold" }),
  phases: {
    hold: async (_task, runtime, context) => {
      const stopSignal = await runtime.readSignal(WorkerStopSignal, "stop", context);
      if (stopSignal) {
        await runtime.commit(
          () => ({ status: "terminal", outcome: { status: "completed", result: { stopped: true } } }),
          context
        );
        return;
      }
      await runtime.commit(
        () => ({
          status: "sleeping",
          signals: [WorkerStopSignal.key("stop")],
          checkpoint: { phase: "done" },
        }),
        context
      );
    },
    done: async (_task, runtime, context) => {
      await runtime.commit(
        () => ({ status: "terminal", outcome: { status: "completed", result: { stopped: true } } }),
        context
      );
    },
  },
  abort: async (_task, runtime, context) => {
    await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
  },
});

type WorkerReporterInput = {
  workerName: string;
  parentConversationId: number;
  childConversationId: number;
  sandboxName: string;
  message: string;
  whenBusy: "followUp" | "steer";
  requestId: string;
  messageSeq: number;
  notifyParent: boolean;
};

type WorkerReporterState = { phase: "submit" } | { phase: "report" };

type WorkerReporterResult = {
  status: string;
  preview: string;
};

export interface CreateOrchestratorExtensionOptions {
  hostDb: HostDB;
  getHarness: () => Harness | null;
  onSessionsChanged?: (sandboxName: string) => void;
}

function sanitizeWorkerName(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
  return cleaned;
}

function deriveTitle(explicit: string | undefined, fallbackText: string, prefix: string): string {
  if (explicit && explicit.trim()) {
    return explicit.trim().slice(0, 80);
  }
  const compact = fallbackText.replace(/\s+/g, " ").trim();
  if (compact) {
    return compact.slice(0, 48);
  }
  return prefix;
}

function extractTextFromAssistantEntry(entry: EntryRecord | undefined): {
  text: string;
  errorMessage: string | null;
  stopReason: string | null;
} {
  if (!entry || !AssistantEntry.is(entry)) {
    return { text: "", errorMessage: null, stopReason: null };
  }
  const msg = entry.model?.[0] as AssistantMessage | undefined;
  if (!msg) return { text: "", errorMessage: null, stopReason: null };
  const parts: string[] = [];
  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (block && typeof block === "object" && block.type === "text") {
        const tb = block as TextContent;
        if (typeof tb.text === "string" && tb.text.length > 0) {
          parts.push(tb.text);
        }
      }
    }
  }
  return {
    text: parts.join(""),
    errorMessage: typeof msg.errorMessage === "string" && msg.errorMessage ? msg.errorMessage : null,
    stopReason: typeof msg.stopReason === "string" ? msg.stopReason : null,
  };
}

function extractTextFromUserEntry(entry: EntryRecord): string {
  if (!UserEntry.is(entry)) return "";
  const msg = entry.model?.[0] as UserMessage | undefined;
  if (!msg) return "";
  if (typeof msg.content === "string") return msg.content;
  if (!Array.isArray(msg.content)) return "";
  return msg.content
    .filter((b): b is TextContent => Boolean(b && typeof b === "object" && b.type === "text"))
    .map((b) => b.text)
    .join("\n");
}

function truncateReply(text: string, childConvId: number): string {
  if (text.length <= MAX_CHILD_REPLY_CHARS) return text;
  return `${text.slice(0, MAX_CHILD_REPLY_CHARS)}\n\n[Truncated at ${MAX_CHILD_REPLY_CHARS} chars; full transcript is in thread #${childConvId}]`;
}

async function readAnswerForSettled(
  harness: Harness | null,
  childConvId: ConversationId,
  settled: SettledSubmissionRecord,
  context: Context
): Promise<{ ok: boolean; status: string; text: string; preview: string }> {
  if (settled.status === "unanswered") {
    const detail = settled.detail ? `: ${typeof settled.detail === "string" ? settled.detail : JSON.stringify(settled.detail)}` : "";
    const reason = `${settled.reason}${detail}`;
    return {
      ok: false,
      status: `unanswered (${settled.reason})`,
      text: `Child thread #${childConvId} ended without an answer (${reason}).`,
      preview: `unanswered: ${reason}`.slice(0, 140),
    };
  }

  let replyText = "";
  if (harness && settled.type !== "write" && settled.answer !== undefined) {
    const conv = await harness.conversation(childConvId, context).catch(() => undefined);
    if (conv) {
      const page = await conv
        .entries(
          { minEntryId: settled.answer, maxEntryId: settled.answer },
          1,
          undefined,
          context
        )
        .catch(() => undefined);
      const extracted = extractTextFromAssistantEntry(page?.items[0]);
      replyText = extracted.text.trim();
      if (!replyText && extracted.errorMessage) {
        replyText = `(assistant error: ${extracted.errorMessage})`;
      }
    }
  }

  const finalText = replyText || "(completed with no text output)";
  return {
    ok: true,
    status: "done",
    text: truncateReply(finalText, childConvId),
    preview: finalText.replace(/\s+/g, " ").trim().slice(0, 140),
  };
}

async function readLatestAssistantMessage(
  harness: Harness | null,
  childConvId: ConversationId,
  context: Context
): Promise<{ text: string; preview: string }> {
  if (!harness) {
    return { text: "(runtime unavailable)", preview: "" };
  }
  const conv = await harness.conversation(childConvId, context).catch(() => undefined);
  if (!conv) {
    return { text: `(thread #${childConvId} not found)`, preview: "" };
  }
  const page = await conv
    .entries({ order: "descending" }, 20, undefined, context)
    .catch(() => undefined);
  if (!page) {
    return { text: "(no messages yet)", preview: "" };
  }
  for (const entry of page.items) {
    if (AssistantEntry.is(entry)) {
      const { text, errorMessage } = extractTextFromAssistantEntry(entry);
      const trimmed = text.trim() || (errorMessage ? `(error: ${errorMessage})` : "");
      if (trimmed) {
        return {
          text: truncateReply(trimmed, childConvId),
          preview: trimmed.replace(/\s+/g, " ").trim().slice(0, 140),
        };
      }
    }
  }
  return { text: "(no assistant reply yet)", preview: "" };
}

async function readRecentTranscript(
  harness: Harness | null,
  childConvId: ConversationId,
  limit: number,
  context: Context
): Promise<Array<{ role: "user" | "assistant"; entryId: number; text: string }>> {
  if (!harness) return [];
  const conv = await harness.conversation(childConvId, context).catch(() => undefined);
  if (!conv) return [];
  const bounded = Math.max(1, Math.min(limit, MAX_READ_MESSAGES));
  const page = await conv
    .entries({ order: "descending" }, bounded * 3, undefined, context)
    .catch(() => undefined);
  if (!page) return [];
  const collected: Array<{ role: "user" | "assistant"; entryId: number; text: string }> = [];
  for (const entry of page.items) {
    if (AssistantEntry.is(entry)) {
      const { text, errorMessage } = extractTextFromAssistantEntry(entry);
      const body = text.trim() || (errorMessage ? `(error: ${errorMessage})` : "");
      if (body) {
        collected.push({ role: "assistant", entryId: entry.id, text: truncateReply(body, childConvId) });
      }
    } else if (UserEntry.is(entry)) {
      const body = extractTextFromUserEntry(entry).trim();
      if (body) {
        collected.push({ role: "user", entryId: entry.id, text: truncateReply(body, childConvId) });
      }
    }
    if (collected.length >= bounded) break;
  }
  return collected.reverse();
}

export function createOrchestratorExtension(opts: CreateOrchestratorExtensionOptions): Extension {
  const { hostDb, getHarness } = opts;

  const notifySessionsChanged = (sandboxName: string) => {
    try {
      opts.onSessionsChanged?.(sandboxName);
    } catch {
      // ignore listener errors
    }
  };

  const registerChildSession = (info: {
    conversationId: number;
    sandboxName: string;
    title: string;
    parentConversationId: number;
    kind: SbxSessionKind;
  }) => {
    hostDb.upsertSession({
      conversation_id: info.conversationId,
      sandbox_name: info.sandboxName,
      title: info.title,
      parent_conversation_id: info.parentConversationId,
      kind: info.kind,
    });
    hostDb.touchSandbox(info.sandboxName);
    notifySessionsChanged(info.sandboxName);
  };

  const resolveModelOverride = (
    rawModel: string | undefined,
    api: Pick<ToolExecutionApi, "models">
  ): { ok: true; ref?: ModelRef } | { ok: false; error: string } => {
    if (!rawModel || !rawModel.trim()) {
      return { ok: true, ref: undefined };
    }
    const ref = parseModelSpec(rawModel);
    if (!ref) {
      return {
        ok: false,
        error: `Invalid model '${rawModel}'. Expected format '<provider>/<modelId>' (e.g. 'deepseek/deepseek-flash').`,
      };
    }
    const found = api.models.getModel(ref.provider, ref.modelId);
    if (!found) {
      return {
        ok: false,
        error: `Model '${formatModelRef(ref)}' is not registered on the host.`,
      };
    }
    return { ok: true, ref };
  };

  const resolveTargetSandbox = (
    requestedSandbox: string | undefined,
    parentSession: { sandboxName: string; profile: string | null } | undefined,
    parentCwd: string | undefined
  ):
    | { ok: true; sandboxName: string; profile: string | null; defaultCwd: string }
    | { ok: false; error: string } => {
    const parentSandbox = parentSession?.sandboxName;
    if (!requestedSandbox || !requestedSandbox.trim() || requestedSandbox.trim() === parentSandbox) {
      if (!parentSandbox) {
        return { ok: false, error: "No sandbox is associated with this conversation." };
      }
      return {
        ok: true,
        sandboxName: parentSandbox,
        profile: parentSession?.profile ?? null,
        defaultCwd: parentCwd || "/home/agent/workspace",
      };
    }
    const targetName = requestedSandbox.trim();
    const rec = hostDb.getSandbox(targetName);
    if (!rec) {
      return {
        ok: false,
        error: `Target sandbox '${targetName}' was not found. Create it first or omit 'sandbox' to run in '${parentSandbox || "this sandbox"}'.`,
      };
    }
    return {
      ok: true,
      sandboxName: rec.name,
      profile: rec.profile,
      defaultCwd: rec.working_dir || "/home/agent/workspace",
    };
  };

  // Forward reference so child conversations can strip this extension unless allowed.
  let orchestratorExtensionRef: Extension | null = null;

  const WorkerReporterTask = defineTask<
    WorkerReporterInput,
    WorkerReporterState,
    WorkerReporterResult
  >({
    name: "sbx.worker-reporter",
    version: 1,
    initial: () => ({ phase: "submit" }),
    phases: {
      submit: async (task, runtime, context) => {
        const already = await runtime.readSignal(SubmissionSettled, "settled", context);
        if (already?.kind === "value") {
          await runtime.commit(
            () => ({ status: "running", checkpoint: { phase: "report" } }),
            context
          );
          return;
        }

        const child = await runtime.conversation(
          task.input.childConversationId as ConversationId,
          context
        );
        if (!child) {
          await runtime.commit(
            () => ({
              status: "terminal",
              outcome: {
                status: "completed",
                result: { status: "missing", preview: "Child thread not found" },
              },
            }),
            context
          );
          return;
        }

        await child.submit(
          {
            type: "input",
            content: task.input.message,
            whenBusy: task.input.whenBusy,
            requestId: task.input.requestId,
            notify: { taskId: runtime.taskId, key: "settled" },
          },
          context
        );

        hostDb.touchSession(task.input.childConversationId);
        notifySessionsChanged(task.input.sandboxName);

        await runtime.commit(
          () => ({
            status: "sleeping",
            signals: [SubmissionSettled.key("settled")],
            checkpoint: { phase: "report" },
          }),
          context
        );
      },

      report: async (task, runtime, context) => {
        const settledState = await runtime.readSignal(SubmissionSettled, "settled", context);
        const settled = settledState?.kind === "value" ? settledState.value : undefined;
        const harness = getHarness();

        const answer = settled
          ? await readAnswerForSettled(
              harness,
              task.input.childConversationId as ConversationId,
              settled,
              context
            )
          : {
              ok: false,
              status: "unknown",
              text: `Worker "${task.input.workerName}" finished without a settlement record.`,
              preview: "finished without settlement",
            };

        let waitersToWake: WorkerWaiter[] = [];
        let alreadyConsumed = false;
        let workerStopped = false;

        // Atomically read waiters/consumed state and update orchestrator worker record
        await runtime.commit(async (tx) => {
          const doc = await tx.doc(
            OrchestratorWorkersDoc,
            task.input.parentConversationId as ConversationId
          );
          const rec = doc.workers[task.input.workerName];
          if (rec) {
            waitersToWake = rec.waiters.map((w) => ({
              taskId: Number(w.taskId),
              key: String(w.key),
              registeredAt: Number(w.registeredAt),
            }));
            alreadyConsumed = rec.lastConsumedSeq >= task.input.messageSeq;
            workerStopped = rec.status === "stopped";
            if (task.input.messageSeq > rec.lastSettledSeq) {
              rec.lastSettledSeq = task.input.messageSeq;
            }
            if (rec.lastReporterTaskId === runtime.taskId) {
              rec.lastReporterTaskId = null;
            }
            rec.lastStatus = answer.status;
            rec.lastPreview = answer.preview;
            rec.waiters = [];
            rec.updatedAt = runtime.now();
          }
          return undefined;
        }, context);

        // Wake any parked `thread(action: "wait")` tool calls via signal
        if (harness && waitersToWake.length > 0) {
          for (const waiter of waitersToWake) {
            await harness
              .signal(
                waiter.taskId as TaskId,
                WorkerTurnDoneSignal,
                waiter.key,
                {
                  workerName: task.input.workerName,
                  conversationId: task.input.childConversationId,
                  seq: task.input.messageSeq,
                  status: answer.status,
                  preview: answer.preview,
                },
                context
              )
              .catch(() => {});
          }
        }

        // Notify parent conversation as a follow-up if configured and not already consumed by `wait`
        if (task.input.notifyParent && !alreadyConsumed && !workerStopped) {
          const parent = await runtime.conversation(
            task.input.parentConversationId as ConversationId,
            context
          );
          if (parent) {
            const header = `[Worker "${task.input.workerName}" (thread #${task.input.childConversationId}) · ${answer.status}]`;
            await parent
              .submit(
                {
                  type: "input",
                  content: `${header}\n\n${answer.text}`,
                  whenBusy: "followUp",
                  onAbort: "keep",
                  requestId: `worker-report:${task.input.requestId}`,
                },
                context
              )
              .catch(() => {});
          }
        }

        hostDb.touchSession(task.input.childConversationId);
        notifySessionsChanged(task.input.sandboxName);

        await runtime.commit(
          () => ({
            status: "terminal",
            outcome: {
              status: "completed",
              result: {
                status: answer.status,
                preview: answer.preview,
              },
            },
          }),
          context
        );
      },
    },
    abort: async (_task, runtime, context) => {
      await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
    },
  });

  // --- Tool 1: Foreground Subagent (`subagent`) ---

  const SubagentParams = obj({
    task: str({
      description:
        "Self-contained task prompt for the subagent. Include all relevant file paths, context, and expected output format.",
    }),
    title: opt(
      str({
        description: "Optional short title shown on the child thread tab (auto-generated if omitted).",
      })
    ),
    instructions: opt(
      str({
        description: "Optional role or system instructions appended to the subagent's system prompt.",
      })
    ),
    model: opt(
      str({
        description: "Optional model override in '<provider>/<modelId>' format (inherits parent model if omitted).",
      })
    ),
    thinkingLevel: opt(
      oneOf(VALID_THINKING_LEVELS, {
        description: "Optional reasoning/thinking level override.",
      })
    ),
    cwd: opt(
      str({
        description: "Optional working directory inside the sandbox (inherits parent cwd if omitted).",
      })
    ),
    maxTurns: opt(
      int({
        description: "Optional maximum tool rounds for the subagent (default inherits parent).",
        minimum: 1,
        maximum: 100,
      })
    ),
    sandbox: opt(
      str({
        description: "Optional target sandbox name if delegating to another existing sandbox.",
      })
    ),
    allowOrchestration: opt(
      bool({
        description:
          "Allow this subagent to spawn its own leaf subagents/threads (default false; capped at depth 1).",
      })
    ),
  });

  type SubagentCheckpoint = {
    conversationId: number;
    sandboxName: string;
    title: string;
  };

  type SubagentDetails = {
    mode: "subagent";
    conversationId: number;
    sandboxName: string;
    title: string;
    status: string;
  };

  const subagentTool = defineTool<typeof SubagentParams, SubagentDetails, SubagentCheckpoint>({
    name: "subagent",
    description:
      "Delegate a focused, self-contained task to a foreground child thread and wait for its answer. Multiple subagent calls in one turn run in parallel; aborting the parent stops its foreground subagents.",
    replay: "safe",
    parameters: SubagentParams,
    async execute(args, api, context): Promise<ToolExecutionResult<SubagentDetails> | ToolPark<SubagentCheckpoint>> {
      const settledState = await api.readSignal(SubmissionSettled, "answered", context);
      if (settledState?.kind === "value") {
        const cp = api.checkpoint;
        const childId = (cp?.conversationId ?? settledState.value.conversationId) as ConversationId;
        const sandboxName = cp?.sandboxName ?? "";
        const title = cp?.title ?? `Subagent #${childId}`;
        const answer = await readAnswerForSettled(getHarness(), childId, settledState.value, context);

        if (sandboxName) {
          hostDb.touchSession(childId);
          notifySessionsChanged(sandboxName);
        }

        return {
          isError: !answer.ok,
          output: [
            {
              type: "text",
              text: `[Subagent "${title}" · thread #${childId}${sandboxName ? ` · ${sandboxName}` : ""}]\n\n${answer.text}`,
            },
          ],
          details: {
            mode: "subagent",
            conversationId: childId,
            sandboxName,
            title,
            status: answer.status,
          },
        };
      }

      const parentSession = await api.snapshot(SbxSessionDoc, api.conversationId, context);
      const parentAgent = await api.agent(context);
      const targetSbx = resolveTargetSandbox(args.sandbox, parentSession, parentAgent.cwd);
      if (!targetSbx.ok) {
        return { isError: true, output: [{ type: "text", text: targetSbx.error }] };
      }

      const modelCheck = resolveModelOverride(args.model, api);
      if (!modelCheck.ok) {
        return { isError: true, output: [{ type: "text", text: modelCheck.error }] };
      }

      const parentDepth = parentSession?.depth ?? 0;
      const childDepth = parentDepth + 1;
      const keepOrchestration =
        Boolean(args.allowOrchestration) && childDepth <= MAX_ORCHESTRATION_DEPTH;
      const title = deriveTitle(args.title, args.task, "Subagent");
      const childCwd = args.cwd?.trim() || targetSbx.defaultCwd;
      const now = api.now();

      const childId = await api.commit(async (tx) => {
        const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (existing !== undefined) {
          return existing.id;
        }
        const created = await tx.createConversation({
          ownership: { kind: "task", taskId: api.taskId },
        });
        const agentChange: AgentChange = {
          cwd: childCwd,
          ...(modelCheck.ref ? { model: modelCheck.ref } : {}),
          ...(args.thinkingLevel ? { thinkingLevel: args.thinkingLevel as ModelThinkingLevel } : {}),
          ...(args.instructions?.trim() ? { instructions: args.instructions.trim() } : {}),
          ...(args.maxTurns !== undefined ? { maxTurns: args.maxTurns } : {}),
          ...(!keepOrchestration && orchestratorExtensionRef
            ? { extensions: { remove: [orchestratorExtensionRef] } }
            : {}),
        };
        await configure(tx, created.id, agentChange);
        const doc = await tx.doc(SbxSessionDoc, created.id);
        doc.sandboxName = targetSbx.sandboxName;
        doc.profile = targetSbx.profile;
        doc.title = title;
        doc.createdAt = now;
        doc.parentConversationId = api.conversationId;
        doc.kind = "subagent";
        doc.workerName = null;
        doc.depth = childDepth;
        return created.id;
      }, context);

      registerChildSession({
        conversationId: childId,
        sandboxName: targetSbx.sandboxName,
        title,
        parentConversationId: api.conversationId,
        kind: "subagent",
      });

      await api.details(
        {
          mode: "subagent",
          conversationId: childId,
          sandboxName: targetSbx.sandboxName,
          title,
          status: "running",
        },
        context
      );

      const handle = await api.conversation(childId, context);
      if (!handle) {
        return {
          isError: true,
          output: [{ type: "text", text: `Failed to open child conversation #${childId}.` }],
        };
      }

      await handle.submit(
        {
          type: "input",
          content: args.task,
          requestId: `subagent:${api.taskId}`,
          notify: { taskId: api.taskId, key: "answered" },
        },
        context
      );

      return {
        kind: "sleep",
        checkpoint: {
          conversationId: childId,
          sandboxName: targetSbx.sandboxName,
          title,
        },
        signals: [SubmissionSettled.key("answered")],
      };
    },
  });

  // --- Tool 2: Persistent Background Orchestrator (`thread`) ---

  const ThreadParams = obj({
    action: oneOf(["spawn", "send", "wait", "list", "read", "stop"] as const, {
      description:
        "Orchestrator action: 'spawn' creates a persistent background worker thread; 'send' messages an existing worker (followUp or steer); 'wait' parks until worker(s) settle; 'list' inspects worker threads; 'read' fetches recent messages from a worker; 'stop' aborts and stops a worker.",
    }),
    name: opt(
      str({
        description:
          "Short unique worker handle (e.g. 'tests', 'frontend', 'researcher'). Used by spawn, send, wait, read, stop.",
      })
    ),
    names: opt(
      arr(str(), {
        description: "List of worker names for 'wait' (if omitted, waits on all currently busy workers).",
      })
    ),
    conversationId: opt(
      int({
        description: "Optional thread conversationId alternative to 'name' for send, read, wait, or stop.",
        minimum: 1,
      })
    ),
    task: opt(
      str({
        description: "Initial task prompt to run immediately when spawning a worker (for 'spawn').",
      })
    ),
    message: opt(
      str({
        description: "Message text to send to an existing worker (for 'send').",
      })
    ),
    whenBusy: opt(
      oneOf(["followUp", "steer"] as const, {
        description: "Delivery mode if the worker is currently busy (default 'followUp'; 'steer' redirects mid-turn).",
      })
    ),
    notifyParent: opt(
      bool({
        description:
          "When true (default), automatically delivers the worker's reply back to this orchestrator thread as a follow-up when done (unless already consumed by 'wait'). Set false to run silently until you call 'wait' or 'read'.",
      })
    ),
    mode: opt(
      oneOf(["all", "any"] as const, {
        description: "For 'wait': wait for 'all' target workers (default) or 'any' one of them to settle.",
      })
    ),
    timeoutSeconds: opt(
      int({
        description: "Optional timeout in seconds for 'wait'.",
        minimum: 1,
        maximum: 3600,
      })
    ),
    limit: opt(
      int({
        description: "Number of recent messages to return for 'read' (default 6, max 40).",
        minimum: 1,
        maximum: MAX_READ_MESSAGES,
      })
    ),
    includeAllThreads: opt(
      bool({
        description: "For 'list': also include non-worker threads in the same sandbox.",
      })
    ),
    title: opt(
      str({
        description: "Optional display title for 'spawn'.",
      })
    ),
    instructions: opt(
      str({
        description: "Optional persistent role/system instructions for 'spawn'.",
      })
    ),
    model: opt(
      str({
        description: "Optional '<provider>/<modelId>' override for 'spawn'.",
      })
    ),
    thinkingLevel: opt(
      oneOf(VALID_THINKING_LEVELS, {
        description: "Optional reasoning level override for 'spawn'.",
      })
    ),
    cwd: opt(
      str({
        description: "Optional working directory inside the sandbox for 'spawn'.",
      })
    ),
    maxTurns: opt(
      int({
        description: "Optional max tool rounds per turn for 'spawn'.",
        minimum: 1,
        maximum: 100,
      })
    ),
    sandbox: opt(
      str({
        description: "Optional target sandbox name for 'spawn' (defaults to current sandbox).",
      })
    ),
    allowOrchestration: opt(
      bool({
        description: "Allow the spawned worker to spawn leaf subagents (default false; capped at depth 1).",
      })
    ),
  });

  type ThreadWaitCheckpoint = {
    round: number;
    targetNames: string[];
    mode: "all" | "any";
    deadline?: number;
    consumedSeqs: Record<string, number>;
  };

  type ThreadDetails = {
    mode: "worker";
    action: string;
    workerName?: string;
    conversationId?: number;
    sandboxName?: string;
    title?: string;
    workers?: Array<{
      name: string;
      conversationId: number;
      sandboxName: string;
      title: string;
      status: string;
      busy: boolean;
    }>;
  };

  function findWorker(
    doc: OrchestratorWorkersState | undefined,
    name: string | undefined,
    conversationId: number | undefined
  ): WorkerRecord | undefined {
    if (!doc) return undefined;
    if (name && name.trim()) {
      const exact = doc.workers[name.trim()];
      if (exact) return exact;
      const sanitized = sanitizeWorkerName(name);
      if (sanitized && doc.workers[sanitized]) return doc.workers[sanitized];
    }
    if (conversationId !== undefined) {
      return Object.values(doc.workers).find((w) => w.conversationId === conversationId);
    }
    return undefined;
  }

  async function isWorkerBusy(
    worker: WorkerRecord,
    api: ToolExecutionApi<ThreadDetails, ThreadWaitCheckpoint>,
    context: Context
  ): Promise<{ busy: boolean; hasLiveReporter: boolean }> {
    let hasLiveReporter = false;
    if (worker.lastReporterTaskId !== null) {
      const task = await api.getTask(worker.lastReporterTaskId as TaskId, context);
      if (task && task.state.status !== "terminal") {
        hasLiveReporter = true;
      }
    }
    const live = await api
      .snapshot(LiveDoc, worker.conversationId as ConversationId, context)
      .catch(() => undefined);
    const runBusy = Boolean(live?.run);
    return { busy: hasLiveReporter || runBusy, hasLiveReporter };
  }

  async function cleanupWaiters(
    api: ToolExecutionApi<ThreadDetails, ThreadWaitCheckpoint>,
    targetNames: readonly string[],
    restoreConsumed: Record<string, number> | undefined,
    context: Context
  ): Promise<void> {
    await api.commit(async (tx) => {
      const doc = await tx.doc(OrchestratorWorkersDoc, api.conversationId);
      for (const name of targetNames) {
        const rec = doc.workers[name];
        if (!rec) continue;
        rec.waiters = rec.waiters.filter((w) => w.taskId !== api.taskId);
        if (
          restoreConsumed &&
          restoreConsumed[name] !== undefined &&
          rec.lastConsumedSeq === restoreConsumed[name] &&
          rec.lastSettledSeq < restoreConsumed[name]
        ) {
          rec.lastConsumedSeq = rec.lastSettledSeq;
        }
      }
    }, context);
  }

  const threadTool = defineTool<typeof ThreadParams, ThreadDetails, ThreadWaitCheckpoint>({
    name: "thread",
    description:
      "Orchestrate persistent background worker threads that survive across turns and parent stops. Actions: 'spawn' (create worker, optionally with initial task), 'send' (followUp or steer message), 'wait' (park until worker(s) settle), 'list', 'read', and 'stop'.",
    replay: "safe",
    parameters: ThreadParams,
    async execute(args, api, context): Promise<ToolExecutionResult<ThreadDetails> | ToolPark<ThreadWaitCheckpoint>> {
      const harness = getHarness();

      // --- ACTION: SPAWN ---
      if (args.action === "spawn") {
        const parentSession = await api.snapshot(SbxSessionDoc, api.conversationId, context);
        const parentAgent = await api.agent(context);
        const targetSbx = resolveTargetSandbox(args.sandbox, parentSession, parentAgent.cwd);
        if (!targetSbx.ok) {
          return { isError: true, output: [{ type: "text", text: targetSbx.error }] };
        }

        const modelCheck = resolveModelOverride(args.model, api);
        if (!modelCheck.ok) {
          return { isError: true, output: [{ type: "text", text: modelCheck.error }] };
        }

        const parentDepth = parentSession?.depth ?? 0;
        const childDepth = parentDepth + 1;
        const keepOrchestration =
          Boolean(args.allowOrchestration) && childDepth <= MAX_ORCHESTRATION_DEPTH;
        const childCwd = args.cwd?.trim() || targetSbx.defaultCwd;
        const initialTask = args.task?.trim() || args.message?.trim() || "";
        const notifyParent = args.notifyParent !== false;
        const now = api.now();

        // Idempotent spawn memoized by tool taskId so crash reruns reuse the same worker
        const memoKey = "spawn.worker";
        const existingMemo = await api.memo<{
          workerName: string;
          conversationId: number;
          anchorTaskId: number;
          sandboxName: string;
          title: string;
          reporterTaskId: number | null;
        }>(memoKey, context);

        if (existingMemo) {
          return {
            output: [
              {
                type: "text",
                text: `Worker "${existingMemo.workerName}" (thread #${existingMemo.conversationId}, sandbox '${existingMemo.sandboxName}') is active.${
                  existingMemo.reporterTaskId ? " Initial task is running in the background." : ""
                }`,
              },
            ],
            details: {
              mode: "worker",
              action: "spawn",
              workerName: existingMemo.workerName,
              conversationId: existingMemo.conversationId,
              sandboxName: existingMemo.sandboxName,
              title: existingMemo.title,
            },
          };
        }

        const workersSnap = await api.snapshot(OrchestratorWorkersDoc, api.conversationId, context);
        const requestedName = args.name ? sanitizeWorkerName(args.name) : "";
        if (args.name && !requestedName) {
          return {
            isError: true,
            output: [{ type: "text", text: `Invalid worker name '${args.name}'. Use letters, digits, '-' or '_'.` }],
          };
        }
        if (requestedName && workersSnap?.workers?.[requestedName]?.status === "active") {
          const existing = workersSnap.workers[requestedName];
          return {
            isError: true,
            output: [
              {
                type: "text",
                text: `An active worker named "${requestedName}" already exists (thread #${existing.conversationId}). Use action='send' to message it or pick a different name.`,
              },
            ],
          };
        }

        const effectiveModelStr =
          formatModelRef(modelCheck.ref) ?? formatModelRef(parentAgent.model) ?? null;

        const spawned = await api.commit(async (tx) => {
          const doc = await tx.doc(OrchestratorWorkersDoc, api.conversationId);
          let workerName = requestedName;
          if (!workerName) {
            do {
              workerName = `worker-${doc.nextWorkerNum++}`;
            } while (doc.workers[workerName]?.status === "active");
          }

          const title = deriveTitle(args.title, initialTask, workerName);

          const anchorTaskId = await tx.createTask(
            WorkerAnchorTask,
            { name: workerName, parentConversationId: api.conversationId },
            { ownership: { kind: "conversation" }, background: true }
          );

          const created = await tx.createConversation({
            ownership: { kind: "task", taskId: anchorTaskId },
          });

          const agentChange: AgentChange = {
            cwd: childCwd,
            ...(modelCheck.ref ? { model: modelCheck.ref } : {}),
            ...(args.thinkingLevel ? { thinkingLevel: args.thinkingLevel as ModelThinkingLevel } : {}),
            ...(args.instructions?.trim() ? { instructions: args.instructions.trim() } : {}),
            ...(args.maxTurns !== undefined ? { maxTurns: args.maxTurns } : {}),
            ...(!keepOrchestration && orchestratorExtensionRef
              ? { extensions: { remove: [orchestratorExtensionRef] } }
              : {}),
          };
          await configure(tx, created.id, agentChange);

          const childDoc = await tx.doc(SbxSessionDoc, created.id);
          childDoc.sandboxName = targetSbx.sandboxName;
          childDoc.profile = targetSbx.profile;
          childDoc.title = title;
          childDoc.createdAt = now;
          childDoc.parentConversationId = api.conversationId;
          childDoc.kind = "worker";
          childDoc.workerName = workerName;
          childDoc.depth = childDepth;

          let reporterTaskId: number | null = null;
          let lastMessageSeq = 0;
          if (initialTask) {
            lastMessageSeq = 1;
            const reqId = `worker:${api.conversationId}:${workerName}:1:${api.taskId}`;
            reporterTaskId = await tx.createTask(
              WorkerReporterTask,
              {
                workerName,
                parentConversationId: api.conversationId,
                childConversationId: created.id,
                sandboxName: targetSbx.sandboxName,
                message: initialTask,
                whenBusy: "followUp",
                requestId: reqId,
                messageSeq: 1,
                notifyParent,
              },
              { ownership: { kind: "conversation" }, background: true }
            );
          }

          doc.workers[workerName] = {
            name: workerName,
            conversationId: created.id,
            anchorTaskId,
            sandboxName: targetSbx.sandboxName,
            title,
            model: effectiveModelStr,
            cwd: childCwd,
            status: "active",
            lastMessageSeq,
            lastSettledSeq: 0,
            lastConsumedSeq: 0,
            lastReporterTaskId: reporterTaskId,
            lastStatus: initialTask ? "running" : "idle",
            lastPreview: null,
            waiters: [],
            createdAt: now,
            updatedAt: now,
          };

          return {
            workerName,
            conversationId: created.id,
            anchorTaskId,
            sandboxName: targetSbx.sandboxName,
            title,
            reporterTaskId,
          };
        }, context);

        await api.memo(memoKey, spawned, context);

        registerChildSession({
          conversationId: spawned.conversationId,
          sandboxName: spawned.sandboxName,
          title: spawned.title,
          parentConversationId: api.conversationId,
          kind: "worker",
        });

        const summary = spawned.reporterTaskId
          ? `Spawned persistent worker "${spawned.workerName}" (thread #${spawned.conversationId}, sandbox '${spawned.sandboxName}') and started its initial task in the background.${
              notifyParent
                ? " Its reply will arrive as a follow-up when finished, or you can call thread(action: 'wait')."
                : " Call thread(action: 'wait') or thread(action: 'read') to collect its result."
            }`
          : `Spawned idle persistent worker "${spawned.workerName}" (thread #${spawned.conversationId}, sandbox '${spawned.sandboxName}'). Use thread(action: 'send') to assign work.`;

        return {
          output: [{ type: "text", text: summary }],
          details: {
            mode: "worker",
            action: "spawn",
            workerName: spawned.workerName,
            conversationId: spawned.conversationId,
            sandboxName: spawned.sandboxName,
            title: spawned.title,
          },
        };
      }

      // --- ACTION: SEND ---
      if (args.action === "send") {
        const msgText = (args.message ?? args.task ?? "").trim();
        if (!msgText) {
          return {
            isError: true,
            output: [{ type: "text", text: "action='send' requires a non-empty 'message'." }],
          };
        }

        const memoKey = "send.dispatched";
        const existingMemo = await api.memo<{
          workerName: string;
          conversationId: number;
          sandboxName: string;
          title: string;
          seq: number;
        }>(memoKey, context);
        if (existingMemo) {
          return {
            output: [
              {
                type: "text",
                text: `Sent message #${existingMemo.seq} to worker "${existingMemo.workerName}" (thread #${existingMemo.conversationId}).`,
              },
            ],
            details: {
              mode: "worker",
              action: "send",
              workerName: existingMemo.workerName,
              conversationId: existingMemo.conversationId,
              sandboxName: existingMemo.sandboxName,
              title: existingMemo.title,
            },
          };
        }

        const workersSnap = await api.snapshot(OrchestratorWorkersDoc, api.conversationId, context);
        const found = findWorker(workersSnap, args.name, args.conversationId);
        if (!found) {
          return {
            isError: true,
            output: [
              {
                type: "text",
                text: `Worker '${args.name ?? args.conversationId ?? ""}' not found. Use thread(action: 'list') to see available workers.`,
              },
            ],
          };
        }
        if (found.status !== "active") {
          return {
            isError: true,
            output: [
              {
                type: "text",
                text: `Worker "${found.name}" (thread #${found.conversationId}) is stopped. Spawn a new worker instead.`,
              },
            ],
          };
        }

        const whenBusy = args.whenBusy === "steer" ? "steer" : "followUp";
        const notifyParent = args.notifyParent !== false;
        const now = api.now();

        const dispatched = await api.commit(async (tx) => {
          const doc = await tx.doc(OrchestratorWorkersDoc, api.conversationId);
          const rec = doc.workers[found.name];
          if (!rec || rec.status !== "active") {
            throw new Error(`Worker "${found.name}" is no longer active`);
          }
          const nextSeq = rec.lastMessageSeq + 1;
          const reqId = `worker:${api.conversationId}:${found.name}:${nextSeq}:${api.taskId}`;
          const reporterTaskId = await tx.createTask(
            WorkerReporterTask,
            {
              workerName: found.name,
              parentConversationId: api.conversationId,
              childConversationId: rec.conversationId,
              sandboxName: rec.sandboxName,
              message: msgText,
              whenBusy,
              requestId: reqId,
              messageSeq: nextSeq,
              notifyParent,
            },
            { ownership: { kind: "conversation" }, background: true }
          );
          rec.lastMessageSeq = nextSeq;
          rec.lastReporterTaskId = reporterTaskId;
          rec.lastStatus = "running";
          rec.updatedAt = now;
          return {
            workerName: found.name,
            conversationId: rec.conversationId,
            sandboxName: rec.sandboxName,
            title: rec.title,
            seq: nextSeq,
          };
        }, context);

        await api.memo(memoKey, dispatched, context);
        hostDb.touchSession(dispatched.conversationId);
        notifySessionsChanged(dispatched.sandboxName);

        return {
          output: [
            {
              type: "text",
              text: `Dispatched ${whenBusy} message #${dispatched.seq} to worker "${dispatched.workerName}" (thread #${dispatched.conversationId}).${
                notifyParent
                  ? " Its reply will arrive automatically when done, or call thread(action: 'wait')."
                  : ""
              }`,
            },
          ],
          details: {
            mode: "worker",
            action: "send",
            workerName: dispatched.workerName,
            conversationId: dispatched.conversationId,
            sandboxName: dispatched.sandboxName,
            title: dispatched.title,
          },
        };
      }

      // --- ACTION: LIST ---
      if (args.action === "list") {
        const workersSnap = await api.snapshot(OrchestratorWorkersDoc, api.conversationId, context);
        const workers = Object.values(workersSnap?.workers ?? {});
        const rows: Array<{
          name: string;
          conversationId: number;
          sandboxName: string;
          title: string;
          status: string;
          busy: boolean;
          model: string | null;
          cwd: string | null;
          lastPreview: string | null;
        }> = [];

        for (const w of workers) {
          const { busy } = await isWorkerBusy(w, api, context);
          rows.push({
            name: w.name,
            conversationId: w.conversationId,
            sandboxName: w.sandboxName,
            title: w.title,
            status: w.status,
            busy,
            model: w.model,
            cwd: w.cwd,
            lastPreview: w.lastPreview,
          });
        }

        const lines: string[] = [];
        if (rows.length === 0) {
          lines.push("No persistent worker threads have been spawned by this orchestrator yet.");
        } else {
          lines.push(`Worker threads (${rows.length}):`);
          for (const r of rows) {
            const stateTag = r.status === "stopped" ? "stopped" : r.busy ? "running" : "idle";
            lines.push(
              `- **${r.name}** (thread #${r.conversationId}, sandbox: ${r.sandboxName}, ${stateTag}${
                r.model ? `, model: ${r.model}` : ""
              }): ${r.title}${r.lastPreview ? ` — "${r.lastPreview}"` : ""}`
            );
          }
        }

        if (args.includeAllThreads) {
          const parentSession = await api.snapshot(SbxSessionDoc, api.conversationId, context);
          if (parentSession?.sandboxName) {
            const allSessions = hostDb.listSessions(parentSession.sandboxName);
            lines.push("", `All active threads in sandbox '${parentSession.sandboxName}' (${allSessions.length}):`);
            for (const s of allSessions) {
              const live = await api
                .snapshot(LiveDoc, s.conversation_id as ConversationId, context)
                .catch(() => undefined);
              lines.push(
                `- thread #${s.conversation_id} [${s.kind}${s.parent_conversation_id ? ` ← #${s.parent_conversation_id}` : ""}] ${
                  live?.run ? "(running) " : ""
                }${s.title}`
              );
            }
          }
        }

        return {
          output: [{ type: "text", text: lines.join("\n") }],
          details: {
            mode: "worker",
            action: "list",
            workers: rows.map((r) => ({
              name: r.name,
              conversationId: r.conversationId,
              sandboxName: r.sandboxName,
              title: r.title,
              status: r.status,
              busy: r.busy,
            })),
          },
        };
      }

      // --- ACTION: READ ---
      if (args.action === "read") {
        const workersSnap = await api.snapshot(OrchestratorWorkersDoc, api.conversationId, context);
        const found = findWorker(workersSnap, args.name, args.conversationId);

        let targetConvId: ConversationId | null = found ? (found.conversationId as ConversationId) : null;
        let label = found ? `Worker "${found.name}" (thread #${found.conversationId})` : "";
        let sandboxName = found?.sandboxName;
        let title = found?.title;

        // Allow reading any thread in the same sandbox by conversationId
        if (!targetConvId && args.conversationId !== undefined) {
          const parentSession = await api.snapshot(SbxSessionDoc, api.conversationId, context);
          const sessionRow = hostDb.getSession(args.conversationId);
          if (sessionRow && (!parentSession?.sandboxName || sessionRow.sandbox_name === parentSession.sandboxName)) {
            targetConvId = sessionRow.conversation_id as ConversationId;
            label = `Thread #${sessionRow.conversation_id} ("${sessionRow.title}")`;
            sandboxName = sessionRow.sandbox_name;
            title = sessionRow.title;
          }
        }

        if (!targetConvId) {
          return {
            isError: true,
            output: [{ type: "text", text: `Worker or thread '${args.name ?? args.conversationId ?? ""}' not found.` }],
          };
        }

        const limit = args.limit ?? 6;
        const msgs = await readRecentTranscript(harness, targetConvId, limit, context);
        const live = await api.snapshot(LiveDoc, targetConvId, context).catch(() => undefined);
        const busyTag = live?.run ? "running" : "idle";

        const body =
          msgs.length === 0
            ? "(no messages yet)"
            : msgs.map((m) => `### ${m.role} (#${m.entryId})\n${m.text}`).join("\n\n");

        return {
          output: [{ type: "text", text: `${label} [${busyTag}]\n\n${body}` }],
          details: {
            mode: "worker",
            action: "read",
            workerName: found?.name,
            conversationId: targetConvId,
            sandboxName,
            title,
          },
        };
      }

      // --- ACTION: STOP ---
      if (args.action === "stop") {
        const workersSnap = await api.snapshot(OrchestratorWorkersDoc, api.conversationId, context);
        const found = findWorker(workersSnap, args.name, args.conversationId);
        if (!found) {
          return {
            isError: true,
            output: [{ type: "text", text: `Worker '${args.name ?? args.conversationId ?? ""}' not found.` }],
          };
        }

        // Mark stopped first so any in-flight reporter won't post a follow-up after stop
        await api.commit(async (tx) => {
          const doc = await tx.doc(OrchestratorWorkersDoc, api.conversationId);
          const rec = doc.workers[found.name];
          if (rec) {
            rec.status = "stopped";
            rec.lastStatus = "stopped";
            rec.lastReporterTaskId = null;
            rec.waiters = [];
            rec.updatedAt = api.now();
          }
        }, context);

        if (harness) {
          if (found.lastReporterTaskId !== null) {
            await harness.abortTask(found.lastReporterTaskId as TaskId, context).catch(() => {});
          }
          await harness.abortTask(found.anchorTaskId as TaskId, context).catch(() => {});
          await harness.waitForTask(found.anchorTaskId as TaskId, context).catch(() => {});
        }

        notifySessionsChanged(found.sandboxName);

        return {
          output: [
            {
              type: "text",
              text: `Stopped worker "${found.name}" (thread #${found.conversationId}).`,
            },
          ],
          details: {
            mode: "worker",
            action: "stop",
            workerName: found.name,
            conversationId: found.conversationId,
            sandboxName: found.sandboxName,
            title: found.title,
          },
        };
      }

      // --- ACTION: WAIT ---
      if (args.action === "wait") {
        const workersSnap = await api.snapshot(OrchestratorWorkersDoc, api.conversationId, context);
        const allWorkers = workersSnap?.workers ?? {};
        const cp = api.checkpoint;
        const mode: "all" | "any" = cp?.mode ?? (args.mode === "any" ? "any" : "all");
        const deadline =
          cp?.deadline !== undefined
            ? cp.deadline
            : args.timeoutSeconds !== undefined
              ? api.now() + args.timeoutSeconds * 1000
              : undefined;
        const consumedSeqs: Record<string, number> = { ...(cp?.consumedSeqs ?? {}) };

        let targetNames: string[];
        if (cp?.targetNames) {
          targetNames = cp.targetNames;
        } else {
          const requested: string[] = [];
          if (Array.isArray(args.names) && args.names.length > 0) {
            for (const raw of args.names) {
              const found = findWorker(workersSnap, raw, undefined);
              if (!found) {
                return {
                  isError: true,
                  output: [{ type: "text", text: `Worker '${raw}' not found.` }],
                };
              }
              if (!requested.includes(found.name)) requested.push(found.name);
            }
          } else if (args.name || args.conversationId !== undefined) {
            const found = findWorker(workersSnap, args.name, args.conversationId);
            if (!found) {
              return {
                isError: true,
                output: [
                  {
                    type: "text",
                    text: `Worker '${args.name ?? args.conversationId ?? ""}' not found.`,
                  },
                ],
              };
            }
            requested.push(found.name);
          } else {
            // Default: all currently busy active workers, or all active workers if none busy
            const active = Object.values(allWorkers).filter((w) => w.status === "active");
            for (const w of active) {
              const { busy } = await isWorkerBusy(w, api, context);
              if (busy) requested.push(w.name);
            }
            if (requested.length === 0) {
              for (const w of active) requested.push(w.name);
            }
          }
          targetNames = requested;
        }

        if (targetNames.length === 0) {
          return {
            output: [{ type: "text", text: "No active workers to wait for." }],
            details: { mode: "worker", action: "wait", workers: [] },
          };
        }

        const busyTargets: Array<{ worker: WorkerRecord; hasLiveReporter: boolean }> = [];
        const settledTargets: WorkerRecord[] = [];
        for (const name of targetNames) {
          const w = allWorkers[name];
          if (!w) continue;
          const status = await isWorkerBusy(w, api, context);
          if (status.busy) {
            busyTargets.push({ worker: w, hasLiveReporter: status.hasLiveReporter });
          } else {
            settledTargets.push(w);
          }
        }

        const timedOut = deadline !== undefined && api.now() >= deadline;
        const doneWaiting =
          timedOut ||
          busyTargets.length === 0 ||
          (mode === "any" && settledTargets.length > 0);

        if (doneWaiting) {
          await cleanupWaiters(
            api,
            targetNames,
            timedOut ? consumedSeqs : undefined,
            context
          );

          const sections: string[] = [];
          const summaryList: NonNullable<ThreadDetails["workers"]> = [];
          for (const name of targetNames) {
            const w = allWorkers[name];
            if (!w) continue;
            const stillBusy = busyTargets.some((b) => b.worker.name === name);
            const latest = await readLatestAssistantMessage(
              harness,
              w.conversationId as ConversationId,
              context
            );
            const stateLabel = stillBusy ? "still running (timed out)" : w.lastStatus || "done";
            sections.push(
              `### Worker "${w.name}" (thread #${w.conversationId}) [${stateLabel}]\n${latest.text}`
            );
            summaryList.push({
              name: w.name,
              conversationId: w.conversationId,
              sandboxName: w.sandboxName,
              title: w.title,
              status: w.status,
              busy: stillBusy,
            });
          }

          const header = timedOut
            ? `Wait timed out after ${args.timeoutSeconds ?? "?"}s (${settledTargets.length}/${targetNames.length} settled):`
            : `Worker wait completed (${settledTargets.length}/${targetNames.length} settled):`;

          return {
            output: [{ type: "text", text: `${header}\n\n${sections.join("\n\n")}` }],
            details: {
              mode: "worker",
              action: "wait",
              ...(summaryList.length === 1
                ? {
                    workerName: summaryList[0].name,
                    conversationId: summaryList[0].conversationId,
                    sandboxName: summaryList[0].sandboxName,
                    title: summaryList[0].title,
                  }
                : {}),
              workers: summaryList,
            },
          };
        }

        // Park durably on signals from busy workers' reporters
        const nextRound = (cp?.round ?? 0) + 1;
        const signalKeys: ReturnType<typeof WorkerTurnDoneSignal.key>[] = [];
        let needsPollFallback = false;
        let settledDuringCommit = false;

        await api.commit(async (tx) => {
          const doc = await tx.doc(OrchestratorWorkersDoc, api.conversationId);
          const now = api.now();
          for (const { worker, hasLiveReporter } of busyTargets) {
            const rec = doc.workers[worker.name];
            if (!rec) continue;
            // Remove any prior waiter entry from this task
            rec.waiters = rec.waiters.filter((w) => w.taskId !== api.taskId);
            if (hasLiveReporter) {
              // Guard against race where reporter finished between isWorkerBusy() and this commit
              if (rec.lastReporterTaskId === null || rec.lastSettledSeq >= rec.lastMessageSeq) {
                settledDuringCommit = true;
                continue;
              }
              const key = `r${nextRound}:${worker.name}`;
              rec.waiters.push({ taskId: api.taskId, key, registeredAt: now });
              if (rec.lastMessageSeq > rec.lastConsumedSeq) {
                rec.lastConsumedSeq = rec.lastMessageSeq;
                consumedSeqs[worker.name] = rec.lastMessageSeq;
              }
              signalKeys.push(WorkerTurnDoneSignal.key(key));
            } else {
              needsPollFallback = true;
            }
          }
        }, context);

        // If a worker settled right before our commit registered the waiter, wake immediately on next tick
        if (settledDuringCommit && (mode === "any" || (signalKeys.length === 0 && !needsPollFallback))) {
          return {
            kind: "sleep",
            checkpoint: {
              round: nextRound,
              targetNames,
              mode,
              ...(deadline !== undefined ? { deadline } : {}),
              consumedSeqs,
            },
            until: api.now(),
          };
        }

        const nextUntil = needsPollFallback
          ? Math.min(deadline ?? Number.POSITIVE_INFINITY, api.now() + POLL_FALLBACK_MS)
          : deadline;

        return {
          kind: "sleep",
          checkpoint: {
            round: nextRound,
            targetNames,
            mode,
            ...(deadline !== undefined ? { deadline } : {}),
            consumedSeqs,
          },
          ...(signalKeys.length > 0 ? { signals: signalKeys } : {}),
          ...(nextUntil !== undefined ? { until: nextUntil } : {}),
        };
      }

      return {
        isError: true,
        output: [{ type: "text", text: `Unknown thread action: '${String(args.action)}'` }],
      };
    },
    async cancel(_args, api, context) {
      const cp = api.checkpoint;
      if (cp?.targetNames?.length) {
        await cleanupWaiters(api, cp.targetNames, cp.consumedSeqs, context).catch(() => {});
      }
    },
  });

  const ext = defineExtension({
    name: ORCHESTRATOR_EXTENSION_NAME,
    tools: [subagentTool, threadTool],
    tasks: [WorkerAnchorTask, WorkerReporterTask],
    sections: [
      section("orchestrator-guide", async (input, context) => {
        const session = await input.read.snapshot(SbxSessionDoc, input.conversationId, context);
        if (session?.kind === "subagent" || session?.kind === "worker") {
          const depth = session.depth ?? 1;
          if (depth >= MAX_ORCHESTRATION_DEPTH) return undefined;
        }
        return [
          "You can delegate work to child threads inside this sandbox (or another existing sandbox) using two tools:",
          "- `subagent`: Best for focused, self-contained tasks whose answer you need right away. Call `subagent` multiple times in one turn to fan out work in parallel.",
          "- `thread`: Best for persistent background workers that stay alive across turns (`spawn`, `send` with `followUp` or `steer`, `wait`, `list`, `read`, `stop`). By default, background workers deliver their results back to this thread automatically when finished, or you can call `thread(action: 'wait')` to gather them.",
          "Give each delegated thread clear, self-contained context and avoid editing the exact same file concurrently from two parallel workers (use separate directories or git worktrees when parallelizing edits).",
        ].join("\n");
      }),
    ],
  });

  orchestratorExtensionRef = ext;
  return ext;
}

/**
 * Best-effort helper to stop all active background worker anchors owned by a conversation
 * (e.g. when archiving an orchestrator session or closing a sandbox).
 */
export async function abortOrchestratorWorkers(
  harness: Harness,
  conversationId: ConversationId
): Promise<void> {
  const workers = await harness
    .snapshot(OrchestratorWorkersDoc, conversationId, BACKGROUND_CONTEXT)
    .catch(() => undefined);
  if (!workers) return;
  const list = Object.values(workers.workers);
  await Promise.allSettled(
    list.map(async (w) => {
      if (w.lastReporterTaskId !== null) {
        await harness.abortTask(w.lastReporterTaskId as TaskId, BACKGROUND_CONTEXT).catch(() => {});
      }
      if (w.status === "active") {
        await harness.abortTask(w.anchorTaskId as TaskId, BACKGROUND_CONTEXT).catch(() => {});
      }
    })
  );
}
