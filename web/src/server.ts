import { existsSync, readFileSync, statSync } from "node:fs";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server as HttpServer,
  type ServerResponse,
} from "node:http";
import { basename, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import {
  ConversationBusy,
  ConversationIdle,
  type HarnessSettings,
  type Storage,
} from "@earendil-works/pi-durable";
import type { ImageProcessor } from "@earendil-works/pi-durable/tools";
import { DurableRuntime, type DurableRuntimeOptions, type SubmitImageInput } from "./durable.ts";
import type { SandboxEnvPool } from "./env-pool.ts";
import { HostDB } from "./host-db.ts";
import { defaultMediaDir, MediaStore } from "./media.ts";
import { createHostModels, DEFAULT_MODEL, refreshUnslothProvider } from "./models.ts";
import {
  assertValidPort,
  listListeningSandboxPorts,
  SandboxPreviewProxy,
} from "./ports.ts";
import { assertValidProfile, listProfiles } from "./profiles.ts";
import {
  assertValidSandboxName,
  createSandboxHost,
  destroySandboxHost,
  fetchCloneToHost,
  generateSandboxName,
  getSandboxDiff,
  inspectSandbox,
  listCodeRepos,
  listLiveSandboxes,
  parseCreationStep,
  readSandboxImage,
  runSandboxShell,
} from "./sbx.ts";
import { listConfiguredProviders } from "./secrets.ts";
import type { AgentType, SandboxSummary } from "./types.ts";
import { listUnslothModels } from "./unsloth.ts";

const DIST_DIR = resolve(import.meta.dirname, "../dist");
const PORT = Number(process.env.PORT || process.env.SBX_WEB_PORT || 4321);
const HOST = process.env.HOST || process.env.SBX_WEB_HOST || "127.0.0.1";

function parseAgent(raw: unknown, fallback: AgentType = "pi"): AgentType {
  if (raw === undefined || raw === null || raw === "") {
    return fallback;
  }
  if (raw === "pi") {
    return "pi";
  }
  throw new Error(`Unsupported agent: ${String(raw)}. Only 'pi' is supported.`);
}

function parsePositiveInt(raw: string | number | null | undefined): number | null {
  if (raw === undefined || raw === null || raw === "") return null;
  const n = typeof raw === "number" ? raw : Number(raw);
  if (!Number.isInteger(n) || n <= 0) return null;
  return n;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorJson(message: string, status = 400): Response {
  return json({ error: message }, status);
}

const MIME_TYPES: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".map": "application/json; charset=utf-8",
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
  ".woff2": "font/woff2",
};

function serveStatic(pathname: string): Response | null {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const fullPath = resolve(DIST_DIR, rel);
  if (!fullPath.startsWith(DIST_DIR + sep) && fullPath !== DIST_DIR) {
    return new Response("Forbidden", { status: 403 });
  }
  if (!existsSync(fullPath)) return null;
  try {
    if (!statSync(fullPath).isFile()) return null;
  } catch {
    return null;
  }
  const normalizedRel = fullPath.slice(DIST_DIR.length + 1);
  const dotIdx = fullPath.lastIndexOf(".");
  const ext = dotIdx >= 0 ? fullPath.slice(dotIdx) : "";
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  let cacheControl: string;
  if (normalizedRel.startsWith(`assets${sep}`) || normalizedRel.startsWith("assets/")) {
    cacheControl = "public, max-age=31536000, immutable";
  } else if (ext === ".svg" || ext === ".png" || ext === ".ico" || ext === ".woff2") {
    cacheControl = "public, max-age=3600";
  } else {
    cacheControl = "no-cache, no-store, must-revalidate";
  }
  const bytes = readFileSync(fullPath);
  return new Response(bytes, {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
    },
  });
}

function imageResponse(bytes: Uint8Array, mimeType: string, cacheControl: string): Response {
  return new Response(Buffer.from(bytes), {
    status: 200,
    headers: {
      "Content-Type": mimeType,
      "Cache-Control": cacheControl,
      "X-Content-Type-Options": "nosniff",
      "Content-Security-Policy": "default-src 'none'; sandbox",
    },
  });
}

export interface CreateServerOptions {
  hostDbPath?: string;
  durableDbPath?: string;
  legacyStateDbPath?: string | null;
  durableStorage?: Storage;
  models?: MutableModels;
  envPool?: SandboxEnvPool;
  envFactory?: DurableRuntimeOptions["envFactory"];
  images?: ImageProcessor | null;
  webAccessClientFactory?: DurableRuntimeOptions["webAccessClientFactory"];
  ensureUnslothLoadedFn?: DurableRuntimeOptions["ensureUnslothLoadedFn"];
  uploadSandboxImageFn?: DurableRuntimeOptions["uploadSandboxImageFn"];
  createSandboxFn?: typeof createSandboxHost;
  destroySandboxFn?: typeof destroySandboxHost;
  listLiveSandboxesFn?: typeof listLiveSandboxes;
  listUnslothModelsFn?: typeof listUnslothModels;
  listConfiguredProvidersFn?: typeof listConfiguredProviders;
  previewProxy?: SandboxPreviewProxy;
  listListeningPortsFn?: typeof listListeningSandboxPorts;
  repoRoot?: string;
  kitsDir?: string;
  settings?: HarnessSettings;
}

export async function createServer(serverOpts?: CreateServerOptions) {
  const hostDb = new HostDB(serverOpts?.hostDbPath, {
    legacyStateDbPath: serverOpts?.legacyStateDbPath,
  });
  const media = new MediaStore(defaultMediaDir(serverOpts?.hostDbPath));
  const createSandboxImpl = serverOpts?.createSandboxFn ?? createSandboxHost;
  const destroySandboxImpl = serverOpts?.destroySandboxFn ?? destroySandboxHost;
  const listLiveSandboxesImpl = serverOpts?.listLiveSandboxesFn ?? listLiveSandboxes;
  const listUnslothModelsImpl = serverOpts?.listUnslothModelsFn ?? listUnslothModels;
  const listConfiguredProvidersImpl =
    serverOpts?.listConfiguredProvidersFn ?? listConfiguredProviders;
  const previewProxy = serverOpts?.previewProxy ?? new SandboxPreviewProxy();
  const listListeningPortsImpl = serverOpts?.listListeningPortsFn ?? listListeningSandboxPorts;

  let initialModels = serverOpts?.models;
  if (!initialModels) {
    const initialUnsloth = await listUnslothModelsImpl().catch(() => ({
      available: false,
      models: [],
    }));
    initialModels = createHostModels({
      unslothModels: initialUnsloth.available ? initialUnsloth.models : [],
    });
  }

  const runtime = await DurableRuntime.open({
    hostDb,
    media,
    durableDbPath: serverOpts?.durableDbPath,
    storage: serverOpts?.durableStorage,
    models: initialModels,
    envPool: serverOpts?.envPool,
    envFactory: serverOpts?.envFactory,
    images: serverOpts?.images,
    webAccessClientFactory: serverOpts?.webAccessClientFactory,
    ensureUnslothLoadedFn: serverOpts?.ensureUnslothLoadedFn,
    uploadSandboxImageFn: serverOpts?.uploadSandboxImageFn,
    repoRoot: serverOpts?.repoRoot,
    kitsDir: serverOpts?.kitsDir,
    settings: serverOpts?.settings,
  });

  const creatingSandboxes = new Map<
    string,
    {
      profile: string | null;
      agent: AgentType;
      model: string | null;
      repoName: string | null;
      cloneMode: boolean;
      statusMessage: string;
      createdAt: number;
    }
  >();

  async function resolveWorkingDir(name: string): Promise<string> {
    const rec = hostDb.getSandbox(name);
    if (rec?.working_dir) return rec.working_dir;
    const live = await listLiveSandboxesImpl();
    const match = live.find((s) => s.name === name);
    if (match?.effective_working_dir) {
      hostDb.upsertSandbox({ name, working_dir: match.effective_working_dir });
      return match.effective_working_dir;
    }
    return "/home/agent/workspace";
  }

  async function resolveTargetSessionId(
    sandboxName: string,
    explicitSession: string | number | null | undefined
  ): Promise<number> {
    const parsed = parsePositiveInt(explicitSession);
    if (parsed !== null) return parsed;
    const workingDir = await resolveWorkingDir(sandboxName);
    let rec = hostDb.getSandbox(sandboxName);
    if (!rec) {
      rec = hostDb.upsertSandbox({ name: sandboxName, working_dir: workingDir });
    }
    return runtime.ensureDefaultSession(sandboxName, {
      model: rec.model ?? DEFAULT_MODEL,
      cwd: rec.working_dir ?? workingDir,
      profile: rec.profile,
    });
  }

  async function buildSandboxList(): Promise<SandboxSummary[]> {
    const liveList = await listLiveSandboxesImpl();
    const dbRecords = hostDb.listSandboxes();
    const dbMap = new Map(dbRecords.map((r) => [r.name, r]));
    const seen = new Set<string>();
    const results: SandboxSummary[] = [];

    for (const [name, creating] of creatingSandboxes.entries()) {
      seen.add(name);
      results.push({
        name,
        profile: creating.profile,
        vmStatus: "creating",
        runStatus: "creating",
        agent: creating.agent,
        model: creating.model,
        repoName: creating.repoName,
        repoPath: null,
        cloneMode: creating.cloneMode,
        workingDir: "/home/agent/workspace",
        activeSessionId: null,
        sessionCount: 0,
        lastPreview: creating.statusMessage,
        lastActivityAt: creating.createdAt,
        createdAt: creating.createdAt,
        managed: true,
      });
    }

    for (const live of liveList) {
      if (seen.has(live.name)) continue;
      seen.add(live.name);
      const rec = dbMap.get(live.name);
      const sessions = hostDb.listSessions(live.name);
      const [busy, preview] = await Promise.all([
        runtime.isSandboxBusy(live.name),
        runtime.getSandboxLastPreview(live.name),
      ]);
      const liveTs = live.last_used_at ? Date.parse(live.last_used_at) : 0;
      const createdTs =
        rec?.created_at ?? (live.created_at ? Date.parse(live.created_at) : Date.now());
      const latestSessionTs = sessions[0]?.updated_at ?? 0;
      const lastActivityAt = Math.max(
        latestSessionTs,
        rec?.updated_at ?? 0,
        Number.isFinite(liveTs) ? liveTs : 0,
        createdTs
      );

      results.push({
        name: live.name,
        profile: rec?.profile ?? null,
        vmStatus: live.status || "unknown",
        runStatus: busy ? "busy" : "idle",
        agent: "pi",
        model: rec?.model ?? null,
        repoName: rec?.repo_name ?? null,
        repoPath: rec?.repo_path ?? null,
        cloneMode: rec ? Boolean(rec.clone_mode) : true,
        workingDir: live.effective_working_dir || rec?.working_dir || "/home/agent/workspace",
        activeSessionId: rec?.active_conversation_id ?? sessions[0]?.conversation_id ?? null,
        sessionCount: sessions.length,
        lastPreview: preview,
        lastActivityAt,
        createdAt: createdTs,
        managed: Boolean(rec),
      });
    }

    results.sort((a, b) => {
      if (a.runStatus === "busy" && b.runStatus !== "busy") return -1;
      if (b.runStatus === "busy" && a.runStatus !== "busy") return 1;
      return b.lastActivityAt - a.lastActivityAt;
    });

    return results;
  }

  async function handleRequest(req: Request): Promise<Response> {
    const url = new URL(req.url);
    const { pathname } = url;
    const method = req.method;

    try {
      // Health check
      if (pathname === "/api/health" && method === "GET") {
        const providers = await listConfiguredProvidersImpl();
        return json({
          ok: true,
          time: Date.now(),
          runtime: "pi-durable",
          providers,
        });
      }

      // List specialized sandbox profiles
      if (pathname === "/api/profiles" && method === "GET") {
        const profiles = listProfiles(serverOpts?.kitsDir);
        return json({ profiles });
      }

      // List ~/code repos
      if (pathname === "/api/repos" && method === "GET") {
        const repos = await listCodeRepos();
        return json({ repos });
      }

      // List local Unsloth Studio models (host loopback) and refresh Harness models registry
      if (pathname === "/api/unsloth/models" && method === "GET") {
        const result = await listUnslothModelsImpl();
        if (result.available && result.models.length > 0) {
          refreshUnslothProvider(runtime.models, result.models);
        }
        return json(result);
      }

      // List sandboxes
      if (pathname === "/api/sandboxes" && method === "GET") {
        const sandboxes = await buildSandboxList();
        return json({ sandboxes });
      }

      // Create sandbox
      if (pathname === "/api/sandboxes" && method === "POST") {
        const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
        const profileObj = assertValidProfile(body.profile, serverOpts?.kitsDir);
        const profileId = profileObj?.id ?? null;
        const repoPath =
          typeof body.repoPath === "string" && body.repoPath.trim() ? body.repoPath.trim() : null;
        const repoName = repoPath ? basename(repoPath) : null;
        const rawName =
          typeof body.name === "string" && body.name.trim()
            ? body.name.trim()
            : generateSandboxName(repoName, profileObj?.namePrefix ?? null);
        const name = assertValidSandboxName(rawName);
        const readOnly = body.readOnly === true || body.workspaceMode === "readonly";
        const cloneMode = !readOnly && body.cloneMode !== false && body.workspaceMode !== "mount";
        const agent = parseAgent(body.agent, "pi");
        const model =
          typeof body.model === "string" && body.model.trim()
            ? body.model.trim()
            : profileObj?.defaultModel ?? DEFAULT_MODEL;

        if (creatingSandboxes.has(name)) {
          return errorJson(`Sandbox '${name}' is already being created`, 409);
        }

        const creatingEntry = {
          profile: profileId,
          agent,
          model,
          repoName,
          cloneMode,
          statusMessage: "Starting sandbox creation…",
          createdAt: Date.now(),
        };
        creatingSandboxes.set(name, creatingEntry);

        const wantsStream =
          url.searchParams.get("stream") === "1" ||
          (req.headers.get("accept") || "").includes("text/event-stream");

        const executeCreation = async (
          onProgress?: (evt: {
            step: string;
            stepIndex: number;
            totalSteps: number;
            line: string;
            stream: "stdout" | "stderr" | "system";
          }) => void
        ) => {
          let currentStep = "Starting sandbox creation…";
          let currentStepIndex = 0;
          let totalSteps = 6;
          try {
            await createSandboxImpl({
              name,
              profile: profileId,
              repoPath,
              cloneMode,
              readOnly,
              onOutput: ({ stream, line }) => {
                const parsed = parseCreationStep(line);
                if (parsed) {
                  currentStep = parsed.step;
                  currentStepIndex = parsed.stepIndex;
                  totalSteps = parsed.totalSteps;
                  creatingEntry.statusMessage = `[${parsed.stepIndex}/${parsed.totalSteps}] ${parsed.step}`;
                } else {
                  creatingEntry.statusMessage = line.slice(0, 140);
                }
                runtime.log(name, parsed ? "system" : stream, line);
                onProgress?.({
                  step: currentStep,
                  stepIndex: currentStepIndex,
                  totalSteps,
                  line,
                  stream: parsed ? "system" : stream,
                });
              },
            });

            const live = await listLiveSandboxesImpl();
            const match = live.find((s) => s.name === name);
            const workingDir = match?.effective_working_dir || "/home/agent/workspace";

            const record = hostDb.upsertSandbox({
              name,
              profile: profileId,
              repo_path: repoPath,
              repo_name: repoName,
              clone_mode: cloneMode,
              agent,
              model,
              working_dir: workingDir,
            });

            await runtime.ensureDefaultSession(name, {
              model,
              cwd: workingDir,
              profile: profileId,
            });

            return hostDb.getSandbox(name) ?? record;
          } finally {
            creatingSandboxes.delete(name);
          }
        };

        if (wantsStream) {
          const encoder = new TextEncoder();
          let ping: ReturnType<typeof setInterval> | null = null;
          let closed = false;

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const send = (event: string, data: unknown) => {
                if (closed) return;
                try {
                  controller.enqueue(
                    encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
                  );
                } catch {
                  closed = true;
                }
              };

              const finish = () => {
                if (ping) {
                  clearInterval(ping);
                  ping = null;
                }
                if (!closed) {
                  closed = true;
                  try {
                    controller.close();
                  } catch {
                    // already closed
                  }
                }
              };

              send("started", {
                name,
                step: creatingEntry.statusMessage,
                stepIndex: 0,
                totalSteps: 6,
              });

              ping = setInterval(() => {
                if (closed) {
                  if (ping) clearInterval(ping);
                  return;
                }
                try {
                  controller.enqueue(encoder.encode(": ping\n\n"));
                } catch {
                  closed = true;
                  if (ping) clearInterval(ping);
                }
              }, 10_000);

              void executeCreation((evt) => {
                send("progress", { name, ...evt });
              })
                .then((sandbox) => {
                  send("done", { sandbox });
                  finish();
                })
                .catch((err) => {
                  const msg = err instanceof Error ? err.message : String(err);
                  runtime.log(name, "stderr", `Creation failed: ${msg}`);
                  send("error", { error: msg });
                  finish();
                });
            },
            cancel() {
              closed = true;
              if (ping) {
                clearInterval(ping);
                ping = null;
              }
            },
          });

          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "X-Accel-Buffering": "no",
            },
          });
        }

        const record = await executeCreation();
        return json({ sandbox: record }, 201);
      }

      // Per-sandbox routes: /api/sandboxes/:name[/subresource[/arg]]
      const sbxMatch = pathname.match(/^\/api\/sandboxes\/([^/]+)(?:\/([^/]+)(?:\/([^/]+))?)?$/);
      if (sbxMatch) {
        const name = assertValidSandboxName(decodeURIComponent(sbxMatch[1]));
        const sub = sbxMatch[2] || "";
        const subArg = sbxMatch[3] ? decodeURIComponent(sbxMatch[3]) : "";
        const querySession = url.searchParams.get("session");

        // PATCH /api/sandboxes/:name (switch agent/model)
        if (!sub && method === "PATCH") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const workingDir = await resolveWorkingDir(name);
          if (!hostDb.getSandbox(name)) {
            hostDb.upsertSandbox({ name, working_dir: workingDir });
          }
          const patch: Parameters<HostDB["updateSandboxSettings"]>[1] = {};
          if (body.agent !== undefined) {
            patch.agent = parseAgent(body.agent, "pi");
          }
          if (body.model !== undefined) {
            patch.model =
              typeof body.model === "string" && body.model.trim() ? body.model.trim() : null;
          }
          const updated = hostDb.updateSandboxSettings(name, patch);
          const sessionId = await resolveTargetSessionId(
            name,
            querySession ?? (body.sessionId as string | number | undefined)
          );
          if (body.model !== undefined || body.thinkingLevel !== undefined) {
            await runtime.configureSession(name, sessionId, {
              ...(body.model !== undefined
                ? { model: typeof body.model === "string" && body.model.trim() ? body.model.trim() : DEFAULT_MODEL }
                : {}),
              ...(body.thinkingLevel !== undefined ? { thinkingLevel: body.thinkingLevel } : {}),
            });
          }
          const snapshot = await runtime.getViewSnapshot(name, sessionId);
          return json({
            sandbox: updated,
            sessionId,
            contextUsage: snapshot.contextUsage,
            totalCostUsd: snapshot.totalCostUsd,
          });
        }

        // DELETE /api/sandboxes/:name
        if (!sub && method === "DELETE") {
          previewProxy.invalidate(name);
          await runtime.closeSandbox(name);
          await destroySandboxImpl(name);
          hostDb.deleteSandbox(name);
          media.deleteSandbox(name);
          return json({ ok: true, name });
        }

        // --- Port publishing, preview discovery & keepalive routes ---

        // GET /api/sandboxes/:name/ports
        if (sub === "ports" && !subArg && method === "GET") {
          const liveList = await listLiveSandboxesImpl();
          const match = liveList.find((s) => s.name === name);
          const vmStatus = match?.status || "unknown";
          const workingDir = match?.effective_working_dir || (await resolveWorkingDir(name));

          const published = await previewProxy.listPublished(name).catch(() => []);
          let listening: Awaited<ReturnType<typeof listListeningSandboxPorts>> = [];
          if (vmStatus === "running") {
            const env = await runtime.getExecutionEnv(name, workingDir).catch(() => undefined);
            listening = await listListeningPortsImpl(name, workingDir, env).catch(() => []);
          }

          return json({
            sandbox: name,
            vmStatus,
            keepaliveActive: previewProxy.isKeepaliveActive(name),
            listening,
            published,
          });
        }

        // POST /api/sandboxes/:name/ports
        if (sub === "ports" && !subArg && method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const port = assertValidPort(body.port as string | number | undefined);
          const published = await previewProxy.publish(name, port);
          runtime.log(name, "system", `Published port ${port} -> ${published.previewUrl}`);
          return json(
            {
              ok: true,
              port: published,
              keepaliveActive: previewProxy.isKeepaliveActive(name),
            },
            201
          );
        }

        // DELETE /api/sandboxes/:name/ports/:port
        if (sub === "ports" && subArg && method === "DELETE") {
          const port = assertValidPort(subArg);
          await previewProxy.unpublish(name, port);
          runtime.log(name, "system", `Unpublished port ${port}`);
          return json({ ok: true, sandboxPort: port });
        }

        // POST /api/sandboxes/:name/keepalive
        if (sub === "keepalive" && !subArg && method === "POST") {
          const res = await previewProxy.ensureKeepalive(name);
          runtime.log(name, "system", `Keepalive enabled (active=${res.active})`);
          return json({ ok: true, keepaliveActive: res.active, pid: res.pid });
        }

        // DELETE /api/sandboxes/:name/keepalive
        if (sub === "keepalive" && !subArg && method === "DELETE") {
          previewProxy.stopKeepalive(name);
          runtime.log(name, "system", "Keepalive stopped");
          return json({ ok: true, keepaliveActive: false });
        }

        // --- Session management routes ---

        // GET /api/sandboxes/:name/sessions
        if (sub === "sessions" && !subArg && method === "GET") {
          const workingDir = await resolveWorkingDir(name);
          if (!hostDb.getSandbox(name)) {
            hostDb.upsertSandbox({ name, working_dir: workingDir });
          }
          const activeSessionId = await runtime.ensureDefaultSession(name, { cwd: workingDir });
          const sessions = await runtime.listSessions(name);
          return json({ activeSessionId, sessions });
        }

        // POST /api/sandboxes/:name/sessions
        if (sub === "sessions" && !subArg && method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const workingDir = await resolveWorkingDir(name);
          const rec = hostDb.getSandbox(name) ?? hostDb.upsertSandbox({ name, working_dir: workingDir });
          const session = await runtime.createSession(name, {
            title: typeof body.title === "string" ? body.title : null,
            model:
              typeof body.model === "string" && body.model.trim()
                ? body.model.trim()
                : rec.model ?? DEFAULT_MODEL,
            thinkingLevel:
              typeof body.thinkingLevel === "string"
                ? (body.thinkingLevel as Parameters<DurableRuntime["createSession"]>[1] extends {
                    thinkingLevel?: infer T;
                  }
                    ? T
                    : never)
                : undefined,
            cwd: rec.working_dir ?? workingDir,
            profile: rec.profile,
            forkFromSessionId: parsePositiveInt(body.forkFromSessionId as string | number | undefined),
            forkFromEntryId: parsePositiveInt(body.forkFromEntryId as string | number | undefined),
          });
          const sessions = await runtime.listSessions(name);
          return json({ session, activeSessionId: session.id, sessions }, 201);
        }

        // PATCH /api/sandboxes/:name/sessions/:sessionId
        if (sub === "sessions" && subArg && method === "PATCH") {
          const sessionId = parsePositiveInt(subArg);
          if (!sessionId) return errorJson("Invalid session ID", 400);
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const session = await runtime.updateSession(name, sessionId, {
            ...(typeof body.title === "string" ? { title: body.title } : {}),
            ...(body.model !== undefined
              ? { model: typeof body.model === "string" ? body.model : null }
              : {}),
            ...(body.thinkingLevel !== undefined ? { thinkingLevel: body.thinkingLevel } : {}),
            ...(body.maxTurns !== undefined
              ? {
                  maxTurns:
                    body.maxTurns === null ? null : parsePositiveInt(body.maxTurns as number) ?? null,
                }
              : {}),
            ...(body.active === true ? { active: true } : {}),
          });
          const sessions = await runtime.listSessions(name);
          const activeSessionId = hostDb.getSandbox(name)?.active_conversation_id ?? session.id;
          return json({ session, activeSessionId, sessions });
        }

        // DELETE /api/sandboxes/:name/sessions/:sessionId
        if (sub === "sessions" && subArg && method === "DELETE") {
          const sessionId = parsePositiveInt(subArg);
          if (!sessionId) return errorJson("Invalid session ID", 400);
          const res = await runtime.deleteSession(name, sessionId);
          const sessions = await runtime.listSessions(name);
          return json({ ...res, sessions });
        }

        // --- Conversation routes ---

        // GET /api/sandboxes/:name/messages
        if (sub === "messages" && !subArg && method === "GET") {
          const workingDir = await resolveWorkingDir(name);
          let record = hostDb.getSandbox(name);
          if (!record) {
            record = hostDb.upsertSandbox({ name, working_dir: workingDir });
          }
          const sessionId = await resolveTargetSessionId(name, querySession);
          const beforeParam = parsePositiveInt(url.searchParams.get("before"));
          if (beforeParam !== null) {
            const limit = parsePositiveInt(url.searchParams.get("limit")) ?? 60;
            const page = await runtime.loadEarlierMessages(name, sessionId, beforeParam, limit);
            return json({ sessionId, ...page });
          }

          const [snapshot, sessions] = await Promise.all([
            runtime.getViewSnapshot(name, sessionId),
            runtime.listSessions(name),
          ]);
          return json({
            sandbox: hostDb.getSandbox(name) ?? record,
            sessions,
            ...snapshot,
          });
        }

        // POST /api/sandboxes/:name/messages
        if (sub === "messages" && !subArg && method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const prompt = typeof body.prompt === "string" ? body.prompt.trim() : "";
          const rawImages = Array.isArray(body.images) ? body.images : [];
          if (!prompt && rawImages.length === 0) {
            return errorJson("Prompt or image is required", 400);
          }
          if (rawImages.length > 6) {
            return errorJson("At most 6 images can be attached per message", 400);
          }

          const workingDir = await resolveWorkingDir(name);
          if (body.agent !== undefined) {
            parseAgent(body.agent, "pi");
          }
          const sessionId = await resolveTargetSessionId(
            name,
            querySession ?? (body.sessionId as string | number | undefined)
          );
          const model =
            body.model !== undefined
              ? typeof body.model === "string" && body.model.trim()
                ? body.model.trim()
                : null
              : undefined;
          const whenBusy =
            body.whenBusy === "steer" || body.whenBusy === "followUp" ? body.whenBusy : "followUp";
          const requestId =
            typeof body.requestId === "string" && body.requestId.trim()
              ? body.requestId.trim()
              : undefined;

          const images: SubmitImageInput[] = [];
          for (const item of rawImages) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            if (typeof rec.data !== "string" || !rec.data.trim()) {
              return errorJson("Each attached image must include base64 data", 400);
            }
            images.push({
              data: rec.data,
              mimeType: typeof rec.mimeType === "string" ? rec.mimeType : undefined,
              name: typeof rec.name === "string" ? rec.name : undefined,
            });
          }

          const result = await runtime.submitMessage(name, sessionId, {
            prompt,
            images,
            model,
            thinkingLevel: body.thinkingLevel,
            whenBusy,
            requestId,
            workingDir,
          });
          return json(result, 202);
        }

        // DELETE /api/sandboxes/:name/queue/:submissionId
        if (sub === "queue" && subArg && method === "DELETE") {
          const submissionId = parsePositiveInt(subArg);
          if (!submissionId) return errorJson("Invalid submission ID", 400);
          const sessionId = await resolveTargetSessionId(name, querySession);
          const res = await runtime.withdrawSubmission(name, sessionId, submissionId);
          return json({ ...res, sessionId, submissionId });
        }

        // POST /api/sandboxes/:name/cancel
        if (sub === "cancel" && !subArg && method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const sessionId = await resolveTargetSessionId(
            name,
            querySession ?? (body.sessionId as string | number | undefined)
          );
          const res = await runtime.abortSession(name, sessionId, {
            includeBackground: body.includeBackground === true,
          });
          return json({ ...res, sessionId });
        }

        // POST /api/sandboxes/:name/continue
        if (sub === "continue" && !subArg && method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const sessionId = await resolveTargetSessionId(
            name,
            querySession ?? (body.sessionId as string | number | undefined)
          );
          const res = await runtime.continueSession(name, sessionId);
          return json(res, 202);
        }

        // POST /api/sandboxes/:name/compact
        if (sub === "compact" && !subArg && method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const sessionId = await resolveTargetSessionId(
            name,
            querySession ?? (body.sessionId as string | number | undefined)
          );
          const instructions =
            typeof body.instructions === "string" ? body.instructions : undefined;
          const res = await runtime.compactSession(name, sessionId, instructions);
          return json(res, 202);
        }

        // POST /api/sandboxes/:name/reset
        if (sub === "reset" && !subArg && method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const sessionId = await resolveTargetSessionId(
            name,
            querySession ?? (body.sessionId as string | number | undefined)
          );
          const handoff = typeof body.handoff === "string" ? body.handoff : undefined;
          const res = await runtime.resetSession(name, sessionId, handoff);
          return json(res);
        }

        // GET /api/sandboxes/:name/stream (SSE backed by Conversation.watch)
        if (sub === "stream" && !subArg && method === "GET") {
          const sessionId = await resolveTargetSessionId(name, querySession);
          const encoder = new TextEncoder();
          let cleanup: (() => void) | null = null;
          let closed = false;

          const stream = new ReadableStream<Uint8Array>({
            async start(controller) {
              const send = (event: string, data: unknown) => {
                if (closed) return;
                try {
                  controller.enqueue(
                    encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
                  );
                } catch {
                  closed = true;
                  cleanup?.();
                }
              };

              let stopWatch: (() => void) | null = null;
              let unsubSandbox: (() => void) | null = null;
              let ping: ReturnType<typeof setInterval> | null = null;

              cleanup = () => {
                if (closed && !stopWatch && !unsubSandbox && !ping) return;
                closed = true;
                if (ping) {
                  clearInterval(ping);
                  ping = null;
                }
                if (stopWatch) {
                  const fn = stopWatch;
                  stopWatch = null;
                  fn();
                }
                if (unsubSandbox) {
                  const fn = unsubSandbox;
                  unsubSandbox = null;
                  fn();
                }
              };

              try {
                stopWatch = await runtime.watchSession(
                  name,
                  sessionId,
                  (snapshot, isInitial) => {
                    send(isInitial ? "snapshot" : "view", snapshot);
                  },
                  () => {
                    cleanup?.();
                    try {
                      controller.close();
                    } catch {
                      // already closed
                    }
                  }
                );

                unsubSandbox = runtime.subscribe(name, (evt) => {
                  send(evt.event, evt.data);
                });

                ping = setInterval(() => {
                  if (closed) {
                    cleanup?.();
                    return;
                  }
                  try {
                    controller.enqueue(encoder.encode(": ping\n\n"));
                  } catch {
                    cleanup?.();
                  }
                }, 15_000);
              } catch (err) {
                const msg = err instanceof Error ? err.message : String(err);
                send("error", { error: msg });
                cleanup?.();
                try {
                  controller.close();
                } catch {
                  // already closed
                }
              }
            },
            cancel() {
              cleanup?.();
            },
          });

          return new Response(stream, {
            headers: {
              "Content-Type": "text/event-stream; charset=utf-8",
              "Cache-Control": "no-cache, no-transform",
              Connection: "keep-alive",
              "X-Accel-Buffering": "no",
            },
          });
        }

        // --- Media, Diff, Fetch, Logs, Exec routes ---

        // GET /api/sandboxes/:name/image?path=...
        if (sub === "image" && !subArg && method === "GET") {
          const rawPath = url.searchParams.get("path") || "";
          if (!rawPath.trim()) {
            return errorJson("Query parameter 'path' is required", 400);
          }
          const workingDir = await resolveWorkingDir(name);
          const env = await runtime.getExecutionEnv(name, workingDir);
          const { bytes, mimeType } = await readSandboxImage(name, workingDir, rawPath, env);
          return imageResponse(bytes, mimeType, "private, max-age=60");
        }

        // GET /api/sandboxes/:name/media/:file
        if (sub === "media" && subArg && method === "GET") {
          const found = media.read(name, subArg);
          if (!found) {
            return errorJson("Image not found", 404);
          }
          return imageResponse(found.bytes, found.mimeType, "private, max-age=86400, immutable");
        }

        // GET /api/sandboxes/:name/diff
        if (sub === "diff" && !subArg && method === "GET") {
          const workingDir = await resolveWorkingDir(name);
          const env = await runtime.getExecutionEnv(name, workingDir);
          const diff = await getSandboxDiff(name, workingDir, env);
          const rec = hostDb.getSandbox(name);
          let repoPath = rec?.repo_path ?? null;
          let cloneMode = rec ? Boolean(rec.clone_mode) : false;

          if (!repoPath) {
            const inspected = await inspectSandbox(name);
            if (inspected.cloneSource) {
              repoPath = inspected.cloneSource;
              cloneMode = true;
              if (rec) {
                hostDb.updateSandboxSettings(name, {
                  repo_path: repoPath,
                  repo_name: basename(repoPath),
                  clone_mode: true,
                });
              }
            }
          }

          return json({
            ...diff,
            canFetch: Boolean(cloneMode && repoPath),
            repoPath,
            remoteName: `sandbox-${name}`,
          });
        }

        // POST /api/sandboxes/:name/fetch
        if (sub === "fetch" && !subArg && method === "POST") {
          const rec = hostDb.getSandbox(name);
          let repoPath = rec?.repo_path ?? null;
          if (!repoPath) {
            const inspected = await inspectSandbox(name);
            repoPath = inspected.cloneSource || inspected.workspace;
          }
          if (!repoPath) {
            return errorJson(
              "No host repository associated with this sandbox (was it created without a repo?)",
              400
            );
          }
          const result = await fetchCloneToHost(name, repoPath);
          runtime.log(name, "system", `git fetch ${result.remote}: ${result.output}`);
          return json({ ok: true, ...result });
        }

        // GET /api/sandboxes/:name/logs
        if (sub === "logs" && !subArg && method === "GET") {
          const limit = Math.min(Number(url.searchParams.get("limit") || 250), 500);
          const logs = hostDb.listLogs(name, limit);
          return json({ logs });
        }

        // POST /api/sandboxes/:name/exec (quick one-off command from Logs drawer)
        if (sub === "exec" && !subArg && method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const command = typeof body.command === "string" ? body.command.trim() : "";
          if (!command) return errorJson("Command is required", 400);
          const workingDir = await resolveWorkingDir(name);
          const env = await runtime.getExecutionEnv(name, workingDir);
          runtime.log(name, "cmd", `$ ${command}`);
          const res = await runSandboxShell(name, workingDir, command, env);
          for (const line of res.stdout.split("\n")) {
            if (line) runtime.log(name, "stdout", line);
          }
          for (const line of res.stderr.split("\n")) {
            if (line) runtime.log(name, "stderr", line);
          }
          runtime.log(name, "system", `(exit ${res.exitCode})`);
          return json(res);
        }
      }

      // Static PWA files
      if (method === "GET" || method === "HEAD") {
        const staticResp = serveStatic(pathname);
        if (staticResp) return staticResp;
        if (!pathname.startsWith("/api/")) {
          const indexResp = serveStatic("/index.html");
          if (indexResp) return indexResp;
          return new Response(
            "sbx-web frontend is not built. Run './sbx-web build' or 'cd web && npm run build'.",
            {
              status: 503,
              headers: {
                "Content-Type": "text/plain; charset=utf-8",
                "Cache-Control": "no-store",
              },
            }
          );
        }
      }

      return errorJson("Not found", 404);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (err instanceof ConversationBusy || err instanceof ConversationIdle) {
        return errorJson(msg, 409);
      }
      const explicitStatus =
        err && typeof err === "object" && "status" in err && typeof err.status === "number"
          ? err.status
          : null;
      const status = explicitStatus ?? (msg.includes("already running") ? 409 : 400);
      return errorJson(msg, status);
    }
  }

  async function close(): Promise<void> {
    await runtime.close();
    hostDb.close();
  }

  return { hostDb, media, runtime, previewProxy, handleRequest, close };
}

function toWebRequest(req: IncomingMessage): Request {
  const host = req.headers.host || `${HOST}:${PORT}`;
  const url = `http://${host}${req.url || "/"}`;
  const method = req.method || "GET";
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    if (v === undefined) continue;
    if (Array.isArray(v)) {
      for (const item of v) headers.append(k, item);
    } else {
      headers.set(k, v);
    }
  }

  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers });
  }

  const body = Readable.toWeb(req) as ReadableStream<Uint8Array>;
  return new Request(url, {
    method,
    headers,
    body,
    // @ts-expect-error Node fetch RequestInit supports duplex: "half" for streaming request bodies
    duplex: "half",
  });
}

async function writeWebResponse(webResp: Response, res: ServerResponse): Promise<void> {
  const headers: Record<string, string> = {};
  webResp.headers.forEach((value, key) => {
    headers[key] = value;
  });
  res.writeHead(webResp.status, headers);

  if (!webResp.body) {
    res.end();
    return;
  }

  const reader = webResp.body.getReader();
  let clientClosed = false;

  const onClose = () => {
    clientClosed = true;
    void reader.cancel().catch(() => {});
  };
  res.once("close", onClose);

  try {
    while (!clientClosed) {
      const { done, value } = await reader.read();
      if (done) break;
      if (value && value.byteLength > 0) {
        if (!res.write(value)) {
          await new Promise<void>((resolveDrain) => {
            res.once("drain", resolveDrain);
            res.once("close", resolveDrain);
          });
        }
      }
    }
  } catch {
    // Client aborted stream
  } finally {
    res.off("close", onClose);
    if (!res.writableEnded) {
      res.end();
    }
  }
}

export async function createNodeHttpServer(serverOpts?: CreateServerOptions): Promise<{
  httpServer: HttpServer;
  app: Awaited<ReturnType<typeof createServer>>;
}> {
  const app = await createServer(serverOpts);

  const httpServer = createHttpServer((req, res) => {
    void (async () => {
      try {
        if (await app.previewProxy.handleHttp(req, res)) {
          return;
        }
        const webReq = toWebRequest(req);
        const webResp = await app.handleRequest(webReq);
        await writeWebResponse(webResp, res);
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        if (!res.headersSent) {
          res.writeHead(500, { "Content-Type": "application/json; charset=utf-8" });
        }
        if (!res.writableEnded) {
          res.end(JSON.stringify({ error: msg }));
        }
      }
    })();
  });

  httpServer.on("upgrade", (req, socket, head) => {
    void app.previewProxy
      .handleUpgrade(req, socket, head)
      .then((handled) => {
        if (!handled) {
          socket.destroy();
        }
      })
      .catch(() => {
        if (!socket.destroyed) socket.destroy();
      });
  });

  // Disable requestTimeout so long-lived SSE streams stay open cleanly
  httpServer.requestTimeout = 0;
  httpServer.headersTimeout = 60_000;

  return { httpServer, app };
}

async function startHttpServer(): Promise<void> {
  const { httpServer, app } = await createNodeHttpServer();

  let shuttingDown = false;
  const shutdown = (signal: string) => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.log(`sbx-web received ${signal}, shutting down cleanly...`);
    const forceTimer = setTimeout(() => {
      console.error("sbx-web shutdown timed out, forcing exit");
      process.exit(1);
    }, 10_000);
    forceTimer.unref();

    httpServer.close(() => {
      void app
        .close()
        .then(() => {
          clearTimeout(forceTimer);
          process.exit(0);
        })
        .catch((err) => {
          console.error("Error during sbx-web shutdown:", err);
          clearTimeout(forceTimer);
          process.exit(1);
        });
    });
    httpServer.closeAllConnections?.();
  };

  process.once("SIGINT", () => shutdown("SIGINT"));
  process.once("SIGTERM", () => shutdown("SIGTERM"));

  httpServer.listen(PORT, HOST, () => {
    console.log(`sbx-web (pi-durable) listening on http://${HOST}:${PORT}`);
  });
}

const isMain =
  typeof process.argv[1] === "string" &&
  resolve(process.argv[1]) === resolve(fileURLToPath(import.meta.url));

if (isMain) {
  void startHttpServer();
}
