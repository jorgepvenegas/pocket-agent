import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, test } from "node:test";
import {
  buildContextUsage,
  calculateContextTokensFromRaw,
  estimateTokensFromText,
  extractRawUsage,
  recalculateForModel,
  rememberUnslothContextWindows,
  resolveModelContextWindow,
} from "../src/context.ts";
import { decodeImageBase64, MediaStore, mimeForImagePath } from "../src/media.ts";
import {
  createHostModels,
  formatModelRef,
  parseModelSpec,
  refreshUnslothProvider,
} from "../src/models.ts";
import { assertValidProfile, getProfile, listProfiles } from "../src/profiles.ts";
import {
  assertValidSandboxName,
  generateSandboxName,
  normalizeRequestedImagePath,
  parseCreationStep,
  shellQuote,
  stripAnsi,
} from "../src/sbx.ts";
import {
  clearSecretCache,
  getHostSecret,
  listConfiguredProviders,
} from "../src/secrets.ts";
import {
  isGemma4ModelId,
  normalizeGemma4AssistantMessage,
  sanitizeGemma4ProviderPayload,
  splitGemmaChannelLeak,
} from "../src/extensions/unsloth-autoload.ts";
import {
  buildPiModelsConfig,
  ensureUnslothModelLoaded,
  extractUnslothModelId,
  formatUnslothSpec,
  isUnslothModel,
  listUnslothModels,
} from "../src/unsloth.ts";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

describe("Specialized sandbox profiles", () => {
  test("discovers coding, research, and family profiles in order", () => {
    const profiles = listProfiles();
    assert.deepEqual(
      profiles.map((p) => p.id),
      ["coding", "research", "family"]
    );
    assert.equal(getProfile("research")?.defaultModel, "deepseek/deepseek-v4-pro");
    assert.equal(getProfile("family")?.workspaceMode, "none");
    assert.equal(assertValidProfile("coding")?.id, "coding");
    assert.equal(assertValidProfile(null), null);
    assert.throws(() => assertValidProfile("nonexistent"), /Unknown profile/);
  });
});

describe("sbx validation, quoting, and creation output parsing", () => {
  test("validates sandbox names, generates names, quotes shell args, and parses creation steps", () => {
    assert.equal(assertValidSandboxName("my-box_01"), "my-box_01");
    assert.throws(() => assertValidSandboxName("../bad"));
    assert.throws(() => assertValidSandboxName("bad;rm -rf /"));
    assert.match(generateSandboxName("My Repo!"), /^my-repo-[0-9a-f]{4}$/);
    assert.match(generateSandboxName(null, "research"), /^research-[0-9a-f]{4}$/);
    assert.match(generateSandboxName(null, "family"), /^family-[0-9a-f]{4}$/);
    assert.equal(shellQuote("it's ok"), "'it'\\''s ok'");
    assert.equal(stripAnsi("\x1b[32mhello\x1b[0m world"), "hello world");
    assert.deepEqual(parseCreationStep("[2/6] Creating and starting microVM..."), {
      stepIndex: 2,
      totalSteps: 6,
      step: "Creating and starting microVM...",
    });
    assert.equal(parseCreationStep("regular output line"), null);
  });

  test("normalizes requested image paths and rejects non-image extensions", () => {
    assert.deepEqual(normalizeRequestedImagePath("file:///tmp/shot.webp"), {
      cleanPath: "/tmp/shot.webp",
      mimeType: "image/webp",
    });
    assert.deepEqual(normalizeRequestedImagePath("charts/output.svg"), {
      cleanPath: "charts/output.svg",
      mimeType: "image/svg+xml",
    });
    assert.throws(() => normalizeRequestedImagePath("/etc/hosts"));
    assert.throws(() => normalizeRequestedImagePath(""));
  });
});

describe("MediaStore & image decoding", () => {
  test("decodes base64 images and detects MIME types by extension", () => {
    const decoded = decodeImageBase64(`data:image/png;base64,${TINY_PNG_B64}`);
    assert.equal(decoded.mimeType, "image/png");
    assert.ok(decoded.bytes.byteLength > 20);

    const rawDecoded = decodeImageBase64(TINY_PNG_B64);
    assert.equal(rawDecoded.mimeType, "image/png");
    assert.deepEqual(rawDecoded.bytes, decoded.bytes);

    assert.equal(mimeForImagePath("/home/agent/workspace/shot.png"), "image/png");
    assert.equal(mimeForImagePath("/home/agent/workspace/secret.env"), null);
    assert.throws(() => decodeImageBase64(""));
  });

  test("in-memory MediaStore saves, reads, deduplicates deterministic keys, and deletes by sandbox", () => {
    const media = new MediaStore(null);
    const saved1 = media.saveBase64({
      sandboxName: "demo",
      data: TINY_PNG_B64,
      mimeType: "image/png",
      alt: "shot.png",
      path: "/home/agent/workspace/shot.png",
      deterministicKey: "e-42-img-0",
    });
    const saved2 = media.saveBase64({
      sandboxName: "demo",
      data: TINY_PNG_B64,
      mimeType: "image/png",
      deterministicKey: "e-42-img-0",
    });

    assert.equal(saved1.url, "/api/sandboxes/demo/media/e-42-img-0.png");
    assert.equal(saved2.url, saved1.url);

    const readBack = media.read("demo", "e-42-img-0.png");
    assert.ok(readBack);
    assert.equal(readBack.mimeType, "image/png");
    assert.deepEqual(readBack.bytes, decodeImageBase64(TINY_PNG_B64).bytes);

    // Path traversal / invalid filenames are rejected
    assert.equal(media.read("demo", "../other/e-42-img-0.png"), null);

    media.deleteSandbox("demo");
    assert.equal(media.read("demo", "e-42-img-0.png"), null);
  });

  test("disk-backed MediaStore persists and cleans up files", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "sbx-media-test-"));
    try {
      const media = new MediaStore(tmpDir);
      const saved = media.saveBase64({
        sandboxName: "disk-box",
        data: TINY_PNG_B64,
        mimeType: "image/png",
        deterministicKey: "entry-1-img-0",
      });
      assert.equal(saved.url, "/api/sandboxes/disk-box/media/entry-1-img-0.png");
      const loaded = media.read("disk-box", "entry-1-img-0.png");
      assert.ok(loaded);
      assert.equal(loaded.mimeType, "image/png");

      media.deleteSandbox("disk-box");
      assert.equal(media.read("disk-box", "entry-1-img-0.png"), null);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("Unsloth integration", () => {
  test("model spec parsing and formatting helpers", () => {
    assert.equal(isUnslothModel("unsloth/unsloth/Qwen4-35B-A3B-MLX-4bit"), true);
    assert.equal(isUnslothModel("deepseek/deepseek-flash"), false);
    assert.equal(isUnslothModel(null), false);

    assert.equal(
      extractUnslothModelId("unsloth/unsloth/Qwen4-35B-A3B-MLX-4bit"),
      "unsloth/Qwen4-35B-A3B-MLX-4bit"
    );
    assert.equal(
      formatUnslothSpec("unsloth/gemma-4-E4B-it-UD-MLX-4bit"),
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
      {
        id: "unsloth/gemma-4-E4B-it-UD-MLX-4bit",
        displayName: "gemma-4-E4B-it-UD-MLX-4bit",
        vision: true,
      },
      {
        id: "unsloth/text-only-model",
        displayName: "text-only-model",
        vision: false,
        reasoning: false,
        contextWindow: 65536,
      },
    ]);
    const parsed = JSON.parse(out);
    assert.equal(parsed.providers.lmstudio.baseUrl, "http://localhost:1234/v1");
    assert.equal(parsed.providers.unsloth.baseUrl, "http://host.docker.internal:8888/v1");
    assert.equal(parsed.providers.unsloth.api, "openai-completions");
    assert.equal(parsed.providers.unsloth.apiKey, "$UNSLOTH_API_KEY");
    assert.equal(parsed.providers.unsloth.models[0].id, "unsloth/gemma-4-E4B-it-UD-MLX-4bit");
    assert.deepEqual(parsed.providers.unsloth.models[0].input, ["text", "image"]);
    assert.equal(parsed.providers.unsloth.models[0].reasoning, true);
    assert.equal(parsed.providers.unsloth.models[1].id, "unsloth/text-only-model");
    assert.deepEqual(parsed.providers.unsloth.models[1].input, ["text"]);
    assert.equal(parsed.providers.unsloth.models[1].reasoning, false);
    assert.equal(parsed.providers.unsloth.models[1].contextWindow, 65536);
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
    assert.equal(initial.available, true);
    assert.equal(initial.models.length, 2);
    assert.equal(initial.models[0].loaded, false);
    assert.equal(initial.models[0].vision, true);
    assert.equal(initial.models[0].reasoning, true);
    assert.equal(initial.models[0].contextWindow, 131072);
    assert.equal(initial.models[1].loaded, true);
    assert.equal(initial.models[1].vision, false);
    assert.equal(initial.models[1].reasoning, false);

    const statuses: string[] = [];
    const first = await ensureUnslothModelLoaded("unsloth/gemma-4-E4B-it-UD-MLX-4bit", {
      hostBaseUrl: "http://127.0.0.1:8888",
      fetchImpl: fakeFetch,
      token: "sk-test",
      onStatus: (m) => statuses.push(m),
    });
    assert.equal(first.alreadyLoaded, false);
    assert.equal(first.models[0].loaded, true);
    assert.equal(first.models[0].contextWindow, 65536);
    assert.match(statuses[0], /Loading gemma-4-E4B-it-UD-MLX-4bit/);
    assert.equal(
      calls.some((c) => c.url.endsWith("/api/inference/load")),
      true
    );

    const loadCallsBefore = calls.filter((c) => c.url.endsWith("/api/inference/load")).length;
    const second = await ensureUnslothModelLoaded("unsloth/gemma-4-E4B-it-UD-MLX-4bit", {
      hostBaseUrl: "http://127.0.0.1:8888",
      fetchImpl: fakeFetch,
      token: "sk-test",
    });
    assert.equal(second.alreadyLoaded, true);
    assert.equal(
      calls.filter((c) => c.url.endsWith("/api/inference/load")).length,
      loadCallsBefore
    );
  });
});

describe("Context window math", () => {
  test("resolves known and cached Unsloth windows, calculates tokens, and recalculates on model switch", () => {
    assert.equal(resolveModelContextWindow("deepseek/deepseek-flash"), 1_000_000);
    assert.equal(resolveModelContextWindow("deepseek/deepseek-v4-pro"), 1_000_000);
    assert.equal(resolveModelContextWindow("unsloth/unsloth/some-new-model"), 131_072);
    rememberUnslothContextWindows([{ id: "unsloth/custom-64k", contextWindow: 65_536 }]);
    assert.equal(resolveModelContextWindow("unsloth/unsloth/custom-64k"), 65_536);
    assert.equal(resolveModelContextWindow("custom/unknown-model"), null);
    assert.equal(resolveModelContextWindow("custom/unknown-model", 256_000), 256_000);

    assert.equal(
      calculateContextTokensFromRaw({ input: 500, output: 200, cacheRead: 1000, cacheWrite: 0 }),
      1700
    );
    assert.ok(estimateTokensFromText("hello world", 1) > 0);
    assert.deepEqual(
      extractRawUsage(
        { input: 100, output: 50, cacheRead: 200, cacheWrite: 0, totalTokens: 350 },
        { provider: "deepseek", model: "deepseek-flash" }
      ),
      {
        input: 100,
        output: 50,
        cacheRead: 200,
        cacheWrite: 0,
        totalTokens: 350,
        provider: "deepseek",
        model: "deepseek-flash",
      }
    );
    assert.equal(extractRawUsage({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }), null);

    const usage = buildContextUsage({
      usedTokens: 40_000,
      contextWindow: 100_000,
      inputTokens: 1_000,
      cacheReadTokens: 38_000,
      outputTokens: 1_000,
      totalCostUsd: 0.0123456,
      model: "deepseek/deepseek-flash",
    });
    assert.equal(usage.availableTokens, 60_000);
    assert.equal(usage.percentUsed, 40);
    assert.equal(usage.totalCostUsd, 0.012346);

    const recalc = recalculateForModel(usage, "unsloth/unsloth/custom-64k");
    assert.equal(recalc.contextWindow, 65_536);
    assert.equal(recalc.availableTokens, 25_536);
    assert.equal(recalc.percentUsed, 61);
  });
});

describe("Host models & secrets", () => {
  test("parseModelSpec, formatModelRef, and createHostModels/refreshUnslothProvider", () => {
    assert.deepEqual(parseModelSpec("deepseek/deepseek-flash"), {
      provider: "deepseek",
      modelId: "deepseek-flash",
    });
    assert.deepEqual(parseModelSpec("unsloth/org/model-v1"), {
      provider: "unsloth",
      modelId: "org/model-v1",
    });
    assert.deepEqual(parseModelSpec("deepseek-v4-pro"), {
      provider: "deepseek",
      modelId: "deepseek-v4-pro",
    });
    assert.equal(parseModelSpec(""), null);
    assert.equal(parseModelSpec(null), null);
    assert.equal(parseModelSpec("unqualified-model"), null);
    assert.equal(formatModelRef({ provider: "deepseek", modelId: "deepseek-flash" }), "deepseek/deepseek-flash");
    assert.equal(formatModelRef(null), null);

    const models = createHostModels({
      secretOpts: { skipKeychain: true, keysFilePath: "/nonexistent/keys.json" },
    });
    assert.ok(models.getProvider("deepseek"));
    assert.ok(models.getProvider("unsloth"));

    refreshUnslothProvider(models, [
      {
        id: "org/local-7b",
        spec: "unsloth/org/local-7b",
        displayName: "local-7b",
        loaded: true,
        status: "loaded",
        vision: true,
        reasoning: true,
        contextWindow: 65_536,
      },
    ]);
    const localModel = models.getModel("unsloth", "org/local-7b");
    assert.ok(localModel);
    assert.equal(localModel.contextWindow, 65_536);
    assert.deepEqual(localModel.input, ["text", "image"]);
  });

  test("Gemma 4 Unsloth helpers split leaked <channel|> thought tags and sanitize tool-call history", () => {
    assert.equal(isGemma4ModelId("unsloth/gemma-4-E4B-it-UD-MLX-4bit"), true);
    assert.equal(isGemma4ModelId("google/gemma_4_31b_it"), true);
    assert.equal(isGemma4ModelId("unsloth/Qwen4-35B-A3B-MLX-4bit"), false);

    // Splits bare leaked <channel|> into thinking + remaining text
    assert.deepEqual(
      splitGemmaChannelLeak("Plan:\n1. Write file.\nI will start with step 1.<channel|>"),
      { thinking: "Plan:\n1. Write file.\nI will start with step 1.", text: "" }
    );
    assert.deepEqual(
      splitGemmaChannelLeak("<|channel>thought\nReasoning here<channel|>Final answer."),
      { thinking: "Reasoning here", text: "Final answer." }
    );
    // Does not split inline-code quoted `<channel|>`
    assert.equal(
      splitGemmaChannelLeak("The worker leaked `<channel|>` in its output."),
      null
    );

    // Normalizes Gemma 4 AssistantMessage in place before persistence
    const msg = {
      role: "assistant" as const,
      provider: "unsloth",
      model: "unsloth/gemma-4-E4B-it-UD-MLX-4bit",
      api: "openai-completions" as const,
      content: [
        { type: "text" as const, text: "Step 1 plan.<channel|>" },
        {
          type: "toolCall" as const,
          id: "call_1",
          name: "write",
          arguments: { path: "transcription.md", content: "hello" },
        },
      ],
      usage: {
        input: 10,
        output: 20,
        cacheRead: 0,
        cacheWrite: 0,
        totalTokens: 30,
        cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
      },
      stopReason: "toolUse" as const,
      timestamp: Date.now(),
    };
    assert.equal(normalizeGemma4AssistantMessage(msg), true);
    assert.deepEqual(msg.content, [
      { type: "thinking", thinking: "Step 1 plan.", thinkingSignature: "reasoning_content" },
      {
        type: "toolCall",
        id: "call_1",
        name: "write",
        arguments: { path: "transcription.md", content: "hello" },
      },
    ]);

    // Sanitizes outgoing OpenAI payload so Gemma 4 never receives assistant content + tool_calls
    const payload = {
      model: "unsloth/gemma-4-E4B-it-UD-MLX-4bit",
      messages: [
        { role: "system", content: "You are a coding agent." },
        { role: "user", content: "Write and commit." },
        {
          role: "assistant",
          content: "I will now write the file.<channel|>",
          tool_calls: [
            {
              id: "call_1",
              type: "function",
              function: { name: "write", arguments: '{"path":"a.md","content":"hi"}' },
            },
          ],
        },
        { role: "tool", tool_call_id: "call_1", content: "Successfully wrote to a.md" },
      ],
    };
    const sanitized = sanitizeGemma4ProviderPayload(payload, payload.model);
    assert.notEqual(sanitized, payload);
    assert.equal(sanitized.messages[2].content, null);
    assert.equal(
      (sanitized.messages[2] as Record<string, unknown>).reasoning_content,
      "I will now write the file."
    );
    assert.equal(sanitized.messages[2].tool_calls?.length, 1);

    // Non-Gemma-4 models are returned untouched
    const qwenSanitized = sanitizeGemma4ProviderPayload(
      payload,
      "unsloth/Qwen4-35B-A3B-MLX-4bit"
    );
    assert.equal(qwenSanitized, payload);
  });

  test("getHostSecret resolves process.env first, then keys.json fallback", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "sbx-secrets-test-"));
    const keysFile = join(tmpDir, "keys.json");
    const prevKey = process.env.TEST_SBX_SECRET_KEY;
    const prevDeepseek = process.env.DEEPSEEK_API_KEY;

    try {
      delete process.env.TEST_SBX_SECRET_KEY;
      delete process.env.DEEPSEEK_API_KEY;
      clearSecretCache();

      writeFileSync(
        keysFile,
        JSON.stringify({
          TEST_SBX_SECRET_KEY: "from-file-secret",
          DEEPSEEK_API_KEY: "sk-file-deepseek",
        }),
        { mode: 0o600 }
      );

      // Falls back to keys.json when env var is unset
      const fromFile = await getHostSecret("TEST_SBX_SECRET_KEY", {
        skipKeychain: true,
        keysFilePath: keysFile,
      });
      assert.equal(fromFile, "from-file-secret");

      // Missing key returns null
      const missing = await getHostSecret("NONEXISTENT_SBX_KEY", {
        skipKeychain: true,
        keysFilePath: keysFile,
      });
      assert.equal(missing, null);

      // process.env overrides keys.json
      process.env.TEST_SBX_SECRET_KEY = "from-env-secret";
      const fromEnv = await getHostSecret("TEST_SBX_SECRET_KEY", {
        skipKeychain: true,
        keysFilePath: keysFile,
      });
      assert.equal(fromEnv, "from-env-secret");

      const status = await listConfiguredProviders({
        skipKeychain: true,
        keysFilePath: keysFile,
        unslothAvailable: true,
      });
      assert.deepEqual(status, { deepseek: true, unsloth: true });

      const missingStatus = await listConfiguredProviders({
        skipKeychain: true,
        keysFilePath: join(tmpDir, "missing.json"),
        unslothAvailable: false,
      });
      assert.deepEqual(missingStatus, { deepseek: false, unsloth: false });
    } finally {
      if (prevKey === undefined) delete process.env.TEST_SBX_SECRET_KEY;
      else process.env.TEST_SBX_SECRET_KEY = prevKey;
      if (prevDeepseek === undefined) delete process.env.DEEPSEEK_API_KEY;
      else process.env.DEEPSEEK_API_KEY = prevDeepseek;
      clearSecretCache();
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
