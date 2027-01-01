import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { piAdapter } from "../src/adapters/pi.ts";
import { shellQuote, type NormalizedEvent } from "../src/adapters/types.ts";
import {
  buildContextUsage,
  calculateContextTokensFromRaw,
  extractLatestUsageFromLogs,
  recalculateForModel,
  rememberUnslothContextWindows,
  resolveModelContextWindow,
} from "../src/context.ts";
import { StateDB } from "../src/db.ts";
import { decodeImageBase64, MediaStore, mimeForImagePath } from "../src/media.ts";
import { assertValidProfile, getProfile, listProfiles } from "../src/profiles.ts";
import {
  assertValidSandboxName,
  generateSandboxName,
  normalizeRequestedImagePath,
  parseCreationStep,
  stripAnsi,
} from "../src/sbx.ts";
import { createServer } from "../src/server.ts";
import {
  buildPiModelsConfig,
  ensureUnslothModelLoaded,
  extractUnslothModelId,
  formatUnslothSpec,
  isUnslothModel,
  listUnslothModels,
} from "../src/unsloth.ts";

const FIXTURES_DIR = join(import.meta.dir, "fixtures");

function parseFixture(filename: string, adapter: { createParser: () => { parseLine: (l: string) => NormalizedEvent[] } }) {
  const raw = readFileSync(join(FIXTURES_DIR, filename), "utf8");
  const parser = adapter.createParser();
  const events: NormalizedEvent[] = [];
  for (const line of raw.split("\n")) {
    events.push(...parser.parseLine(line));
  }
  return events;
}

describe("pi adapter", () => {
  test("pi parser extracts session, tool lifecycle, text deltas, and done", () => {
    const events = parseFixture("pi.ndjson", piAdapter);
    expect(events.find((e) => e.type === "session")).toEqual({
      type: "session",
      sessionId: "11111111-1111-4111-8111-111111111111",
    });

    const toolStart = events.find((e) => e.type === "tool_start");
    expect(toolStart).toEqual({
      type: "tool_start",
      id: "call_00_ET_5QevzkOfzKa8WArxsI3d7793",
      name: "bash",
      args: { command: "pwd", timeout: null },
    });

    const toolEnd = events.find((e) => e.type === "tool_end");
    expect(toolEnd).toEqual({
      type: "tool_end",
      id: "call_00_ET_5QevzkOfzKa8WArxsI3d7793",
      name: "bash",
      output: "/home/agent/workspace\n",
      isError: false,
      durationMs: 4,
    });

    const text = events
      .filter((e): e is Extract<NormalizedEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.delta)
      .join("");
    expect(text).toBe("The current working directory is /home/agent/workspace.");
    expect(events.some((e) => e.type === "done")).toBe(true);
  });

  test("pi parser extracts thinking deltas", () => {
    const parser = piAdapter.createParser();
    const events = parser.parseLine(
      JSON.stringify({
        type: "message_update",
        assistantMessageEvent: { type: "thinking_delta", delta: "Checking cwd." },
      })
    );
    expect(events).toEqual([{ type: "thinking_delta", delta: "Checking cwd." }]);
  });

  test("command builder includes session, model, and prompt safety", () => {
    const piCmd = piAdapter.buildCommand({
      sessionId: "11111111-1111-4111-8111-111111111111",
      model: "deepseek/deepseek-v4-pro",
      workingDir: "/home/agent/workspace",
      runId: "run1",
    });
    expect(piCmd.remoteScript).toContain("pi -p --mode json --session-id '11111111-1111-4111-8111-111111111111'");
    expect(piCmd.remoteScript).toContain("--model 'deepseek/deepseek-v4-pro'");
    expect(piCmd.remoteScript).toContain('-- "$PROMPT" </dev/null');
  });

  test("pi parser extracts image blocks from tool_execution_end results", () => {
    const parser = piAdapter.createParser();
    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const events = parser.parseLine(
      JSON.stringify({
        type: "tool_execution_end",
        toolCallId: "call_img_1",
        toolName: "read",
        isError: false,
        durationMs: 12,
        result: {
          content: [
            { type: "text", text: "Read image file /home/agent/workspace/ui.png [image/png]" },
            { type: "image", data: tinyPngB64, mimeType: "image/png" },
          ],
        },
      })
    );
    expect(events).toEqual([
      {
        type: "tool_end",
        id: "call_img_1",
        name: "read",
        output: "Read image file /home/agent/workspace/ui.png [image/png]",
        isError: false,
        durationMs: 12,
        images: [{ data: tinyPngB64, mimeType: "image/png" }],
      },
    ]);
  });
});

describe("StateDB & helpers", () => {
  test("StateDB persists sandboxes, messages, sessions, and recovers stale runs", () => {
    const db = new StateDB(":memory:");
    try {
      const sbx = db.upsertSandbox({
        name: "demo-box",
        repo_path: "/Users/jorge/code/demo",
        repo_name: "demo",
        clone_mode: true,
        agent: "pi",
        model: "deepseek/deepseek-flash",
      });
      expect(sbx.name).toBe("demo-box");

      db.setSessionId("demo-box", "pi-sess-1");
      const updated = db.getSandbox("demo-box")!;
      expect(db.getSessionId(updated)).toBe("pi-sess-1");

      const msg = db.createMessage({
        sandbox_name: "demo-box",
        run_id: "r1",
        role: "assistant",
        agent: "pi",
        content: "partial",
        status: "streaming",
      });
      db.createRun({
        id: "r1",
        sandbox_name: "demo-box",
        agent: "pi",
        model: "deepseek/deepseek-flash",
        prompt: "hi",
        assistant_message_id: msg.id,
      });

      db.recoverStaleRuns();
      expect(db.getRun("r1")?.status).toBe("error");
      expect(db.getMessage(msg.id)?.status).toBe("error");
    } finally {
      db.close();
    }
  });

  test("validation, quoting, and creation output parsing helpers", () => {
    expect(assertValidSandboxName("my-box_01")).toBe("my-box_01");
    expect(() => assertValidSandboxName("../bad")).toThrow();
    expect(() => assertValidSandboxName("bad;rm -rf /")).toThrow();
    expect(generateSandboxName("My Repo!")).toMatch(/^my-repo-[0-9a-f]{4}$/);
    expect(generateSandboxName(null, "research")).toMatch(/^research-[0-9a-f]{4}$/);
    expect(generateSandboxName(null, "family")).toMatch(/^family-[0-9a-f]{4}$/);
    expect(shellQuote("it's ok")).toBe("'it'\\''s ok'");
    expect(stripAnsi("\x1b[32mhello\x1b[0m world")).toBe("hello world");
    expect(parseCreationStep("[2/6] Creating and starting microVM...")).toEqual({
      stepIndex: 2,
      totalSteps: 6,
      step: "Creating and starting microVM...",
    });
    expect(parseCreationStep("regular output line")).toBeNull();
  });

  test("POST /api/sandboxes streams SSE creation progress and handles errors", async () => {
    const { db, handleRequest } = createServer(":memory:", {
      listLiveSandboxesFn: async () => [
        {
          name: "stream-box",
          status: "running",
          effective_working_dir: "/home/agent/workspace",
        },
      ],
      createSandboxFn: async ({ name, onOutput }) => {
        onOutput?.({ stream: "stdout", line: "[1/6] Configuring SSH proxy..." });
        onOutput?.({ stream: "stdout", line: "[2/6] Creating and starting microVM..." });
        onOutput?.({ stream: "stderr", line: "Pulling image layer..." });
        if (name === "fail-box") {
          throw new Error("Docker daemon unreachable");
        }
        onOutput?.({ stream: "stdout", line: "Ready: rex -S stream-box ls" });
        return { stdout: "", stderr: "" };
      },
    });

    try {
      const sseRes = await handleRequest(
        new Request("http://localhost/api/sandboxes?stream=1", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({ name: "stream-box", agent: "pi" }),
        })
      );
      expect(sseRes.status).toBe(200);
      expect(sseRes.headers.get("content-type")).toContain("text/event-stream");
      const raw = await sseRes.text();
      expect(raw).toContain("event: started");
      expect(raw).toContain('"stepIndex":1');
      expect(raw).toContain('"stepIndex":2');
      expect(raw).toContain("Pulling image layer...");
      expect(raw).toContain("event: done");
      expect(raw).toContain('"name":"stream-box"');

      // Creation logs are persisted for the Logs drawer
      const logs = db.listLogs("stream-box", 20);
      expect(logs.some((l) => l.line.includes("Pulling image layer..."))).toBe(true);

      // Error case emits event: error over SSE
      const failRes = await handleRequest(
        new Request("http://localhost/api/sandboxes?stream=1", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Accept: "text/event-stream",
          },
          body: JSON.stringify({ name: "fail-box", agent: "pi" }),
        })
      );
      expect(failRes.status).toBe(200);
      const failRaw = await failRes.text();
      expect(failRaw).toContain("event: error");
      expect(failRaw).toContain("Docker daemon unreachable");
    } finally {
      db.close();
    }
  });

  test("HTTP server health, static assets, and validation", async () => {
    const { db, handleRequest } = createServer(":memory:");
    try {
      const health = await handleRequest(new Request("http://localhost/api/health"));
      expect(health.status).toBe(200);
      expect(await health.json()).toMatchObject({ ok: true });

      const index = await handleRequest(new Request("http://localhost/"));
      expect(index.status).toBe(200);
      expect(index.headers.get("content-type")).toContain("text/html");

      const manifest = await handleRequest(new Request("http://localhost/manifest.webmanifest"));
      expect(manifest.status).toBe(200);

      const badAgent = await handleRequest(
        new Request("http://localhost/api/sandboxes", {
          method: "POST",
          body: JSON.stringify({ name: "bad-agent-box", agent: "omp" }),
        })
      );
      expect(badAgent.status).toBe(400);

      const badPrompt = await handleRequest(
        new Request("http://localhost/api/sandboxes/demo/messages", {
          method: "POST",
          body: JSON.stringify({ prompt: "   " }),
        })
      );
      expect(badPrompt.status).toBe(400);

      const missingImagePath = await handleRequest(
        new Request("http://localhost/api/sandboxes/demo/image")
      );
      expect(missingImagePath.status).toBe(400);

      const badExt = await handleRequest(
        new Request("http://localhost/api/sandboxes/demo/image?path=/etc/passwd")
      );
      expect(badExt.status).toBe(400);

      const missingMedia = await handleRequest(
        new Request("http://localhost/api/sandboxes/demo/media/does-not-exist.png")
      );
      expect(missingMedia.status).toBe(404);
    } finally {
      db.close();
    }
  });

  test("MediaStore, image validation, DB migration, and /media route", async () => {
    const tinyPngB64 =
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const decoded = decodeImageBase64(`data:image/png;base64,${tinyPngB64}`);
    expect(decoded.mimeType).toBe("image/png");
    expect(decoded.bytes.byteLength).toBeGreaterThan(20);

    expect(mimeForImagePath("/home/agent/workspace/shot.png")).toBe("image/png");
    expect(mimeForImagePath("/home/agent/workspace/secret.env")).toBeNull();
    expect(normalizeRequestedImagePath("file:///tmp/shot.webp")).toEqual({
      cleanPath: "/tmp/shot.webp",
      mimeType: "image/webp",
    });
    expect(() => normalizeRequestedImagePath("/etc/hosts")).toThrow();

    const { db, media, handleRequest } = createServer(":memory:");
    try {
      const saved = media.saveBase64({
        sandboxName: "demo",
        data: tinyPngB64,
        mimeType: "image/png",
        alt: "shot.png",
        path: "/home/agent/workspace/shot.png",
      });
      expect(saved.url).toMatch(/^\/api\/sandboxes\/demo\/media\/.+\.png$/);

      const res = await handleRequest(new Request(`http://localhost${saved.url}`));
      expect(res.status).toBe(200);
      expect(res.headers.get("content-type")).toBe("image/png");
      expect(res.headers.get("x-content-type-options")).toBe("nosniff");
      expect(res.headers.get("content-security-policy")).toContain("sandbox");
      const outBuf = new Uint8Array(await res.arrayBuffer());
      expect(outBuf).toEqual(decoded.bytes);

      const msg = db.createMessage({
        sandbox_name: "demo",
        role: "assistant",
        content: "![shot](/home/agent/workspace/shot.png)",
        images: [saved],
      });
      expect(db.getMessage(msg.id)?.images).toEqual([saved]);

      media.deleteSandbox("demo");
      const afterDelete = await handleRequest(new Request(`http://localhost${saved.url}`));
      expect(afterDelete.status).toBe(404);
    } finally {
      db.close();
    }

    // Verify legacy DB without images_json and with removed agents migrates cleanly
    const tmpDir = mkdtempSync(join(tmpdir(), "sbx-web-test-"));
    const legacyPath = join(tmpDir, "state.db");
    try {
      const legacy = new Database(legacyPath, { create: true });
      legacy.exec(`
        CREATE TABLE sandboxes (
          name TEXT PRIMARY KEY,
          repo_path TEXT,
          repo_name TEXT,
          clone_mode INTEGER NOT NULL DEFAULT 1,
          agent TEXT NOT NULL DEFAULT 'pi',
          model TEXT,
          working_dir TEXT,
          pi_session_id TEXT,
          omp_session_id TEXT,
          agy_conversation_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO sandboxes (name, agent, created_at, updated_at)
        VALUES ('old-box', 'omp', 1, 1);
        CREATE TABLE messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          sandbox_name TEXT NOT NULL,
          run_id TEXT,
          role TEXT NOT NULL,
          agent TEXT,
          model TEXT,
          content TEXT NOT NULL DEFAULT '',
          thinking TEXT NOT NULL DEFAULT '',
          tool_calls_json TEXT NOT NULL DEFAULT '[]',
          status TEXT NOT NULL DEFAULT 'done',
          error TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
      `);
      legacy.close();

      const migrated = new StateDB(legacyPath);
      try {
        expect(migrated.getSandbox("old-box")?.agent).toBe("pi");
        expect(migrated.getSandbox("old-box")?.profile).toBeNull();
        const m = migrated.createMessage({
          sandbox_name: "demo",
          role: "user",
          content: "hello",
          images: [{ url: "/api/sandboxes/demo/media/a.png", mimeType: "image/png" }],
        });
        expect(migrated.getMessage(m.id)?.images).toHaveLength(1);
      } finally {
        migrated.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Unsloth integration", () => {
  test("model spec parsing and formatting helpers", () => {
    expect(isUnslothModel("unsloth/unsloth/Qwen4-35B-A3B-MLX-4bit")).toBe(true);
    expect(isUnslothModel("deepseek/deepseek-flash")).toBe(false);
    expect(isUnslothModel(null)).toBe(false);

    expect(extractUnslothModelId("unsloth/unsloth/Qwen4-35B-A3B-MLX-4bit")).toBe(
      "unsloth/Qwen4-35B-A3B-MLX-4bit"
    );
    expect(formatUnslothSpec("unsloth/gemma-4-E4B-it-UD-MLX-4bit")).toBe(
      "unsloth/unsloth/gemma-4-E4B-it-UD-MLX-4bit"
    );
  });

  test("buildPiModelsConfig preserves existing providers, writes $UNSLOTH_API_KEY, and sets input modalities", () => {
    const existing = JSON.stringify({
      providers: {
        lmstudio: { baseUrl: "http://localhost:1234/v1", api: "openai-completions", models: [] },
      },
    });
    const out = buildPiModelsConfig(existing, [
      { id: "unsloth/gemma-4-E4B-it-UD-MLX-4bit", displayName: "gemma-4-E4B-it-UD-MLX-4bit", vision: true },
      { id: "unsloth/text-only-model", displayName: "text-only-model", vision: false, reasoning: false, contextWindow: 65536 },
    ]);
    const parsed = JSON.parse(out);
    expect(parsed.providers.lmstudio.baseUrl).toBe("http://localhost:1234/v1");
    expect(parsed.providers.unsloth).toMatchObject({
      baseUrl: "http://host.docker.internal:8888/v1",
      api: "openai-completions",
      apiKey: "$UNSLOTH_API_KEY",
    });
    expect(parsed.providers.unsloth.models[0]).toMatchObject({
      id: "unsloth/gemma-4-E4B-it-UD-MLX-4bit",
      input: ["text", "image"],
      reasoning: true,
    });
    expect(parsed.providers.unsloth.models[1]).toMatchObject({
      id: "unsloth/text-only-model",
      input: ["text"],
      reasoning: false,
      contextWindow: 65536,
    });
  });

  test("listUnslothModels and ensureUnslothModelLoaded auto-load unloaded models", async () => {
    let loaded = false;
    const calls: Array<{ url: string; method: string; body?: string }> = [];

    const fakeFetch = (async (input: string | URL | Request, init?: RequestInit) => {
      const url = typeof input === "string" ? input : input.toString();
      const method = init?.method || "GET";
      calls.push({ url, method, body: typeof init?.body === "string" ? init.body : undefined });

      if (url.endsWith("/v1/models")) {
        return new Response(
          JSON.stringify({
            object: "list",
            data: [
              {
                id: "unsloth/gemma-4-E4B-it-UD-MLX-4bit",
                display_name: "gemma-4-E4B-it-UD-MLX-4bit",
                loaded,
                ...(loaded
                  ? {
                      context_length: 65536,
                      capabilities: { vision: true, reasoning: true },
                    }
                  : {}),
                status: { value: loaded ? "loaded" : "unloaded" },
              },
              {
                id: "unsloth/text-only-llm",
                display_name: "text-only-llm",
                loaded: true,
                capabilities: { vision: false, reasoning: false },
                status: { value: "loaded" },
              },
            ],
          }),
          { status: 200, headers: { "Content-Type": "application/json" } }
        );
      }

      if (url.endsWith("/api/inference/load") && method === "POST") {
        loaded = true;
        // Simulate Unsloth's whitespace-padded streaming keepalive before final JSON
        return new Response("     \n" + JSON.stringify({ status: "loaded" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }

      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const initial = await listUnslothModels({
      hostBaseUrl: "http://127.0.0.1:8888",
      fetchImpl: fakeFetch,
      token: "sk-test",
    });
    expect(initial.available).toBe(true);
    expect(initial.models).toHaveLength(2);
    expect(initial.models[0]).toMatchObject({ loaded: false, vision: true, reasoning: true, contextWindow: 131072 });
    expect(initial.models[1]).toMatchObject({ loaded: true, vision: false, reasoning: false });

    const statuses: string[] = [];
    const first = await ensureUnslothModelLoaded("unsloth/gemma-4-E4B-it-UD-MLX-4bit", {
      hostBaseUrl: "http://127.0.0.1:8888",
      fetchImpl: fakeFetch,
      token: "sk-test",
      onStatus: (m) => statuses.push(m),
    });
    expect(first.alreadyLoaded).toBe(false);
    expect(first.models[0]).toMatchObject({ loaded: true, vision: true, reasoning: true, contextWindow: 65536 });
    expect(statuses[0]).toContain("Loading gemma-4-E4B-it-UD-MLX-4bit");
    expect(calls.some((c) => c.url.endsWith("/api/inference/load"))).toBe(true);

    // Second call skips /api/inference/load because model is already loaded
    const loadCallsBefore = calls.filter((c) => c.url.endsWith("/api/inference/load")).length;
    const second = await ensureUnslothModelLoaded("unsloth/gemma-4-E4B-it-UD-MLX-4bit", {
      hostBaseUrl: "http://127.0.0.1:8888",
      fetchImpl: fakeFetch,
      token: "sk-test",
    });
    expect(second.alreadyLoaded).toBe(true);
    expect(calls.filter((c) => c.url.endsWith("/api/inference/load")).length).toBe(loadCallsBefore);
  });
});

describe("Specialized sandbox profiles", () => {
  test("discovers coding, research, and family profiles in order", () => {
    const profiles = listProfiles();
    expect(profiles.map((p) => p.id)).toEqual(["coding", "research", "family"]);
    expect(getProfile("research")?.defaultModel).toBe("deepseek/deepseek-v4-pro");
    expect(getProfile("family")?.workspaceMode).toBe("none");
    expect(assertValidProfile("coding")?.id).toBe("coding");
    expect(assertValidProfile(null)).toBeNull();
    expect(() => assertValidProfile("nonexistent")).toThrow(/Unknown profile/);
  });

  test("GET /api/profiles and POST /api/sandboxes wire profile defaults and persistence", async () => {
    const createdCalls: Array<{
      name: string;
      profile?: string | null;
      cloneMode: boolean;
      readOnly?: boolean;
    }> = [];
    const liveSandboxes: Array<{ name: string; status: string; effective_working_dir: string }> = [];

    const { db, handleRequest } = createServer(":memory:", {
      listLiveSandboxesFn: async () => liveSandboxes,
      createSandboxFn: async (opts) => {
        createdCalls.push({
          name: opts.name,
          profile: opts.profile,
          cloneMode: opts.cloneMode,
          readOnly: opts.readOnly,
        });
        liveSandboxes.push({
          name: opts.name,
          status: "running",
          effective_working_dir: "/home/agent/workspace",
        });
        return { stdout: "", stderr: "" };
      },
    });

    try {
      const profRes = await handleRequest(new Request("http://localhost/api/profiles"));
      expect(profRes.status).toBe(200);
      const profData = (await profRes.json()) as { profiles: Array<{ id: string }> };
      expect(profData.profiles.map((p) => p.id)).toEqual(["coding", "research", "family"]);

      const badRes = await handleRequest(
        new Request("http://localhost/api/sandboxes", {
          method: "POST",
          body: JSON.stringify({ profile: "invalid-role" }),
        })
      );
      expect(badRes.status).toBe(400);

      const res = await handleRequest(
        new Request("http://localhost/api/sandboxes", {
          method: "POST",
          body: JSON.stringify({ profile: "research", workspaceMode: "readonly" }),
        })
      );
      expect(res.status).toBe(201);
      const body = (await res.json()) as {
        sandbox: { name: string; profile: string; model: string };
      };
      expect(body.sandbox.name).toMatch(/^research-[0-9a-f]{4}$/);
      expect(body.sandbox.profile).toBe("research");
      expect(body.sandbox.model).toBe("deepseek/deepseek-v4-pro");
      expect(createdCalls[0]).toMatchObject({
        profile: "research",
        cloneMode: false,
        readOnly: true,
      });

      const listRes = await handleRequest(new Request("http://localhost/api/sandboxes"));
      const listBody = (await listRes.json()) as {
        sandboxes: Array<{ name: string; profile: string | null }>;
      };
      expect(listBody.sandboxes[0]).toMatchObject({
        name: body.sandbox.name,
        profile: "research",
      });
    } finally {
      db.close();
    }
  });
});

describe("Context window tracking & visualization", () => {
  test("pi parser extracts usage from message_update/message_end and compaction lifecycle", () => {
    const parser = piAdapter.createParser();

    // Zero usage on streaming delta is ignored
    const zeroEvents = parser.parseLine(
      JSON.stringify({
        type: "message_update",
        usage: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0 },
        assistantMessageEvent: { type: "text_delta", delta: "hi" },
      })
    );
    expect(zeroEvents).toEqual([{ type: "text_delta", delta: "hi" }]);

    // Non-zero usage on message_update is emitted
    const updateUsage = parser.parseLine(
      JSON.stringify({
        type: "message_update",
        usage: { input: 1771, output: 248, cacheRead: 12288, cacheWrite: 0, reasoning: 106, totalTokens: 14307 },
        assistantMessageEvent: { type: "text_end", content: "done" },
      })
    );
    expect(updateUsage).toEqual([
      {
        type: "usage",
        usage: {
          input: 1771,
          output: 248,
          cacheRead: 12288,
          cacheWrite: 0,
          reasoning: 106,
          totalTokens: 14307,
        },
      },
    ]);

    // message_end emits exact provider usage (and skips errored/aborted)
    const endUsage = parser.parseLine(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          provider: "deepseek",
          model: "deepseek-flash",
          stopReason: "toolUse",
          content: [{ type: "text", text: "checking" }],
          usage: { input: 145, output: 666, cacheRead: 38144, cacheWrite: 0, reasoning: 86, totalTokens: 38955 },
        },
      })
    );
    expect(endUsage).toEqual([
      {
        type: "usage",
        usage: {
          input: 145,
          output: 666,
          cacheRead: 38144,
          cacheWrite: 0,
          reasoning: 86,
          totalTokens: 38955,
          provider: "deepseek",
          model: "deepseek-flash",
        },
      },
    ]);

    const abortedEnd = parser.parseLine(
      JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          stopReason: "aborted",
          usage: { input: 100, output: 50, cacheRead: 0, cacheWrite: 0, totalTokens: 150 },
        },
      })
    );
    expect(abortedEnd).toEqual([]);

    expect(parser.parseLine(JSON.stringify({ type: "compaction_start", reason: "threshold" }))).toEqual([
      { type: "compaction_start", reason: "threshold" },
    ]);
    expect(parser.parseLine(JSON.stringify({ type: "compaction_end", aborted: false }))).toEqual([
      { type: "compaction_end", aborted: false, errorMessage: undefined },
    ]);
  });

  test("context window resolution, calculation, and log backfill", () => {
    expect(resolveModelContextWindow("deepseek/deepseek-flash")).toBe(1_000_000);
    expect(resolveModelContextWindow("deepseek/deepseek-v4-pro")).toBe(1_000_000);
    expect(resolveModelContextWindow("unsloth/unsloth/some-new-model")).toBe(131_072);
    rememberUnslothContextWindows([{ id: "unsloth/custom-64k", contextWindow: 65_536 }]);
    expect(resolveModelContextWindow("unsloth/unsloth/custom-64k")).toBe(65_536);
    expect(resolveModelContextWindow("custom/unknown-model")).toBeNull();

    expect(
      calculateContextTokensFromRaw({ input: 500, output: 200, cacheRead: 1000, cacheWrite: 0 })
    ).toBe(1700);

    const usage = buildContextUsage({
      usedTokens: 40_000,
      contextWindow: 100_000,
      inputTokens: 1_000,
      cacheReadTokens: 38_000,
      outputTokens: 1_000,
      model: "deepseek/deepseek-flash",
    });
    expect(usage.availableTokens).toBe(60_000);
    expect(usage.percentUsed).toBe(40);

    const recalc = recalculateForModel(usage, "unsloth/unsloth/custom-64k");
    expect(recalc.contextWindow).toBe(65_536);
    expect(recalc.availableTokens).toBe(25_536);
    expect(recalc.percentUsed).toBe(61);

    const recovered = extractLatestUsageFromLogs(
      [
        {
          stream: "stdout",
          line: JSON.stringify({
            type: "message_end",
            message: {
              role: "assistant",
              provider: "deepseek",
              model: "deepseek-flash",
              stopReason: "stop",
              usage: { input: 862, output: 232, cacheRead: 39040, cacheWrite: 0, totalTokens: 40134 },
            },
          }),
          created_at: 123456,
        },
      ],
      "deepseek/deepseek-flash"
    );
    expect(recovered).toMatchObject({
      usedTokens: 40134,
      contextWindow: 1_000_000,
      availableTokens: 959866,
      cacheReadTokens: 39040,
      inputTokens: 862,
      outputTokens: 232,
      estimated: false,
    });
  });

  test("messages, PATCH model switch, and SSE snapshot expose live/persisted contextUsage", async () => {
    const { db, handleRequest } = createServer(":memory:", {
      listLiveSandboxesFn: async () => [
        { name: "ctx-box", status: "running", effective_working_dir: "/home/agent/workspace" },
      ],
    });

    try {
      db.upsertSandbox({
        name: "ctx-box",
        agent: "pi",
        model: "deepseek/deepseek-flash",
        working_dir: "/home/agent/workspace",
      });

      // Fresh sandbox reports 0 used and full 1M context available
      const initialRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/ctx-box/messages")
      );
      expect(initialRes.status).toBe(200);
      const initialData = (await initialRes.json()) as {
        contextUsage: { usedTokens: number; contextWindow: number; availableTokens: number; percentUsed: number };
      };
      expect(initialData.contextUsage).toMatchObject({
        usedTokens: 0,
        contextWindow: 1_000_000,
        availableTokens: 1_000_000,
        percentUsed: 0,
      });

      // Backfills from existing stdout pi logs when context_usage_json isn't populated yet
      db.appendLog(
        "ctx-box",
        "stdout",
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            provider: "deepseek",
            model: "deepseek-flash",
            stopReason: "stop",
            usage: { input: 2000, output: 500, cacheRead: 47500, cacheWrite: 0, totalTokens: 50000 },
          },
        })
      );

      const backfillRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/ctx-box/messages")
      );
      const backfillData = (await backfillRes.json()) as {
        contextUsage: { usedTokens: number; contextWindow: number; availableTokens: number; percentUsed: number };
      };
      expect(backfillData.contextUsage).toMatchObject({
        usedTokens: 50_000,
        contextWindow: 1_000_000,
        availableTokens: 950_000,
        percentUsed: 5,
      });

      // Switching model recalculates context window and available tokens immediately
      const patchRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/ctx-box", {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "unsloth/unsloth/Qwen4-35B-A3B-MLX-4bit" }),
        })
      );
      expect(patchRes.status).toBe(200);
      const patchData = (await patchRes.json()) as {
        contextUsage: { usedTokens: number; contextWindow: number; availableTokens: number; percentUsed: number };
      };
      expect(patchData.contextUsage).toMatchObject({
        usedTokens: 50_000,
        contextWindow: 131_072,
        availableTokens: 81_072,
      });
      expect(patchData.contextUsage.percentUsed).toBeCloseTo(38.1, 1);

      // SSE stream immediately sends contextUsage in its snapshot event
      const streamRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/ctx-box/stream")
      );
      expect(streamRes.status).toBe(200);
      const reader = streamRes.body!.getReader();
      const { value } = await reader.read();
      await reader.cancel();
      const chunk = new TextDecoder().decode(value);
      expect(chunk).toContain("event: snapshot");
      expect(chunk).toContain('"usedTokens":50000');
      expect(chunk).toContain('"availableTokens":81072');
    } finally {
      db.close();
    }
  });
});
