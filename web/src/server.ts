import { existsSync } from "node:fs";
import { basename, resolve } from "node:path";
import { getAdapter } from "./adapters/index.ts";
import { extractLatestUsageFromLogs, recalculateForModel } from "./context.ts";
import { StateDB } from "./db.ts";
import { decodeImageBase64, defaultMediaDir, MediaStore } from "./media.ts";
import { assertValidProfile, listProfiles } from "./profiles.ts";
import { TurnRunner } from "./runner.ts";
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
  uploadSandboxImage,
} from "./sbx.ts";
import type { AgentType, ContextUsage, ImageAttachment, SandboxRecord, SandboxSummary } from "./types.ts";
import { listUnslothModels } from "./unsloth.ts";

const PUBLIC_DIR = resolve(import.meta.dir, "../public");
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
  ".webmanifest": "application/manifest+json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function serveStatic(pathname: string): Response | null {
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const fullPath = resolve(PUBLIC_DIR, rel);
  if (!fullPath.startsWith(PUBLIC_DIR)) {
    return new Response("Forbidden", { status: 403 });
  }
  if (!existsSync(fullPath)) return null;
  const ext = fullPath.slice(fullPath.lastIndexOf("."));
  const contentType = MIME_TYPES[ext] || "application/octet-stream";
  const cacheControl =
    ext === ".svg" || ext === ".png" || ext === ".ico"
      ? "public, max-age=3600"
      : "no-cache, no-store, must-revalidate";
  return new Response(Bun.file(fullPath), {
    headers: {
      "Content-Type": contentType,
      "Cache-Control": cacheControl,
    },
  });
}

function imageResponse(bytes: Uint8Array, mimeType: string, cacheControl: string): Response {
  return new Response(bytes, {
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
  createSandboxFn?: typeof createSandboxHost;
  listLiveSandboxesFn?: typeof listLiveSandboxes;
}

export function createServer(dbPath?: string, serverOpts?: CreateServerOptions) {
  const db = new StateDB(dbPath);
  db.recoverStaleRuns();
  const media = new MediaStore(defaultMediaDir(dbPath));
  const runner = new TurnRunner(db, media);
  const createSandboxImpl = serverOpts?.createSandboxFn ?? createSandboxHost;
  const listLiveSandboxesImpl = serverOpts?.listLiveSandboxesFn ?? listLiveSandboxes;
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
    const rec = db.getSandbox(name);
    if (rec?.working_dir) return rec.working_dir;
    const live = await listLiveSandboxesImpl();
    const match = live.find((s) => s.name === name);
    if (match?.effective_working_dir) {
      db.upsertSandbox({ name, working_dir: match.effective_working_dir });
      return match.effective_working_dir;
    }
    return "/home/agent/workspace";
  }

  function resolveSandboxContextUsage(record: SandboxRecord): ContextUsage {
    const active = runner.getActiveRunSnapshot(record.name);
    if (active) {
      return active.contextUsage;
    }
    const effectiveModel = record.model ?? getAdapter(record.agent).defaultModel;
    let stored = record.context_usage;
    if (!stored) {
      const recovered = extractLatestUsageFromLogs(db.listLogs(record.name, 200), effectiveModel);
      if (recovered) {
        stored = recovered;
        db.setContextUsage(record.name, recovered);
      }
    }
    return recalculateForModel(stored, effectiveModel);
  }

  async function buildSandboxList(): Promise<SandboxSummary[]> {
    const liveList = await listLiveSandboxesImpl();
    const dbRecords = db.listSandboxes();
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
      const preview = db.getLastMessagePreview(live.name);
      const busy = runner.isBusy(live.name);
      const liveTs = live.last_used_at ? Date.parse(live.last_used_at) : 0;
      const createdTs =
        rec?.created_at ?? (live.created_at ? Date.parse(live.created_at) : Date.now());
      const lastActivityAt = Math.max(
        preview?.created_at ?? 0,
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
        lastPreview: preview?.content?.slice(0, 140) ?? null,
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
        return json({ ok: true, time: Date.now() });
      }

      // List specialized sandbox profiles
      if (pathname === "/api/profiles" && method === "GET") {
        const profiles = listProfiles();
        return json({ profiles });
      }

      // List ~/code repos
      if (pathname === "/api/repos" && method === "GET") {
        const repos = await listCodeRepos();
        return json({ repos });
      }

      // List local Unsloth Studio models (host loopback)
      if (pathname === "/api/unsloth/models" && method === "GET") {
        const result = await listUnslothModels();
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
        const profileObj = assertValidProfile(body.profile);
        const profileId = profileObj?.id ?? null;
        const repoPath =
          typeof body.repoPath === "string" && body.repoPath.trim() ? body.repoPath.trim() : null;
        const repoName = repoPath ? basename(repoPath) : null;
        const rawName = typeof body.name === "string" && body.name.trim()
          ? body.name.trim()
          : generateSandboxName(repoName, profileObj?.namePrefix ?? null);
        const name = assertValidSandboxName(rawName);
        const readOnly = body.readOnly === true || body.workspaceMode === "readonly";
        const cloneMode = !readOnly && body.cloneMode !== false && body.workspaceMode !== "mount";
        const agent = parseAgent(body.agent, "pi");
        const model =
          typeof body.model === "string" && body.model.trim()
            ? body.model.trim()
            : profileObj?.defaultModel ?? getAdapter(agent).defaultModel;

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
                runner.log(name, parsed ? "system" : stream, line);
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

            const record = db.upsertSandbox({
              name,
              profile: profileId,
              repo_path: repoPath,
              repo_name: repoName,
              clone_mode: cloneMode,
              agent,
              model,
              working_dir: workingDir,
            });
            return record;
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
                  runner.log(name, "stderr", `Creation failed: ${msg}`);
                  send("error", { error: msg });
                  finish();
                });
            },
            cancel() {
              // Keep host sandbox creation running if the client disconnects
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

        // PATCH /api/sandboxes/:name (switch agent/model)
        if (!sub && method === "PATCH") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const workingDir = await resolveWorkingDir(name);
          if (!db.getSandbox(name)) {
            db.upsertSandbox({ name, working_dir: workingDir });
          }
          const patch: Parameters<StateDB["updateSandboxSettings"]>[1] = {};
          if (body.agent !== undefined) {
            patch.agent = parseAgent(body.agent, "pi");
          }
          if (body.model !== undefined) {
            patch.model =
              typeof body.model === "string" && body.model.trim() ? body.model.trim() : null;
          }
          const updated = db.updateSandboxSettings(name, patch);
          const contextUsage = updated ? resolveSandboxContextUsage(updated) : null;
          if (updated && contextUsage && updated.context_usage) {
            db.setContextUsage(name, contextUsage);
          }
          if (contextUsage) {
            runner.publish(name, "context", { runId: null, contextUsage });
          }
          return json({ sandbox: updated, contextUsage });
        }

        // DELETE /api/sandboxes/:name
        if (!sub && method === "DELETE") {
          if (runner.isBusy(name)) {
            await runner.cancelTurn(name);
          }
          await destroySandboxHost(name);
          db.deleteSandbox(name);
          media.deleteSandbox(name);
          return json({ ok: true, name });
        }

        // GET /api/sandboxes/:name/image?path=...
        if (sub === "image" && !subArg && method === "GET") {
          const rawPath = url.searchParams.get("path") || "";
          if (!rawPath.trim()) {
            return errorJson("Query parameter 'path' is required", 400);
          }
          const workingDir = await resolveWorkingDir(name);
          const { bytes, mimeType } = await readSandboxImage(name, workingDir, rawPath);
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

        // GET /api/sandboxes/:name/messages
        if (sub === "messages" && method === "GET") {
          const workingDir = await resolveWorkingDir(name);
          let record = db.getSandbox(name);
          if (!record) {
            record = db.upsertSandbox({ name, working_dir: workingDir });
          }
          const messages = db.listMessages(name);
          const active = runner.getActiveRunSnapshot(name);
          // Overlay live in-memory streaming buffer if active
          const mergedMessages = active?.message
            ? messages.map((m) => (m.id === active.message!.id ? active.message! : m))
            : messages;
          const contextUsage = resolveSandboxContextUsage(record);
          return json({
            sandbox: record,
            busy: Boolean(active),
            activeRunId: active?.runId ?? null,
            statusMessage: active?.statusMessage ?? null,
            contextUsage,
            messages: mergedMessages,
          });
        }

        // POST /api/sandboxes/:name/messages
        if (sub === "messages" && method === "POST") {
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
          const agent = body.agent ? parseAgent(body.agent) : undefined;
          const model =
            body.model !== undefined
              ? typeof body.model === "string" && body.model.trim()
                ? body.model.trim()
                : null
              : undefined;

          if (agent !== undefined || model !== undefined) {
            if (!db.getSandbox(name)) {
              db.upsertSandbox({ name, working_dir: workingDir, agent, model });
            } else {
              db.updateSandboxSettings(name, { agent, model });
            }
          }

          const userImages: ImageAttachment[] = [];
          const uploadedPaths: string[] = [];
          for (const item of rawImages) {
            if (!item || typeof item !== "object") continue;
            const rec = item as Record<string, unknown>;
            if (typeof rec.data !== "string" || !rec.data.trim()) {
              return errorJson("Each attached image must include base64 data", 400);
            }
            const imgName =
              typeof rec.name === "string" && rec.name.trim() ? rec.name.trim() : "image.png";
            const imgMime = typeof rec.mimeType === "string" ? rec.mimeType : undefined;
            const { bytes, mimeType } = decodeImageBase64(rec.data, imgMime);
            const sandboxPath = await uploadSandboxImage(name, imgName, bytes);
            const saved = media.saveBytes({
              sandboxName: name,
              bytes,
              mimeType,
              alt: imgName,
              path: sandboxPath,
            });
            userImages.push(saved);
            uploadedPaths.push(sandboxPath);
          }

          const promptForAgent =
            uploadedPaths.length > 0
              ? [
                  ...uploadedPaths.map((p) => `[Attached image: ${p}]`),
                  "",
                  prompt || "Please inspect the attached image(s).",
                ].join("\n")
              : prompt;

          const started = await runner.startTurn({
            sandboxName: name,
            prompt,
            promptForAgent,
            userImages,
            agent,
            model,
            workingDir,
          });
          return json(started, 202);
        }

        // POST /api/sandboxes/:name/cancel
        if (sub === "cancel" && method === "POST") {
          const cancelled = await runner.cancelTurn(name);
          return json({ ok: true, cancelled });
        }

        // GET /api/sandboxes/:name/stream (SSE)
        if (sub === "stream" && method === "GET") {
          const encoder = new TextEncoder();
          let cleanup: (() => void) | null = null;

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              const send = (event: string, data: unknown) => {
                try {
                  controller.enqueue(
                    encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
                  );
                } catch {
                  // stream already closed
                }
              };

              // Immediate snapshot so reconnecting clients catch up seamlessly
              const active = runner.getActiveRunSnapshot(name);
              const rec = db.getSandbox(name);
              const contextUsage = active
                ? active.contextUsage
                : rec
                  ? resolveSandboxContextUsage(rec)
                  : null;
              send("snapshot", {
                busy: Boolean(active),
                activeRunId: active?.runId ?? null,
                statusMessage: active?.statusMessage ?? null,
                contextUsage,
                message: active?.message ?? null,
              });

              const unsub = runner.subscribe(name, (evt) => {
                send(evt.event, evt.data);
              });

              const ping = setInterval(() => {
                try {
                  controller.enqueue(encoder.encode(": ping\n\n"));
                } catch {
                  clearInterval(ping);
                }
              }, 15_000);

              cleanup = () => {
                clearInterval(ping);
                unsub();
              };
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

        // GET /api/sandboxes/:name/diff
        if (sub === "diff" && method === "GET") {
          const workingDir = await resolveWorkingDir(name);
          const diff = await getSandboxDiff(name, workingDir);
          const rec = db.getSandbox(name);
          let repoPath = rec?.repo_path ?? null;
          let cloneMode = rec ? Boolean(rec.clone_mode) : false;

          if (!repoPath) {
            const inspected = await inspectSandbox(name);
            if (inspected.cloneSource) {
              repoPath = inspected.cloneSource;
              cloneMode = true;
              if (rec) {
                db.updateSandboxSettings(name, {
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
        if (sub === "fetch" && method === "POST") {
          const rec = db.getSandbox(name);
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
          runner.log(name, "system", `git fetch ${result.remote}: ${result.output}`);
          return json({ ok: true, ...result });
        }

        // GET /api/sandboxes/:name/logs
        if (sub === "logs" && method === "GET") {
          const limit = Math.min(Number(url.searchParams.get("limit") || 250), 500);
          const logs = db.listLogs(name, limit);
          return json({ logs });
        }

        // POST /api/sandboxes/:name/exec (quick one-off command from Logs drawer)
        if (sub === "exec" && method === "POST") {
          const body = (await req.json().catch(() => ({}))) as Record<string, unknown>;
          const command = typeof body.command === "string" ? body.command.trim() : "";
          if (!command) return errorJson("Command is required", 400);
          const workingDir = await resolveWorkingDir(name);
          runner.log(name, "cmd", `$ ${command}`);
          const res = await runSandboxShell(name, workingDir, command);
          for (const line of res.stdout.split("\n")) {
            if (line) runner.log(name, "stdout", line);
          }
          for (const line of res.stderr.split("\n")) {
            if (line) runner.log(name, "stderr", line);
          }
          runner.log(name, "system", `(exit ${res.exitCode})`);
          return json(res);
        }
      }

      // Static PWA files
      if (method === "GET" || method === "HEAD") {
        const staticResp = serveStatic(pathname);
        if (staticResp) return staticResp;
        // SPA fallback for client routes
        if (!pathname.startsWith("/api/")) {
          const indexResp = serveStatic("/index.html");
          if (indexResp) return indexResp;
        }
      }

      return errorJson("Not found", 404);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const explicitStatus =
        err && typeof err === "object" && "status" in err && typeof err.status === "number"
          ? err.status
          : null;
      const status = explicitStatus ?? (msg.includes("already running") ? 409 : 400);
      return errorJson(msg, status);
    }
  }

  return { db, media, runner, handleRequest };
}

if (import.meta.main) {
  const { handleRequest } = createServer();
  const server = Bun.serve({
    hostname: HOST,
    port: PORT,
    idleTimeout: 255, // Keep SSE streams open cleanly
    fetch: handleRequest,
  });
  console.log(`sbx-web listening on http://${server.hostname}:${server.port}`);
}
