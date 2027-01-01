import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  type SystemMessage,
  type TextContent,
  type ThinkingContent,
  type ToolCall,
  type TranscriptContext,
  type Usage,
} from "@earendil-works/pi-ai";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { MemoryStorage } from "@earendil-works/pi-durable/storage/memory";
import { DurableRuntime } from "../src/durable.ts";
import { HostDB } from "../src/host-db.ts";
import { MediaStore } from "../src/media.ts";
import type { DurableViewSnapshot } from "../src/types.ts";

type MockContentBlock = TextContent | ThinkingContent | ToolCall;

interface MockResponseSpec {
  content: string | MockContentBlock[];
  stopReason?: AssistantMessage["stopReason"];
  errorMessage?: string;
  usage?: Partial<Usage>;
}

type MockRouter = (
  context: TranscriptContext,
  options: SimpleStreamOptions | undefined,
  model: Model<Api>
) => MockResponseSpec | Promise<MockResponseSpec>;

interface RecordedRequest {
  provider: string;
  modelId: string;
  systemPrompt: string;
  toolNames: string[];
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

function extractSystemAndTools(messages: TranscriptContext["messages"]): {
  systemPrompt: string;
  toolNames: string[];
} {
  const promptParts: string[] = [];
  const tools = new Set<string>();
  for (const m of messages) {
    if (m.role !== "system") continue;
    const sm = m as SystemMessage;
    if (typeof sm.content === "string" && sm.content) promptParts.push(sm.content);
    if (sm.sections) {
      for (const val of Object.values(sm.sections)) {
        if (typeof val === "string" && val) promptParts.push(val);
      }
    }
    if (sm.toolsAdded) {
      for (const t of sm.toolsAdded) tools.add(t.name);
    }
    if (sm.toolsRemoved) {
      for (const t of sm.toolsRemoved) tools.delete(t.name);
    }
  }
  return { systemPrompt: promptParts.join("\n"), toolNames: [...tools] };
}

function createRoutedMockModels(router: MockRouter) {
  const requests: RecordedRequest[] = [];

  const streamImpl = (
    model: Model<Api>,
    context: TranscriptContext,
    options?: SimpleStreamOptions
  ) => {
    const outer = createAssistantMessageEventStream();
    const { systemPrompt, toolNames } = extractSystemAndTools(context.messages);
    requests.push({
      provider: model.provider,
      modelId: model.id,
      systemPrompt,
      toolNames,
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

        const spec = await router(context, options, model);
        const blocks: MockContentBlock[] =
          typeof spec.content === "string"
            ? [{ type: "text", text: spec.content }]
            : spec.content;

        const hasToolCall = blocks.some((b) => b.type === "toolCall");
        const stopReason = spec.stopReason ?? (hasToolCall ? "toolUse" : "stop");

        const finalMessage: AssistantMessage = {
          role: "assistant",
          content: blocks,
          api: model.api,
          provider: model.provider,
          model: model.id,
          usage: {
            input: spec.usage?.input ?? 100,
            output: spec.usage?.output ?? 30,
            cacheRead: 0,
            cacheWrite: 0,
            totalTokens: spec.usage?.totalTokens ?? 130,
            cost: { input: 0.0001, output: 0.0001, cacheRead: 0, cacheWrite: 0, total: 0.0002 },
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
          if (block.type === "text") {
            partial.content.push({ type: "text", text: block.text });
            outer.push({ type: "text_start", contentIndex: i, partial: structuredClone(partial) });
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
            partial.content.push({ type: "toolCall", id: block.id, name: block.name, arguments: block.arguments });
            outer.push({ type: "toolcall_start", contentIndex: i, partial: structuredClone(partial) });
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

  const api = { stream: streamImpl, streamSimple: streamImpl };
  const mockAuth = {
    apiKey: {
      name: "Mock Key",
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

  return { models, requests };
}

function getLastMessageText(context: TranscriptContext): string {
  const last = context.messages[context.messages.length - 1];
  if (!last) return "";
  if (typeof last.content === "string") return last.content;
  if (!Array.isArray(last.content)) return "";
  return last.content
    .filter((b): b is TextContent => Boolean(b && typeof b === "object" && b.type === "text"))
    .map((b) => b.text)
    .join("\n");
}

function getFirstUserText(context: TranscriptContext): string {
  for (const m of context.messages) {
    if (m.role !== "user") continue;
    if (typeof m.content === "string") return m.content;
    if (Array.isArray(m.content)) {
      return m.content
        .filter((b): b is TextContent => Boolean(b && typeof b === "object" && b.type === "text"))
        .map((b) => b.text)
        .join("\n");
    }
  }
  return "";
}

async function waitForSnapshot(
  runtime: DurableRuntime,
  sandboxName: string,
  sessionId: number,
  predicate: (snap: DurableViewSnapshot) => boolean,
  timeoutMs = 6_000
): Promise<DurableViewSnapshot> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const snap = await runtime.getViewSnapshot(sandboxName, sessionId);
    if (predicate(snap)) return snap;
    await new Promise((r) => setTimeout(r, 20));
  }
  const last = await runtime.getViewSnapshot(sandboxName, sessionId);
  const inspected = await runtime.harness.inspect(BACKGROUND_CONTEXT).catch(() => null);
  const tasksSummary = inspected?.tasks.map((t) => `${t.record.id}:${t.record.kind}:${t.state.kind}`) ?? [];
  throw new Error(
    `Timed out waiting for snapshot condition. busy=${last.busy}, messages=${last.messages.length}, tasks=[${tasksSummary.join(", ")}], lastMsg=${JSON.stringify(last.messages[last.messages.length - 1])}`
  );
}

describe("Orchestrator extension (foreground subagents & persistent background threads)", () => {
  test("1. Foreground subagents run in parallel, respect model/instructions/recursion guard, and project thread links", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "sbx-orch-subagent-"));
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);

    const alphaStarted = createDeferred<void>();
    const betaStarted = createDeferred<void>();
    const releaseChildren = createDeferred<void>();

    const mock = createRoutedMockModels(async (ctx, _opts, model): Promise<MockResponseSpec> => {
      const firstUser = getFirstUserText(ctx);
      const lastMsg = ctx.messages[ctx.messages.length - 1];

      // Child A
      if (firstUser.includes("TASK_ALPHA")) {
        alphaStarted.resolve();
        await releaseChildren.promise;
        return { content: `ALPHA_DONE (model=${model.id})` };
      }

      // Child B
      if (firstUser.includes("TASK_BETA")) {
        betaStarted.resolve();
        await releaseChildren.promise;
        return { content: `BETA_DONE (model=${model.id})` };
      }

      // Parent turn 1: fan out 2 subagents in parallel
      if (lastMsg?.role === "user") {
        return {
          content: [
            {
              type: "toolCall",
              id: "call-alpha",
              name: "subagent",
              arguments: {
                title: "Alpha Audit",
                task: "TASK_ALPHA: inspect module A",
                instructions: "Be concise alpha specialist.",
                model: "deepseek/deepseek-v4-pro",
              },
            },
            {
              type: "toolCall",
              id: "call-beta",
              name: "subagent",
              arguments: {
                title: "Beta Audit",
                task: "TASK_BETA: inspect module B",
              },
            },
          ],
        };
      }

      // Parent turn 2: synthesize tool results
      const resultsText = ctx.messages
        .filter((m) => m.role === "toolResult")
        .map((m) =>
          Array.isArray(m.content)
            ? m.content
                .filter((b): b is TextContent => b.type === "text")
                .map((b) => b.text)
                .join("")
            : ""
        )
        .join(" | ");
      return { content: `SYNTHESIZED: ${resultsText}` };
    });

    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      envFactory: (_sbx, cwd) => new NodeExecutionEnv({ cwd }),
    });

    try {
      const parentId = await runtime.ensureDefaultSession("orch-box", { cwd: workDir });

      // Subscribe to verify live "sessions" broadcast when subagents spawn
      const sessionEvents: unknown[] = [];
      const unsub = runtime.subscribe("orch-box", (evt) => {
        if (evt.event === "sessions") sessionEvents.push(evt.data);
      });

      await runtime.submitMessage("orch-box", parentId, {
        prompt: "Audit both modules in parallel",
      });

      // Both subagents must start concurrently before either finishes!
      await Promise.all([alphaStarted.promise, betaStarted.promise]);
      releaseChildren.resolve();

      const snap = await waitForSnapshot(
        runtime,
        "orch-box",
        parentId,
        (s) =>
          !s.busy &&
          s.messages.some((m) => m.role === "assistant" && m.content.includes("SYNTHESIZED:"))
      );
      unsub();

      const finalMsg = snap.messages[snap.messages.length - 1];
      assert.ok(finalMsg.content.includes("ALPHA_DONE (model=deepseek-v4-pro)"));
      assert.ok(finalMsg.content.includes("BETA_DONE (model=deepseek-flash)"));

      // Verify tool call details include clickable child conversationIds
      const toolMsg = snap.messages.find((m) => m.role === "assistant" && m.tool_calls.length === 2);
      assert.ok(toolMsg, "Expected parent assistant message with 2 subagent tool calls");
      const alphaDetails = toolMsg.tool_calls[0].details;
      const betaDetails = toolMsg.tool_calls[1].details;
      assert.equal(alphaDetails?.mode, "subagent");
      assert.equal(typeof alphaDetails?.conversationId, "number");
      assert.equal(betaDetails?.mode, "subagent");
      assert.equal(typeof betaDetails?.conversationId, "number");
      assert.notEqual(alphaDetails?.conversationId, betaDetails?.conversationId);

      // Verify HostDB & listSessions track both child threads
      const sessions = await runtime.listSessions("orch-box");
      assert.equal(sessions.length, 3);
      const alphaSession = sessions.find((s) => s.id === alphaDetails?.conversationId);
      const betaSession = sessions.find((s) => s.id === betaDetails?.conversationId);
      assert.equal(alphaSession?.kind, "subagent");
      assert.equal(alphaSession?.parentConversationId, parentId);
      assert.equal(alphaSession?.title, "Alpha Audit");
      assert.equal(betaSession?.kind, "subagent");
      assert.equal(betaSession?.parentConversationId, parentId);

      // Verify recursion guard: parent had subagent & thread tools, children do NOT
      const parentReq = mock.requests.find((r) =>
        r.messages.some((m) => m.role === "user" && String(m.content).includes("Audit both"))
      );
      assert.ok(parentReq?.toolNames.includes("subagent"));
      assert.ok(parentReq?.toolNames.includes("thread"));

      const alphaReq = mock.requests.find((r) =>
        r.messages.some((m) => m.role === "user" && String(m.content).includes("TASK_ALPHA"))
      );
      assert.ok(alphaReq);
      assert.equal(alphaReq.modelId, "deepseek-v4-pro");
      assert.ok(alphaReq.systemPrompt.includes("Be concise alpha specialist."));
      assert.ok(!alphaReq.toolNames.includes("subagent"), "Leaf subagent must not have subagent tool");
      assert.ok(!alphaReq.toolNames.includes("thread"), "Leaf subagent must not have thread tool");

      assert.ok(sessionEvents.length >= 1, "Expected live sessions SSE broadcast");
    } finally {
      await runtime.close();
      hostDb.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("2. Aborting parent session cascades abort to running foreground subagent", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "sbx-orch-abort-"));
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);

    const childStarted = createDeferred<void>();
    const childAborted = createDeferred<void>();

    const mock = createRoutedMockModels(async (ctx, options) => {
      const firstUser = getFirstUserText(ctx);
      if (firstUser.includes("SLOW_CHILD")) {
        childStarted.resolve();
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) {
            childAborted.resolve();
            resolve();
            return;
          }
          options?.signal?.addEventListener(
            "abort",
            () => {
              childAborted.resolve();
              resolve();
            },
            { once: true }
          );
        });
        return { content: "never reached", stopReason: "aborted" };
      }

      return {
        content: [
          {
            type: "toolCall",
            id: "call-slow",
            name: "subagent",
            arguments: { title: "Slow Worker", task: "SLOW_CHILD: hang until aborted" },
          },
        ],
      };
    });

    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      envFactory: (_sbx, cwd) => new NodeExecutionEnv({ cwd }),
    });

    try {
      const parentId = await runtime.ensureDefaultSession("abort-box", { cwd: workDir });
      await runtime.submitMessage("abort-box", parentId, { prompt: "Run slow subagent" });
      await childStarted.promise;

      const abortRes = await runtime.abortSession("abort-box", parentId);
      assert.equal(abortRes.cancelled, true);

      // Owned child must be aborted automatically
      await childAborted.promise;

      const sessions = await runtime.listSessions("abort-box");
      assert.equal(sessions.length, 2);
      const child = sessions.find((s) => s.kind === "subagent")!;
      const childSnap = await runtime.getViewSnapshot("abort-box", child.id);
      assert.equal(childSnap.busy, false);
    } finally {
      await runtime.close();
      hostDb.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("3. Persistent background worker survives parent turn & abort, then auto-reports follow-up to parent", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "sbx-orch-bg-"));
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);

    const workerStarted = createDeferred<void>();
    const releaseWorker = createDeferred<void>();
    let workerSignalAborted = false;

    const mock = createRoutedMockModels(async (ctx, options) => {
      const firstUser = getFirstUserText(ctx);
      const lastText = getLastMessageText(ctx);
      const lastMsg = ctx.messages[ctx.messages.length - 1];

      // Background worker conversation
      if (firstUser.includes("BG_RESEARCH")) {
        workerStarted.resolve();
        options?.signal?.addEventListener("abort", () => {
          workerSignalAborted = true;
        });
        await releaseWorker.promise;
        return { content: "FINDING: SQLite WAL mode cuts lock contention by 80%." };
      }

      // Parent receives worker follow-up report
      if (lastMsg?.role === "user" && lastText.includes('[Worker "researcher"')) {
        return { content: `PARENT_ACK: Received report -> ${lastText.includes("WAL mode")}` };
      }

      // Parent after spawn tool result
      if (lastMsg?.role === "toolResult") {
        return { content: "Spawned researcher in background. Returning control to user now." };
      }

      // Parent initial turn: spawn background worker
      return {
        content: [
          {
            type: "toolCall",
            id: "call-spawn-bg",
            name: "thread",
            arguments: {
              action: "spawn",
              name: "researcher",
              title: "WAL Research",
              task: "BG_RESEARCH: investigate WAL contention",
            },
          },
        ],
      };
    });

    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      envFactory: (_sbx, cwd) => new NodeExecutionEnv({ cwd }),
    });

    try {
      const parentId = await runtime.ensureDefaultSession("bg-box", { cwd: workDir });
      await runtime.submitMessage("bg-box", parentId, {
        prompt: "Start background research",
      });

      // Wait for parent turn to complete WHILE background worker is still running!
      await workerStarted.promise;
      const parentIdleSnap = await waitForSnapshot(
        runtime,
        "bg-box",
        parentId,
        (s) =>
          !s.busy &&
          s.messages.some((m) => m.role === "assistant" && m.content.includes("Returning control"))
      );
      assert.equal(parentIdleSnap.busy, false);

      const sessions = await runtime.listSessions("bg-box");
      const workerSession = sessions.find((s) => s.kind === "worker");
      assert.ok(workerSession, "Expected worker session registered in HostDB");
      assert.equal(workerSession.parentConversationId, parentId);
      assert.equal(workerSession.busy, true, "Background worker should still be running");

      // Ordinary abort on parent must NOT kill background worker!
      await runtime.abortSession("bg-box", parentId);
      assert.equal(workerSignalAborted, false, "Background worker must survive ordinary parent abort");

      // Now let the background worker finish — WorkerReporterTask should post follow-up to parent!
      releaseWorker.resolve();

      const parentReportSnap = await waitForSnapshot(
        runtime,
        "bg-box",
        parentId,
        (s) =>
          !s.busy &&
          s.messages.some((m) => m.role === "assistant" && m.content.includes("PARENT_ACK: Received report -> true"))
      );

      assert.ok(
        parentReportSnap.messages.some(
          (m) => m.role === "user" && m.content.includes('[Worker "researcher"')
        ),
        "Expected auto-reported follow-up input in parent transcript"
      );
    } finally {
      await runtime.close();
      hostDb.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("4. Persistent thread full lifecycle: spawn -> wait(all) without double-report -> send -> list -> read -> stop", async () => {
    const workDir = mkdtempSync(join(tmpdir(), "sbx-orch-lifecycle-"));
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);

    const w1Gate = createDeferred<void>();
    const w2Gate = createDeferred<void>();
    let parentStep = 0;

    const mock = createRoutedMockModels(async (ctx): Promise<MockResponseSpec> => {
      const firstUser = getFirstUserText(ctx);
      const lastText = getLastMessageText(ctx);
      const lastMsg = ctx.messages[ctx.messages.length - 1];

      // Worker 1
      if (firstUser.includes("W1_JOB")) {
        if (lastText.includes("W1_SECOND")) {
          return { content: "W1_SECOND_REPLY" };
        }
        await w1Gate.promise;
        return { content: "W1_FIRST_REPLY" };
      }

      // Worker 2
      if (firstUser.includes("W2_JOB")) {
        await w2Gate.promise;
        return { content: "W2_FIRST_REPLY" };
      }

      // Parent orchestration state machine
      parentStep++;
      if (parentStep === 1) {
        return {
          content: [
            {
              type: "toolCall",
              id: "t-spawn-1",
              name: "thread",
              arguments: { action: "spawn", name: "w1", task: "W1_JOB: do first task" },
            },
            {
              type: "toolCall",
              id: "t-spawn-2",
              name: "thread",
              arguments: { action: "spawn", name: "w2", task: "W2_JOB: do second task" },
            },
          ],
        };
      }
      if (parentStep === 2) {
        // Wait for both workers (this should consume their seq so no duplicate follow-up is posted!)
        setTimeout(() => {
          w1Gate.resolve();
          w2Gate.resolve();
        }, 40);
        return {
          content: [
            {
              type: "toolCall",
              id: "t-wait",
              name: "thread",
              arguments: { action: "wait", names: ["w1", "w2"], mode: "all" },
            },
          ],
        };
      }
      if (parentStep === 3) {
        // Verify wait returned both replies, then send a second message to w1 silently and wait
        assert.ok(lastText.includes("W1_FIRST_REPLY"), `Missing W1 reply: ${lastText}`);
        assert.ok(lastText.includes("W2_FIRST_REPLY"), `Missing W2 reply: ${lastText}`);
        return {
          content: [
            {
              type: "toolCall",
              id: "t-send",
              name: "thread",
              arguments: {
                action: "send",
                name: "w1",
                message: "W1_SECOND: follow up",
                notifyParent: false,
              },
            },
          ],
        };
      }
      if (parentStep === 4) {
        return {
          content: [
            {
              type: "toolCall",
              id: "t-wait-2",
              name: "thread",
              arguments: { action: "wait", name: "w1" },
            },
          ],
        };
      }
      if (parentStep === 5) {
        assert.ok(lastText.includes("W1_SECOND_REPLY"), `Missing W1 second reply: ${lastText}`);
        return {
          content: [
            {
              type: "toolCall",
              id: "t-list",
              name: "thread",
              arguments: { action: "list", includeAllThreads: true },
            },
            {
              type: "toolCall",
              id: "t-read",
              name: "thread",
              arguments: { action: "read", name: "w1", limit: 10 },
            },
            {
              type: "toolCall",
              id: "t-stop-1",
              name: "thread",
              arguments: { action: "stop", name: "w1" },
            },
            {
              type: "toolCall",
              id: "t-stop-2",
              name: "thread",
              arguments: { action: "stop", name: "w2" },
            },
          ],
        };
      }
      if (parentStep === 6) {
        // Try sending to stopped worker w1 -> should return clean error
        return {
          content: [
            {
              type: "toolCall",
              id: "t-send-stopped",
              name: "thread",
              arguments: { action: "send", name: "w1", message: "hello?" },
            },
          ],
        };
      }
      if (lastMsg?.role === "toolResult") {
        return { content: `ORCH_COMPLETE (stoppedError=${lastText.includes("is stopped")})` };
      }
      return { content: "UNEXPECTED_EXTRA_TURN" };
    });

    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      envFactory: (_sbx, cwd) => new NodeExecutionEnv({ cwd }),
    });

    try {
      const parentId = await runtime.ensureDefaultSession("life-box", { cwd: workDir });
      await runtime.submitMessage("life-box", parentId, { prompt: "Run full orchestration" });

      const snap = await waitForSnapshot(
        runtime,
        "life-box",
        parentId,
        (s) =>
          !s.busy &&
          s.messages.some((m) => m.role === "assistant" && m.content.includes("ORCH_COMPLETE"))
      );

      const finalMsg = snap.messages[snap.messages.length - 1];
      assert.equal(finalMsg.content, "ORCH_COMPLETE (stoppedError=true)");

      // Give a brief window to ensure NO duplicate follow-up report arrived after `wait` consumed them
      await new Promise((r) => setTimeout(r, 120));
      const snapAfter = await runtime.getViewSnapshot("life-box", parentId);
      assert.equal(snapAfter.busy, false);
      const userMsgs = snapAfter.messages.filter((m) => m.role === "user");
      assert.equal(userMsgs.length, 1, "wait() must prevent duplicate auto-report follow-ups");
    } finally {
      await runtime.close();
      hostDb.close();
      rmSync(workDir, { recursive: true, force: true });
    }
  });

  test("5. Cross-restart durability over SQLite: parked subagent resumes cleanly after runtime close/reopen", async () => {
    const tempDir = mkdtempSync(join(tmpdir(), "sbx-orch-restart-"));
    const hostDbPath = join(tempDir, "host.sqlite");
    const durableDbPath = join(tempDir, "durable.sqlite");

    const childStarted = createDeferred<void>();
    const childGate1 = createDeferred<void>();

    const mock1 = createRoutedMockModels(async (ctx, options) => {
      const firstUser = getFirstUserText(ctx);
      if (firstUser.includes("RESTART_SUBAGENT")) {
        childStarted.resolve();
        await new Promise<void>((resolve) => {
          if (options?.signal?.aborted) {
            resolve();
            return;
          }
          options?.signal?.addEventListener("abort", () => resolve(), { once: true });
          void childGate1.promise.then(resolve);
        });
        return { content: "should be closed before this", stopReason: "aborted" };
      }
      return {
        content: [
          {
            type: "toolCall",
            id: "call-restart-sub",
            name: "subagent",
            arguments: { title: "Survive Restart", task: "RESTART_SUBAGENT: compute answer" },
          },
        ],
      };
    });

    const hostDb1 = new HostDB(hostDbPath, { legacyStateDbPath: null });
    const media1 = new MediaStore(null);
    const runtime1 = await DurableRuntime.open({
      hostDb: hostDb1,
      media: media1,
      durableDbPath,
      models: mock1.models,
      images: null,
      envFactory: (_sbx, cwd) => new NodeExecutionEnv({ cwd }),
    });

    let parentId = 0;
    try {
      parentId = await runtime1.ensureDefaultSession("restart-box", { cwd: tempDir });
      await runtime1.submitMessage("restart-box", parentId, { prompt: "Delegate durable task" });
      // Wait until the child conversation has actually started its generation while parent is parked
      await childStarted.promise;
      await runtime1.close();
      hostDb1.close();
    } catch (err) {
      await runtime1.close().catch(() => {});
      hostDb1.close();
      throw err;
    }

    // Reopen a brand new DurableRuntime against the same SQLite files
    const mock2 = createRoutedMockModels(async (ctx) => {
      const firstUser = getFirstUserText(ctx);
      const lastText = getLastMessageText(ctx);
      if (firstUser.includes("RESTART_SUBAGENT")) {
        return { content: "RECOVERED_CHILD_RESULT_42" };
      }
      if (lastText.includes("RECOVERED_CHILD_RESULT_42")) {
        return { content: "PARENT_FINISHED_AFTER_RESTART: 42" };
      }
      return { content: `UNEXPECTED: ${lastText}` };
    });

    const hostDb2 = new HostDB(hostDbPath, { legacyStateDbPath: null });
    const media2 = new MediaStore(null);
    const runtime2 = await DurableRuntime.open({
      hostDb: hostDb2,
      media: media2,
      durableDbPath,
      models: mock2.models,
      images: null,
      envFactory: (_sbx, cwd) => new NodeExecutionEnv({ cwd }),
    });

    try {
      const snap = await waitForSnapshot(
        runtime2,
        "restart-box",
        parentId,
        (s) =>
          !s.busy &&
          s.messages.some(
            (m) => m.role === "assistant" && m.content.includes("PARENT_FINISHED_AFTER_RESTART: 42")
          ),
        8_000
      );
      assert.ok(snap.messages.some((m) => m.content.includes("PARENT_FINISHED_AFTER_RESTART: 42")));

      // Verify child was NOT duplicated across restart
      const sessions = await runtime2.listSessions("restart-box");
      const subagents = sessions.filter((s) => s.kind === "subagent");
      assert.equal(subagents.length, 1, "Child conversation must be reused, not duplicated across restart");
    } finally {
      await runtime2.close();
      hostDb2.close();
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  test("6. Cross-sandbox delegation & depth-1 allowOrchestration cap", async () => {
    const workDirA = mkdtempSync(join(tmpdir(), "sbx-orch-cross-a-"));
    const workDirB = mkdtempSync(join(tmpdir(), "sbx-orch-cross-b-"));
    const hostDb = new HostDB(":memory:");
    const media = new MediaStore(null);

    const mock = createRoutedMockModels(async (ctx) => {
      const firstUser = getFirstUserText(ctx);
      const lastMsg = ctx.messages[ctx.messages.length - 1];

      // Grandchild (depth 2) — must NOT have orchestration tools even if depth-1 asked
      if (firstUser.includes("DEPTH2_TASK")) {
        return { content: "DEPTH2_OK" };
      }

      // Depth-1 child running in sandbox B with allowOrchestration=true
      if (firstUser.includes("DEPTH1_TASK")) {
        if (lastMsg?.role === "toolResult") {
          return { content: `DEPTH1_OK (${getLastMessageText(ctx).includes("DEPTH2_OK")})` };
        }
        return {
          content: [
            {
              type: "toolCall",
              id: "call-d2",
              name: "subagent",
              arguments: {
                title: "Leaf Grandchild",
                task: "DEPTH2_TASK: verify leaf cap",
                allowOrchestration: true, // should be ignored at depth 2!
              },
            },
          ],
        };
      }

      // Root (depth 0) in sandbox A delegating to sandbox B
      if (lastMsg?.role === "toolResult") {
        return { content: `ROOT_DONE: ${getLastMessageText(ctx).includes("DEPTH1_OK (true)")}` };
      }
      return {
        content: [
          {
            type: "toolCall",
            id: "call-cross",
            name: "subagent",
            arguments: {
              title: "Cross Sandbox Lead",
              sandbox: "box-b",
              task: "DEPTH1_TASK: work in box-b",
              allowOrchestration: true,
            },
          },
        ],
      };
    });

    const runtime = await DurableRuntime.open({
      hostDb,
      media,
      storage: new MemoryStorage(),
      models: mock.models,
      images: null,
      envFactory: (_sbx, cwd) => new NodeExecutionEnv({ cwd }),
    });

    try {
      const parentId = await runtime.ensureDefaultSession("box-a", { cwd: workDirA });
      await runtime.ensureDefaultSession("box-b", { cwd: workDirB });

      await runtime.submitMessage("box-a", parentId, { prompt: "Delegate across sandbox" });

      const snap = await waitForSnapshot(
        runtime,
        "box-a",
        parentId,
        (s) => !s.busy && s.messages.some((m) => m.content.includes("ROOT_DONE: true"))
      );
      assert.ok(snap.messages.some((m) => m.content.includes("ROOT_DONE: true")));

      // Verify depth-1 had orchestration tools, depth-2 did NOT
      const depth1Req = mock.requests.find((r) =>
        r.messages.some((m) => m.role === "user" && String(m.content).includes("DEPTH1_TASK"))
      );
      const depth2Req = mock.requests.find((r) =>
        r.messages.some((m) => m.role === "user" && String(m.content).includes("DEPTH2_TASK"))
      );
      assert.ok(depth1Req?.toolNames.includes("subagent"));
      assert.ok(depth2Req);
      assert.ok(!depth2Req.toolNames.includes("subagent"), "Depth-2 grandchild must never have subagent");
      assert.ok(!depth2Req.toolNames.includes("thread"), "Depth-2 grandchild must never have thread");

      // Both depth-1 and depth-2 sessions should be registered under box-b
      const boxBSessions = await runtime.listSessions("box-b");
      assert.equal(boxBSessions.filter((s) => s.kind === "subagent").length, 2);
    } finally {
      await runtime.close();
      hostDb.close();
      rmSync(workDirA, { recursive: true, force: true });
      rmSync(workDirB, { recursive: true, force: true });
    }
  });
});
