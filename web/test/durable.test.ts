import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { describe, test } from "node:test";
import {
  createAssistantMessageEventStream,
  createModels,
  createProvider,
  type Api,
  type AssistantMessage,
  type Model,
  type MutableModels,
  type SimpleStreamOptions,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { DurableRuntime } from "../src/durable.ts";
import { HostDB } from "../src/host-db.ts";
import { MediaStore } from "../src/media.ts";
import { createServer } from "../src/server.ts";
import type { DurableViewSnapshot } from "../src/types.ts";

const TINY_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";

type MockContentBlock = TextContent | ThinkingContent | ToolCall;

interface MockResponseSpec {
  content: string | MockContentBlock[];
  stopReason?: AssistantMessage["stopReason"];
  errorMessage?: string;
  usage?: Partial<Usage>;
}

type MockStep =
  | MockResponseSpec
  | ((
      context: TranscriptContext,
      options: SimpleStreamOptions | undefined,
      model: Model<Api>
    ) => MockResponseSpec | Promise<MockResponseSpec>);

interface RecordedRequest {
  provider: string;
  modelId: string;
  messages: TranscriptContext["messages"];
}

function createDeferred<T = void>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockModels() {
  const queue: MockStep[] = [];
  const requests: RecordedRequest[] = [];

  const streamImpl = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions
  ) => {
    const outer = createAssistantMessageEventStream();
    const step = queue.shift();
    requests.push({
      provider: model.provider,
      modelId: model.id,
      messages: structuredClone(context.messages),
    });

    queueMicrotask(async () => {
      try {
        if (options?.signal?.aborted) {
          const aborted: AssistantMessage = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "aborted",
            errorMessage: "Request was aborted",
            timestamp: Date.now(),
          };
          outer.push({ type: "error", reason: "aborted", error: aborted });
          outer.end(aborted);
          return;
        }

        if (!step) {
          const errMsg: AssistantMessage = {
            role: "assistant",
            content: [],
            api: model.api,
            provider: model.provider,
            model: model.id,
            usage: {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
              totalTokens: 0,
              cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
            },
            stopReason: "error",
            errorMessage: "No mock response queued",
            timestamp: Date.now(),
          };
          outer.push({ type: "error", reason: "error", error: errMsg });
          outer.end(errMsg);
          return;
        }

        const spec = typeof step === "function" ? await step(context, options, model) : step;
        const blocks: MockContentBlock[] =
          typeof spec.content === "string"
            ? [{ type: "text", text: spec.content }]
            : spec.content;
        const inputTokens = spec.usage?.input ?? 120;
        const outputTokens = spec.usage?.output ?? 40;
        const cacheRead = spec.usage?.cacheRead ?? 0;
        const cacheWrite = spec.usage?.cacheWrite ?? 0;
        const totalTokens =
          spec.usage?.totalTokens ?? inputTokens + outputTokens + cacheRead + cacheWrite;
        const cost = spec.usage?.cost ?? {
          input: 0.0001,
          output: 0.0002,
          cacheRead: 0,
          cacheWrite: 0,
          total: 0.0003,
        };

        const hasToolCall = blocks.some((b) => b.type === "toolCall");
        const stopReason = spec.stopReason ?? (hasToolCall ? "toolUse" : "stop");

        const finalMessage: AssistantMessage = {
          role: "assistant",
          content: blocks,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: inputTokens,
            output: outputTokens,
            cacheRead,
            cacheWrite,
            totalTokens,
            cost,
          },
          stopReason,
          ...(spec.errorMessage ? { errorMessage: spec.errorMessage } : {}),
          timestamp: Date.now(),
        };

        if (options?.signal?.aborted) {
          const aborted: AssistantMessage = {
            ...finalMessage,
            stopReason: "aborted",
            errorMessage: "Request was aborted",
          };
          outer.push({ type: "error", reason: "aborted", error: aborted });
          outer.end(aborted);
          return;
        }

        const partial: AssistantMessage = {
          ...finalMessage,
          content: [],
          stopReason: "pending",
        };
        outer.push({ type: "start", partial: structuredClone(partial) });

        for (let i = 0; i < blocks.length; i++) {
          const block = blocks[i];
          if (block.type === "thinking") {
            partial.content.push({ type: "thinking", thinking: "" });
            outer.push({ type: "thinking_start", contentIndex: i, partial: structuredClone(partial) });
            (partial.content[i] as ThinkingContent).thinking = block.thinking;
            outer.push({
              type: "thinking_delta",
              contentIndex: i,
              delta: block.thinking,
              partial: structuredClone(partial),
            });
            outer.push({
              type: "thinking_end",
              contentIndex: i,
              content: block.thinking,
              partial: structuredClone(partial),
            });
          } else if (block.type === "text") {
            partial.content.push({ type: "text", text: "" });
            outer.push({ type: "text_start", contentIndex: i, partial: structuredClone(partial) });
            (partial.content[i] as TextContent).text = block.text;
            outer.push({
              type: "text_delta",
              contentIndex: i,
              delta: block.text,
              partial: structuredClone(partial),
            });
            outer.push({
              type: "text_end",
              contentIndex: i,
              content: block.text,
              partial: structuredClone(partial),
            });
          } else if (block.type === "toolCall") {
            partial.content.push({ type: "toolCall", id: block.id, name: block.name, arguments: {} });
            outer.push({ type: "toolcall_start", contentIndex: i, partial: structuredClone(partial) });
            (partial.content[i] as ToolCall).arguments = block.arguments;
            outer.push({
              type: "toolcall_end",
              contentIndex: i,
              toolCall: block,
              partial: structuredClone(partial),
            });
          }
        }

        if (stopReason === "error" || stopReason === "aborted") {
          outer.push({ type: "error", reason: stopReason, error: finalMessage });
          outer.end(finalMessage);
        } else {
          outer.push({
            type: "done",
            reason: stopReason as "stop" | "length" | "toolUse",
            message: finalMessage,
          });
          outer.end(finalMessage);
        }
      } catch (err) {
        const reason = options?.signal?.aborted ? "aborted" : "error";
        const errMsg: AssistantMessage = {
          role: "assistant",
          content: [],
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: 0,
            output: 0,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 0,
            cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
          },
          stopReason: reason,
          errorMessage: err instanceof Error ? err.message : String(err),
          timestamp: Date.now(),
        };
        outer.push({ type: "error", reason, error: errMsg });
        outer.end(errMsg);
      }
    });

    return outer;
  };

  const api = {
    stream: streamImpl,
    streamSimple: streamImpl,
  };

  const mockAuth = {
    apiKey: {
      name: "Mock API Key",
      async check() {
        return { type: "api_key" as const, source: "mock" };
      },
      async resolve() {
        return { auth: { apiKey: "mock-key" }, source: "mock" };
      },
    },
  };

  const models: MutableModels = createModels();
  models.setProvider(
    createProvider({
      id: "deepseek",
      name: "Mock DeepSeek",
      baseUrl: "http://mock.deepseek.local",
      auth: mockAuth,
      models: [
        {
          id: "deepseek-flash",
          name: "DeepSeek Flash",
          api: "openai-completions",
          provider: "deepseek",
          baseUrl: "http://mock.deepseek.local",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0.14, output: 0.28, cacheRead: 0.014, cacheWrite: 0 },
          contextWindow: 1_000_000,
          maxTokens: 32_768,
        },
        {
          id: "deepseek-v4-pro",
          name: "DeepSeek V4 Pro",
          api: "openai-completions",
          provider: "deepseek",
          baseUrl: "http://mock.deepseek.local",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0.5, output: 1.5, cacheRead: 0.05, cacheWrite: 0 },
          contextWindow: 1_000_000,
          maxTokens: 32_768,
        },
      ],
      api,
    })
  );

  models.setProvider(
    createProvider({
      id: "unsloth",
      name: "Mock Unsloth",
      baseUrl: "http://mock.unsloth.local/v1",
      auth: mockAuth,
      models: [
        {
          id: "test-org/test-model",
          name: "test-model",
          api: "openai-completions",
          provider: "unsloth",
          baseUrl: "http://mock.unsloth.local/v1",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 131_072,
          maxTokens: 32_768,
        },
        {
          id: "unsloth/gemma-4-E4B-it-UD-MLX-4bit",
          name: "gemma-4-E4B-it-UD-MLX-4bit",
          api: "openai-completions",
          provider: "unsloth",
          baseUrl: "http://mock.unsloth.local/v1",
          reasoning: true,
          input: ["text", "image"],
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
          contextWindow: 131_072,
          maxTokens: 32_768,
        },
      ],
      api,
    })
  );

  return {
    models,
    requests,
    push(...steps: MockStep[]) {
      queue.push(...steps);
    },
  };
}

async function waitForSnapshot(
  runtime: DurableRuntime,
  sandboxName: string,
  sessionId: number,
  predicate: (snap: DurableViewSnapshot) => boolean,
  timeoutMs = 5_000
): Promise<DurableViewSnapshot> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await runtime.getViewSnapshot(sandboxName, sessionId);
    if (predicate(snap)) return snap;
    await new Promise((r) => setTimeout(r, 20));
  }
  const last = await runtime.getViewSnapshot(sandboxName, sessionId);
  throw new Error(
    `Timed out waiting for snapshot condition. Last snapshot: busy=${last.busy}, messages=${last.messages.length}, queue=${last.queue.length}, compacting=${last.compacting}`
  );
}

describe("DurableRuntime end-to-end tests", () => {
  test("1. End-to-end turn lifecycle with write & read tools against NodeExecutionEnv", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "sbx-durable-tools-"));
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);
    const mock = createMockModels();

    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      envFactory: (_sbx, cwd) => new NodeExecutionEnv({ cwd }),
    });

    try {
      const sessionId = await runtime.ensureDefaultSession("tool-box", {
        model: "deepseek/deepseek-flash",
        cwd: workDir,
      });

      mock.push(
        {
          content: [
            { type: "thinking", thinking: "Writing greeting file first." },
            {
              type: "toolCall",
              id: "call_write_1",
              name: "write",
              arguments: { path: "hello.txt", content: "Hello durable world!\n" },
            },
          ],
          stopReason: "toolUse",
          usage: {
            input: 500,
            output: 60,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: 560,
            cost: { input: 0.001, output: 0.0005, cacheRead: 0, cacheWrite: 0, total: 0.0015 },
          },
        },
        {
          content: [
            {
              type: "toolCall",
              id: "call_read_1",
              name: "read",
              arguments: { path: "hello.txt" },
            },
          ],
          stopReason: "toolUse",
          usage: {
            input: 700,
            output: 40,
            cacheRead: 200,
            cacheWrite: 0,
            totalTokens: 940,
            cost: { input: 0.0012, output: 0.0004, cacheRead: 0.0001, cacheWrite: 0, total: 0.0017 },
          },
        },
        {
          content: [
            { type: "thinking", thinking: "Verified the file contents." },
            { type: "text", text: "Created and verified hello.txt: Hello durable world!" },
          ],
          stopReason: "stop",
          usage: {
            input: 800,
            output: 80,
            cacheRead: 400,
            cacheWrite: 0,
            totalTokens: 1280,
            cost: { input: 0.0015, output: 0.0008, cacheRead: 0.0002, cacheWrite: 0, total: 0.0025 },
          },
        }
      );

      await runtime.submitMessage("tool-box", sessionId, {
        prompt: "Write hello.txt and read it back",
      });

      const snap = await waitForSnapshot(
        runtime,
        "tool-box",
        sessionId,
        (s) => !s.busy && s.messages.length >= 4
      );

      // File actually written on disk by NodeExecutionEnv
      assert.equal(readFileSync(join(workDir, "hello.txt"), "utf8"), "Hello durable world!\n");

      assert.equal(snap.messages[0].role, "user");
      assert.equal(snap.messages[0].content, "Write hello.txt and read it back");

      const writeTurn = snap.messages[1];
      assert.equal(writeTurn.role, "assistant");
      assert.equal(writeTurn.thinking, "Writing greeting file first.");
      assert.equal(writeTurn.tool_calls.length, 1);
      assert.equal(writeTurn.tool_calls[0].name, "write");
      assert.equal(writeTurn.tool_calls[0].status, "done");

      const readTurn = snap.messages[2];
      assert.equal(readTurn.role, "assistant");
      assert.equal(readTurn.tool_calls[0].name, "read");
      assert.equal(readTurn.tool_calls[0].status, "done");
      assert.match(readTurn.tool_calls[0].output, /Hello durable world!/);

      const finalTurn = snap.messages[3];
      assert.equal(finalTurn.role, "assistant");
      assert.equal(finalTurn.status, "done");
      assert.equal(finalTurn.content, "Created and verified hello.txt: Hello durable world!");

      assert.equal(snap.contextUsage.usedTokens, 1280);
      assert.equal(snap.contextUsage.contextWindow, 1_000_000);
      assert.equal(snap.contextUsage.availableTokens, 998_720);
      assert.ok(snap.totalCostUsd > 0, `expected totalCostUsd > 0, got ${snap.totalCostUsd}`);
      assert.ok(Math.abs(snap.totalCostUsd - 0.0057) < 0.0001);
    } finally {
      await runtime.close();
      hostDb.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("2. SQLite persistence & restart recovery across DurableRuntime + HostDB reopen", async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "sbx-durable-persist-"));
    const hostDbPath = join(tmpDir, "host.sqlite");
    const durableDbPath = join(tmpDir, "durable.sqlite");

    let sessionId = 0;

    // Phase 1: open runtime on real SQLite files, complete turn 1, then close cleanly
    {
      const hostDb = new HostDB(hostDbPath, { legacyStateDbPath: null });
      const media = new MediaStore(join(tmpDir, "media"));
      const mock = createMockModels();
      const runtime = await DurableRuntime.open({
        hostDb,
        media,
        durableDbPath,
        models: mock.models,
        images: null,
        envFactory: () => new NodeExecutionEnv({ cwd: tmpDir }),
      });

      try {
        const created = await runtime.createSession("persist-box", {
          title: "Persistent Thread",
          model: "deepseek/deepseek-v4-pro",
          cwd: tmpDir,
        });
        sessionId = created.id;

        mock.push({ content: "Remembered the secret word: ALBATROSS." });
        await runtime.submitMessage("persist-box", sessionId, {
          prompt: "Remember the secret word ALBATROSS.",
        });

        const snap = await waitForSnapshot(
          runtime,
          "persist-box",
          sessionId,
          (s) => !s.busy && s.messages.length >= 2
        );
        assert.equal(snap.messages[1].content, "Remembered the secret word: ALBATROSS.");
      } finally {
        await runtime.close();
        hostDb.close();
      }
    }

    // Phase 2: reopen brand-new HostDB & DurableRuntime over the exact same SQLite files
    {
      const hostDb2 = new HostDB(hostDbPath, { legacyStateDbPath: null });
      const media2 = new MediaStore(join(tmpDir, "media"));
      const mock2 = createMockModels();
      const runtime2 = await DurableRuntime.open({
        hostDb: hostDb2,
        media: media2,
        durableDbPath,
        models: mock2.models,
        images: null,
        envFactory: () => new NodeExecutionEnv({ cwd: tmpDir }),
      });

      try {
        const sessions = await runtime2.listSessions("persist-box");
        assert.equal(sessions.length, 1);
        assert.equal(sessions[0].id, sessionId);
        assert.equal(sessions[0].title, "Persistent Thread");
        assert.equal(sessions[0].model, "deepseek/deepseek-v4-pro");
        assert.equal(sessions[0].isActive, true);

        const beforeFollowUp = await runtime2.getViewSnapshot("persist-box", sessionId);
        assert.equal(beforeFollowUp.model, "deepseek/deepseek-v4-pro");
        assert.equal(beforeFollowUp.messages.length, 2);
        assert.equal(beforeFollowUp.messages[0].content, "Remember the secret word ALBATROSS.");
        assert.equal(beforeFollowUp.messages[1].content, "Remembered the secret word: ALBATROSS.");

        // Submit follow-up turn and confirm prior transcript is sent to the model
        mock2.push((ctx) => {
          const allText = JSON.stringify(ctx.messages);
          assert.match(allText, /ALBATROSS/);
          return { content: "The secret word is still ALBATROSS." };
        });

        await runtime2.submitMessage("persist-box", sessionId, {
          prompt: "What was the secret word?",
        });

        const afterFollowUp = await waitForSnapshot(
          runtime2,
          "persist-box",
          sessionId,
          (s) => !s.busy && s.messages.length >= 4
        );
        assert.equal(afterFollowUp.messages[3].content, "The secret word is still ALBATROSS.");
        assert.equal(mock2.requests[0].modelId, "deepseek-v4-pro");
      } finally {
        await runtime2.close();
        hostDb2.close();
      }
    }

    rmSync(tmpDir, { recursive: true, force: true });
  });

  test("3. Busy queue, steering, withdrawal, and idempotent requestId", async () => {
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);
    const mock = createMockModels();
    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
    });

    try {
      const sessionId = await runtime.ensureDefaultSession("queue-box", {
        model: "deepseek/deepseek-flash",
      });

      const turn1Started = createDeferred<void>();
      const releaseTurn1 = createDeferred<MockResponseSpec>();

      mock.push(
        async (_ctx, opts) => {
          turn1Started.resolve();
          return new Promise<MockResponseSpec>((resolve, reject) => {
            opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
              once: true,
            });
            void releaseTurn1.promise.then(resolve, reject);
          });
        },
        { content: "Handled the steer cleanly!" }
      );

      await runtime.submitMessage("queue-box", sessionId, {
        prompt: "Long running turn 1",
        requestId: "req-turn-1",
      });

      await turn1Started.promise;
      await waitForSnapshot(runtime, "queue-box", sessionId, (s) => s.busy);

      // Queue a followUp and a steer while busy
      const followUpRes = await runtime.submitMessage("queue-box", sessionId, {
        prompt: "Queued follow-up message",
        whenBusy: "followUp",
        requestId: "req-followup-1",
      });
      assert.equal(followUpRes.queued, true);

      const steerRes = await runtime.submitMessage("queue-box", sessionId, {
        prompt: "Urgent steer message",
        whenBusy: "steer",
        requestId: "req-steer-1",
      });
      assert.equal(steerRes.queued, true);

      // Idempotent re-submission with the same requestId returns identical submissionId without duplicating
      const dupRes = await runtime.submitMessage("queue-box", sessionId, {
        prompt: "Queued follow-up message",
        whenBusy: "followUp",
        requestId: "req-followup-1",
      });
      assert.equal(dupRes.submissionId, followUpRes.submissionId);

      const queuedSnap = await waitForSnapshot(
        runtime,
        "queue-box",
        sessionId,
        (s) => s.queue.length === 2
      );
      assert.equal(queuedSnap.queue.length, 2);
      assert.equal(
        queuedSnap.queue.some((q) => q.id === followUpRes.submissionId && q.mode === "followUp"),
        true
      );
      assert.equal(
        queuedSnap.queue.some((q) => q.id === steerRes.submissionId && q.mode === "steer"),
        true
      );

      // Withdraw the follow-up item
      const withdraw = await runtime.withdrawSubmission(
        "queue-box",
        sessionId,
        followUpRes.submissionId
      );
      assert.equal(withdraw.ok, true);
      assert.equal(withdraw.status, "aborted");

      const afterWithdraw = await waitForSnapshot(
        runtime,
        "queue-box",
        sessionId,
        (s) => s.queue.length === 1
      );
      assert.equal(afterWithdraw.queue[0].id, steerRes.submissionId);

      // Release turn 1 and confirm the remaining queued steer runs and settles
      releaseTurn1.resolve({ content: "Turn 1 complete." });

      const finalSnap = await waitForSnapshot(
        runtime,
        "queue-box",
        sessionId,
        (s) => !s.busy && s.queue.length === 0 && s.messages.length >= 4
      );
      assert.equal(finalSnap.queue.length, 0);
      assert.equal(
        finalSnap.messages.some((m) => m.content.includes("Queued follow-up message")),
        false
      );
      assert.equal(
        finalSnap.messages.some((m) => m.role === "user" && m.content === "Urgent steer message"),
        true
      );
      assert.equal(
        finalSnap.messages.some(
          (m) => m.role === "assistant" && m.content === "Handled the steer cleanly!"
        ),
        true
      );
    } finally {
      await runtime.close();
      hostDb.close();
    }
  });

  test("4. Multi-session per sandbox isolation and archive/delete active switch", async () => {
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);
    const mock = createMockModels();
    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
    });

    try {
      const s1 = await runtime.createSession("multi-box", {
        title: "Alpha",
        model: "deepseek/deepseek-flash",
      });
      const s2 = await runtime.createSession("multi-box", {
        title: "Beta",
        model: "deepseek/deepseek-v4-pro",
      });

      assert.notEqual(s1.id, s2.id);

      mock.push({ content: "Reply from Alpha" }, { content: "Reply from Beta" });

      await runtime.submitMessage("multi-box", s1.id, { prompt: "Hello Alpha" });
      await waitForSnapshot(runtime, "multi-box", s1.id, (s) => !s.busy && s.messages.length >= 2);

      await runtime.submitMessage("multi-box", s2.id, { prompt: "Hello Beta" });
      await waitForSnapshot(runtime, "multi-box", s2.id, (s) => !s.busy && s.messages.length >= 2);

      const snap1 = await runtime.getViewSnapshot("multi-box", s1.id);
      const snap2 = await runtime.getViewSnapshot("multi-box", s2.id);

      assert.equal(snap1.model, "deepseek/deepseek-flash");
      assert.equal(snap2.model, "deepseek/deepseek-v4-pro");
      assert.deepEqual(
        snap1.messages.map((m) => m.content),
        ["Hello Alpha", "Reply from Alpha"]
      );
      assert.deepEqual(
        snap2.messages.map((m) => m.content),
        ["Hello Beta", "Reply from Beta"]
      );

      // Beta is currently active; deleting it should switch activeSessionId cleanly to Alpha
      const del = await runtime.deleteSession("multi-box", s2.id);
      assert.equal(del.ok, true);
      assert.equal(del.activeSessionId, s1.id);

      const remaining = await runtime.listSessions("multi-box");
      assert.equal(remaining.length, 1);
      assert.equal(remaining[0].id, s1.id);
      assert.equal(remaining[0].isActive, true);
    } finally {
      await runtime.close();
      hostDb.close();
    }
  });

  test("5. Manual compact & reset project CompactionEntry and ResetEntry ChatItems", async () => {
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);
    const mock = createMockModels();
    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      settings: {
        compaction: {
          enabled: true,
          keepRecentTokens: 1,
          reserveTokens: 100,
          backgroundTokens: 100,
        },
      },
    });

    try {
      const sessionId = await runtime.ensureDefaultSession("compact-box", {
        model: "deepseek/deepseek-flash",
      });

      mock.push({ content: "First reply with lots of context." });
      await runtime.submitMessage("compact-box", sessionId, { prompt: "First turn" });
      await waitForSnapshot(
        runtime,
        "compact-box",
        sessionId,
        (s) => !s.busy && s.messages.length >= 2
      );

      mock.push({ content: "Second reply so earlier turn can be compacted." });
      await runtime.submitMessage("compact-box", sessionId, { prompt: "Second turn" });
      await waitForSnapshot(
        runtime,
        "compact-box",
        sessionId,
        (s) => !s.busy && s.messages.length >= 4
      );

      // Queue summary response for manual compaction
      mock.push({ content: "Compacted summary of earlier turns." });
      await runtime.compactSession("compact-box", sessionId, "Keep only key facts");

      const afterCompact = await waitForSnapshot(
        runtime,
        "compact-box",
        sessionId,
        (s) => !s.compacting && s.messages.some((m) => m.role === "compaction")
      );
      const compactItem = afterCompact.messages.find((m) => m.role === "compaction");
      assert.ok(compactItem, "expected a compaction ChatItem");
      assert.match(compactItem.content, /Compacted summary of earlier turns/);

      // Trigger manual reset with handoff note
      await runtime.resetSession("compact-box", sessionId, "Handoff summary");
      const afterReset = await runtime.getViewSnapshot("compact-box", sessionId);
      const resetItem = afterReset.messages.find((m) => m.role === "reset");
      assert.ok(resetItem, "expected a reset ChatItem");
      assert.match(resetItem.content, /Handoff summary/);
    } finally {
      await runtime.close();
      hostDb.close();
    }
  });

  test("6. Unsloth autoload beforeRequest hook calls ensureUnslothLoadedFn before model request", async () => {
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);
    const mock = createMockModels();
    const events: string[] = [];

    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      ensureUnslothLoadedFn: async (modelId, opts) => {
        events.push(`autoload:${modelId}`);
        opts?.onStatus?.(`Loading ${modelId}…`);
        // Return empty models list so mock unsloth provider remains registered in test models
        return { alreadyLoaded: false, models: [] };
      },
    });

    try {
      const sessionId = await runtime.ensureDefaultSession("unsloth-box", {
        model: "unsloth/test-org/test-model",
      });

      mock.push((_ctx, _opts, model) => {
        events.push(`model:${model.provider}/${model.id}`);
        return { content: "Hello from local Unsloth!" };
      });

      await runtime.submitMessage("unsloth-box", sessionId, { prompt: "Hi local model" });
      const snap = await waitForSnapshot(
        runtime,
        "unsloth-box",
        sessionId,
        (s) => !s.busy && s.messages.length >= 2
      );

      assert.equal(snap.messages[1].content, "Hello from local Unsloth!");
      assert.deepEqual(events, [
        "autoload:test-org/test-model",
        "model:unsloth/test-org/test-model",
      ]);
    } finally {
      await runtime.close();
      hostDb.close();
    }
  });

  test("6b. Gemma 4 afterResponse hook splits leaked <channel|> into thinking across tool rounds", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "sbx-durable-gemma4-"));
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);
    const mock = createMockModels();

    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      envFactory: (_sandboxName, cwd) => new NodeExecutionEnv({ cwd }),
      ensureUnslothLoadedFn: async () => ({ alreadyLoaded: true, models: [] }),
    });

    try {
      const sessionId = await runtime.ensureDefaultSession("gemma4-box", {
        model: "unsloth/unsloth/gemma-4-E4B-it-UD-MLX-4bit",
        cwd: workDir,
      });

      mock.push(
        () => ({
          content: [
            { type: "text", text: "Plan:\n1. Write file.\nI will start with step 1.<channel|>" },
            {
              type: "toolCall",
              id: "call_g4_1",
              name: "write",
              arguments: { path: "transcription.md", content: "# Hello\n" },
            },
          ],
        }),
        async (ctx, opts, model) => {
          // Verify Turn 1 assistant entry was normalized to thinking + toolCall (no text block)
          const prevAssistant = ctx.messages.find((m) => m.role === "assistant");
          assert.ok(prevAssistant && prevAssistant.role === "assistant");
          assert.equal(
            prevAssistant.content.some((b) => b.type === "text"),
            false
          );
          const thinkingBlock = prevAssistant.content.find((b) => b.type === "thinking");
          assert.ok(thinkingBlock && thinkingBlock.type === "thinking");
          assert.equal(thinkingBlock.thinking, "Plan:\n1. Write file.\nI will start with step 1.");
          assert.equal(thinkingBlock.thinkingSignature, "reasoning_content");

          // Also verify beforeProviderRequest sanitizes legacy assistant content + tool_calls
          if (opts?.onPayload) {
            const rawPayload = {
              model: model.id,
              messages: [
                {
                  role: "assistant",
                  content: "I will now write the file.",
                  tool_calls: [
                    {
                      id: "call_g4_1",
                      type: "function",
                      function: { name: "write", arguments: '{"path":"transcription.md"}' },
                    },
                  ],
                },
                { role: "tool", tool_call_id: "call_g4_1", content: "Successfully wrote" },
              ],
            };
            const sanitized = (await opts.onPayload(rawPayload, model)) as typeof rawPayload;
            assert.equal(sanitized.messages[0].content, null);
            assert.equal(
              (sanitized.messages[0] as Record<string, unknown>).reasoning_content,
              "I will now write the file."
            );
          }

          return { content: "Committed and pushed transcription.md." };
        }
      );

      await runtime.submitMessage("gemma4-box", sessionId, {
        prompt: "Write transcription.md and push",
      });
      const snap = await waitForSnapshot(
        runtime,
        "gemma4-box",
        sessionId,
        (s) => !s.busy && s.messages.length >= 3
      );

      // Turn 1 thinking was moved out of visible content into thinking
      assert.equal(snap.messages[1].content, "");
      assert.equal(snap.messages[1].thinking, "Plan:\n1. Write file.\nI will start with step 1.");
      assert.equal(snap.messages[1].tool_calls[0].name, "write");
      assert.equal(snap.messages[2].content, "Committed and pushed transcription.md.");
    } finally {
      await runtime.close();
      hostDb.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("7. Web-access MCP extension executes web_search through injected MCP caller", async () => {
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);
    const mock = createMockModels();
    const mcpCalls: Array<{ sandbox: string; name: string; args: Record<string, unknown> }> = [];

    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      webAccessClientFactory: async (sandboxName) => ({
        async callTool(name, args) {
          mcpCalls.push({ sandbox: sandboxName, name, args });
          return {
            content: [
              {
                type: "text",
                text: "Result 1: pi-durable documentation (https://example.com/pi-durable)",
              },
            ],
            isError: false,
          };
        },
      }),
    });

    try {
      const sessionId = await runtime.ensureDefaultSession("research-box", {
        model: "deepseek/deepseek-flash",
      });

      mock.push(
        {
          content: [
            {
              type: "toolCall",
              id: "call_web_1",
              name: "web_search",
              arguments: { query: "pi-durable architecture", numResults: 3 },
            },
          ],
          stopReason: "toolUse",
        },
        {
          content: "I found the pi-durable documentation at https://example.com/pi-durable.",
          stopReason: "stop",
        }
      );

      await runtime.submitMessage("research-box", sessionId, {
        prompt: "Search for pi-durable architecture",
      });

      const snap = await waitForSnapshot(
        runtime,
        "research-box",
        sessionId,
        (s) => !s.busy && s.messages.length >= 3
      );

      assert.equal(mcpCalls.length, 1);
      assert.deepEqual(mcpCalls[0], {
        sandbox: "research-box",
        name: "web_search",
        args: { query: "pi-durable architecture", numResults: 3 },
      });

      const toolTurn = snap.messages[1];
      assert.equal(toolTurn.tool_calls[0].name, "web_search");
      assert.equal(toolTurn.tool_calls[0].status, "done");
      assert.match(toolTurn.tool_calls[0].output, /https:\/\/example\.com\/pi-durable/);
      assert.equal(
        snap.messages[2].content,
        "I found the pi-durable documentation at https://example.com/pi-durable."
      );
    } finally {
      await runtime.close();
      hostDb.close();
    }
  });
});

describe("HostDB legacy state.db migration", () => {
  test("8. Imports sandbox metadata once from legacy state.db without modifying state.db", () => {
    const tmpDir = mkdtempSync(join(tmpdir(), "sbx-hostdb-mig-"));
    const legacyPath = join(tmpDir, "state.db");
    const hostPath = join(tmpDir, "host.sqlite");

    try {
      const legacy = new DatabaseSync(legacyPath);
      legacy.exec(`
        CREATE TABLE sandboxes (
          name TEXT PRIMARY KEY,
          profile TEXT,
          repo_path TEXT,
          repo_name TEXT,
          clone_mode INTEGER NOT NULL DEFAULT 1,
          agent TEXT NOT NULL DEFAULT 'pi',
          model TEXT,
          working_dir TEXT,
          pi_session_id TEXT,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL
        );
        INSERT INTO sandboxes (
          name, profile, repo_path, repo_name, clone_mode, agent, model, working_dir,
          pi_session_id, created_at, updated_at
        ) VALUES (
          'legacy-box', 'research', '/Users/jorge/code/demo', 'demo', 0, 'pi',
          'deepseek/deepseek-v4-pro', '/home/agent/workspace', 'old-pi-sess-123', 1000, 2000
        );
      `);
      legacy.close();

      const legacyBytesBefore = readFileSync(legacyPath);

      const hostDb = new HostDB(hostPath, { legacyStateDbPath: legacyPath });
      try {
        const imported = hostDb.getSandbox("legacy-box");
        assert.ok(imported);
        assert.equal(imported.name, "legacy-box");
        assert.equal(imported.profile, "research");
        assert.equal(imported.repo_path, "/Users/jorge/code/demo");
        assert.equal(imported.repo_name, "demo");
        assert.equal(imported.clone_mode, 0);
        assert.equal(imported.agent, "pi");
        assert.equal(imported.model, "deepseek/deepseek-v4-pro");
        assert.equal(imported.working_dir, "/home/agent/workspace");
        assert.equal(imported.active_conversation_id, null);

        // Calling importLegacySandboxesIfEmpty again is a no-op since host.sqlite is non-empty
        assert.equal(hostDb.importLegacySandboxesIfEmpty(legacyPath), 0);
      } finally {
        hostDb.close();
      }

      // Verify state.db is completely unmodified
      const legacyBytesAfter = readFileSync(legacyPath);
      assert.deepEqual(legacyBytesAfter, legacyBytesBefore);
      const checkLegacy = new DatabaseSync(legacyPath, { readOnly: true });
      try {
        const row = checkLegacy
          .prepare("SELECT pi_session_id FROM sandboxes WHERE name = 'legacy-box'")
          .get() as { pi_session_id: string };
        assert.equal(row.pi_session_id, "old-pi-sess-123");
      } finally {
        checkLegacy.close();
      }
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("HTTP & SSE server.ts integration", () => {
  test("9. Covers health, static, sandboxes, sessions, messages+pagination, queue, cancel, continue, compact, reset, media, and SSE stream", async () => {
    const mock = createMockModels();
    const liveSandboxes: Array<{ name: string; status: string; effective_working_dir: string }> = [
      { name: "api-box", status: "running", effective_working_dir: "/home/agent/workspace" },
    ];
    const createdCalls: Array<{ name: string; profile?: string | null; cloneMode: boolean; readOnly?: boolean }> = [];

    const server = await createServer({
      hostDbPath: ":memory:",
      durableStorage: new MemoryStorage(),
      models: mock.models,
      images: null,
      settings: {
        compaction: {
          enabled: true,
          keepRecentTokens: 1,
          reserveTokens: 100,
          backgroundTokens: 100,
        },
      },
      listLiveSandboxesFn: async () => liveSandboxes,
      listConfiguredProvidersFn: async () => ({ deepseek: true, unsloth: false }),
      createSandboxFn: async (opts) => {
        opts.onOutput?.({ stream: "stdout", line: "[1/6] Configuring SSH proxy..." });
        opts.onOutput?.({ stream: "stdout", line: "[2/6] Creating and starting microVM..." });
        opts.onOutput?.({ stream: "stderr", line: "Pulling image layer..." });
        if (opts.name === "fail-box") {
          throw new Error("Docker daemon unreachable");
        }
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
      destroySandboxFn: async () => ({ stdout: "", stderr: "" }),
    });

    const { hostDb, media, runtime, handleRequest } = server;

    try {
      // GET /api/health
      const healthRes = await handleRequest(new Request("http://localhost/api/health"));
      assert.equal(healthRes.status, 200);
      const health = (await healthRes.json()) as {
        ok: boolean;
        runtime: string;
        providers: { deepseek: boolean; unsloth: boolean };
      };
      assert.equal(health.ok, true);
      assert.equal(health.runtime, "pi-durable");
      assert.deepEqual(health.providers, { deepseek: true, unsloth: false });

      // Static assets & validation
      const indexRes = await handleRequest(new Request("http://localhost/"));
      assert.equal(indexRes.status, 200);
      assert.match(indexRes.headers.get("content-type") || "", /text\/html/);

      const manifestRes = await handleRequest(
        new Request("http://localhost/manifest.webmanifest")
      );
      assert.equal(manifestRes.status, 200);

      const badAgent = await handleRequest(
        new Request("http://localhost/api/sandboxes", {
          method: "POST",
          body: JSON.stringify({ name: "bad-agent-box", agent: "omp" }),
        })
      );
      assert.equal(badAgent.status, 400);

      const badPrompt = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/messages", {
          method: "POST",
          body: JSON.stringify({ prompt: "   " }),
        })
      );
      assert.equal(badPrompt.status, 400);

      const badImage = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/image?path=/etc/passwd")
      );
      assert.equal(badImage.status, 400);

      const missingMedia = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/media/nope.png")
      );
      assert.equal(missingMedia.status, 404);

      // Media serving security headers
      const savedImg = media.saveBase64({
        sandboxName: "api-box",
        data: TINY_PNG_B64,
        mimeType: "image/png",
      });
      const mediaRes = await handleRequest(new Request(`http://localhost${savedImg.url}`));
      assert.equal(mediaRes.status, 200);
      assert.equal(mediaRes.headers.get("content-type"), "image/png");
      assert.equal(mediaRes.headers.get("x-content-type-options"), "nosniff");
      assert.match(mediaRes.headers.get("content-security-policy") || "", /sandbox/);

      // GET /api/profiles & POST /api/sandboxes (profile defaults + SSE creation progress)
      const profRes = await handleRequest(new Request("http://localhost/api/profiles"));
      assert.equal(profRes.status, 200);
      const profJson = (await profRes.json()) as { profiles: Array<{ id: string }> };
      assert.deepEqual(
        profJson.profiles.map((p) => p.id),
        ["coding", "research", "family"]
      );

      const createRes = await handleRequest(
        new Request("http://localhost/api/sandboxes", {
          method: "POST",
          body: JSON.stringify({ profile: "research", workspaceMode: "readonly" }),
        })
      );
      assert.equal(createRes.status, 201);
      const createdJson = (await createRes.json()) as {
        sandbox: { name: string; profile: string; model: string };
      };
      assert.match(createdJson.sandbox.name, /^research-[0-9a-f]{4}$/);
      assert.equal(createdJson.sandbox.profile, "research");
      assert.equal(createdJson.sandbox.model, "deepseek/deepseek-v4-pro");
      assert.equal(createdCalls[0].readOnly, true);
      assert.equal(createdCalls[0].cloneMode, false);

      const sseCreateRes = await handleRequest(
        new Request("http://localhost/api/sandboxes?stream=1", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
          body: JSON.stringify({ name: "stream-box", agent: "pi" }),
        })
      );
      assert.equal(sseCreateRes.status, 200);
      const sseCreateText = await sseCreateRes.text();
      assert.match(sseCreateText, /event: started/);
      assert.match(sseCreateText, /"stepIndex":1/);
      assert.match(sseCreateText, /"stepIndex":2/);
      assert.match(sseCreateText, /Pulling image layer\.\.\./);
      assert.match(sseCreateText, /event: done/);
      assert.equal(
        hostDb.listLogs("stream-box", 20).some((l) => l.line.includes("Pulling image layer...")),
        true
      );

      const sseFailRes = await handleRequest(
        new Request("http://localhost/api/sandboxes?stream=1", {
          method: "POST",
          headers: { "Content-Type": "application/json", Accept: "text/event-stream" },
          body: JSON.stringify({ name: "fail-box", agent: "pi" }),
        })
      );
      assert.equal(sseFailRes.status, 200);
      const sseFailText = await sseFailRes.text();
      assert.match(sseFailText, /event: error/);
      assert.match(sseFailText, /Docker daemon unreachable/);

      // Sessions CRUD: GET / POST / PATCH / DELETE
      const listSess1 = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/sessions")
      );
      assert.equal(listSess1.status, 200);
      const sessData1 = (await listSess1.json()) as {
        activeSessionId: number;
        sessions: Array<{ id: number; title: string }>;
      };
      const mainSessionId = sessData1.activeSessionId;
      assert.equal(sessData1.sessions.length, 1);

      const postSess = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/sessions", {
          method: "POST",
          body: JSON.stringify({ title: "Second Thread", model: "deepseek/deepseek-v4-pro" }),
        })
      );
      assert.equal(postSess.status, 201);
      const postSessData = (await postSess.json()) as {
        session: { id: number; title: string; model: string };
        activeSessionId: number;
      };
      const secondSessionId = postSessData.session.id;
      assert.equal(postSessData.activeSessionId, secondSessionId);
      assert.equal(postSessData.session.model, "deepseek/deepseek-v4-pro");

      const patchSess = await handleRequest(
        new Request(`http://localhost/api/sandboxes/api-box/sessions/${secondSessionId}`, {
          method: "PATCH",
          body: JSON.stringify({ title: "Renamed Thread", thinkingLevel: "medium" }),
        })
      );
      assert.equal(patchSess.status, 200);
      const patchSessData = (await patchSess.json()) as {
        session: { title: string; thinkingLevel: string | null };
      };
      assert.equal(patchSessData.session.title, "Renamed Thread");
      assert.equal(patchSessData.session.thinkingLevel, "medium");

      const delSess = await handleRequest(
        new Request(`http://localhost/api/sandboxes/api-box/sessions/${secondSessionId}`, {
          method: "DELETE",
        })
      );
      assert.equal(delSess.status, 200);
      const delSessData = (await delSess.json()) as { ok: boolean; activeSessionId: number };
      assert.equal(delSessData.ok, true);
      assert.equal(delSessData.activeSessionId, mainSessionId);

      // POST + GET messages and ?before= pagination
      mock.push(
        { content: "Answer 1" },
        { content: "Answer 2" },
        { content: "Answer 3" }
      );

      for (const i of [1, 2, 3]) {
        const postMsg = await handleRequest(
          new Request("http://localhost/api/sandboxes/api-box/messages", {
            method: "POST",
            body: JSON.stringify({ prompt: `Question ${i}` }),
          })
        );
        assert.equal(postMsg.status, 202);
        await waitForSnapshot(
          runtime,
          "api-box",
          mainSessionId,
          (s) => !s.busy && s.messages.length >= i * 2
        );
      }

      const getMsgs = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/messages")
      );
      assert.equal(getMsgs.status, 200);
      const msgsBody = (await getMsgs.json()) as {
        sessionId: number;
        messages: Array<{ entryId?: number; content: string }>;
      };
      assert.equal(msgsBody.sessionId, mainSessionId);
      assert.equal(msgsBody.messages.length, 6);

      // Paginate strictly before the last assistant entry
      const lastEntryId = msgsBody.messages[msgsBody.messages.length - 1].entryId!;
      const pageRes = await handleRequest(
        new Request(
          `http://localhost/api/sandboxes/api-box/messages?before=${lastEntryId}&limit=2`
        )
      );
      assert.equal(pageRes.status, 200);
      const pageBody = (await pageRes.json()) as {
        messages: Array<{ entryId?: number; content: string }>;
        hasEarlier: boolean;
        beforeEntryId: number | null;
      };
      assert.ok(pageBody.messages.length >= 1);
      assert.ok(pageBody.messages.every((m) => (m.entryId ?? 0) < lastEntryId));
      assert.equal(pageBody.hasEarlier, true);
      assert.ok(typeof pageBody.beforeEntryId === "number");

      // DELETE /api/sandboxes/:name/queue/:submissionId & POST /api/sandboxes/:name/cancel
      const blockedStarted = createDeferred<void>();
      const releaseBlocked = createDeferred<MockResponseSpec>();
      mock.push(async (_ctx, opts) => {
        blockedStarted.resolve();
        return new Promise<MockResponseSpec>((resolve, reject) => {
          opts?.signal?.addEventListener("abort", () => reject(new Error("aborted")), {
            once: true,
          });
          void releaseBlocked.promise.then(resolve, reject);
        });
      });

      await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/messages", {
          method: "POST",
          body: JSON.stringify({ prompt: "Slow request" }),
        })
      );
      await blockedStarted.promise;
      await waitForSnapshot(runtime, "api-box", mainSessionId, (s) => s.busy);

      const qRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/messages", {
          method: "POST",
          body: JSON.stringify({ prompt: "To withdraw", whenBusy: "followUp" }),
        })
      );
      assert.equal(qRes.status, 202);
      const { submissionId } = (await qRes.json()) as { submissionId: number };

      const delQueueRes = await handleRequest(
        new Request(`http://localhost/api/sandboxes/api-box/queue/${submissionId}`, {
          method: "DELETE",
        })
      );
      assert.equal(delQueueRes.status, 200);
      const delQueueBody = (await delQueueRes.json()) as { ok: boolean; status: string };
      assert.equal(delQueueBody.ok, true);
      assert.equal(delQueueBody.status, "aborted");

      const cancelRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/cancel", { method: "POST" })
      );
      assert.equal(cancelRes.status, 200);
      const cancelBody = (await cancelRes.json()) as { ok: boolean; cancelled: boolean };
      assert.equal(cancelBody.ok, true);
      assert.equal(cancelBody.cancelled, true);

      await waitForSnapshot(runtime, "api-box", mainSessionId, (s) => !s.busy);

      // POST /api/sandboxes/:name/continue after a failed/aborted turn
      mock.push({ content: "Recovered via continue!" });
      const contRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/continue", { method: "POST" })
      );
      assert.equal(contRes.status, 202);
      const afterCont = await waitForSnapshot(
        runtime,
        "api-box",
        mainSessionId,
        (s) => !s.busy && s.messages.some((m) => m.content === "Recovered via continue!")
      );
      assert.equal(
        afterCont.messages.some((m) => m.content === "Recovered via continue!"),
        true
      );

      // POST /api/sandboxes/:name/compact & POST /api/sandboxes/:name/reset
      mock.push({ content: "HTTP compaction summary." });
      const compactRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/compact", {
          method: "POST",
          body: JSON.stringify({ instructions: "Be brief" }),
        })
      );
      assert.equal(compactRes.status, 202);
      await waitForSnapshot(
        runtime,
        "api-box",
        mainSessionId,
        (s) => !s.compacting && s.messages.some((m) => m.role === "compaction")
      );

      const resetRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/reset", {
          method: "POST",
          body: JSON.stringify({ handoff: "Fresh slate handoff" }),
        })
      );
      assert.equal(resetRes.status, 200);
      const afterResetSnap = await runtime.getViewSnapshot("api-box", mainSessionId);
      assert.equal(
        afterResetSnap.messages.some(
          (m) => m.role === "reset" && m.content.includes("Fresh slate handoff")
        ),
        true
      );

      // GET /api/sandboxes/:name/stream SSE emits initial `event: snapshot` and live `event: view`
      const streamRes = await handleRequest(
        new Request("http://localhost/api/sandboxes/api-box/stream")
      );
      assert.equal(streamRes.status, 200);
      assert.match(streamRes.headers.get("content-type") || "", /text\/event-stream/);
      const reader = streamRes.body!.getReader();
      const decoder = new TextDecoder();

      try {
        const firstChunk = await reader.read();
        assert.equal(firstChunk.done, false);
        const initialText = decoder.decode(firstChunk.value);
        assert.match(initialText, /event: snapshot/);

        // Trigger a new message and read until we observe `event: view` containing the assistant reply
        mock.push({ content: "Live SSE reply!" });
        const sendRes = await handleRequest(
          new Request("http://localhost/api/sandboxes/api-box/messages", {
            method: "POST",
            body: JSON.stringify({ prompt: "Trigger SSE view" }),
          })
        );
        assert.equal(sendRes.status, 202);

        let accumulated = "";
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline) {
          const next = await Promise.race([
            reader.read(),
            new Promise<{ done: true; value: undefined }>((r) =>
              setTimeout(() => r({ done: true, value: undefined }), 1_000)
            ),
          ]);
          if (next.value) {
            accumulated += decoder.decode(next.value, { stream: true });
            if (accumulated.includes("event: view") && accumulated.includes("Live SSE reply!")) {
              break;
            }
          }
        }
        assert.match(accumulated, /event: view/);
        assert.match(accumulated, /Live SSE reply!/);
      } finally {
        await reader.cancel();
      }
    } finally {
      await server.close();
    }
  });
});
