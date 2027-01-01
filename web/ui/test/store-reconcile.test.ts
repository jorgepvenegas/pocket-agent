import type { ChatItem, DurableViewSnapshot } from "@shared/types.ts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  allMessages,
  applyViewSnapshot,
  chatState,
  composerState,
  loadEarlierMessages,
  openSandbox,
  resetAllStateForTests,
  sendPrompt,
  setDraftText,
} from "~/state/app-store";

class MockEventSource {
  addEventListener() {}
  close() {}
}

function makeMessage(overrides: Partial<ChatItem> & { id: string }): ChatItem {
  return {
    role: "assistant",
    model: "deepseek/deepseek-flash",
    content: "",
    thinking: "",
    tool_calls: [],
    images: [],
    status: "done",
    error: null,
    created_at: 1_700_000_000_000,
    updated_at: 1_700_000_000_000,
    ...overrides,
  };
}

function makeSnapshot(
  overrides: Partial<DurableViewSnapshot> = {},
): Partial<DurableViewSnapshot> {
  return {
    sessionId: 1,
    busy: false,
    statusMessage: null,
    model: "deepseek/deepseek-flash",
    thinkingLevel: null,
    totalCostUsd: 0,
    queue: [],
    retry: null,
    compacting: false,
    compactions: [],
    compactionFailure: null,
    runFailure: null,
    canContinue: false,
    hasEarlier: false,
    beforeEntryId: null,
    messages: [],
    ...overrides,
  };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

describe("app-store reconcile, deduplication, and idempotent sendPrompt", () => {
  beforeEach(() => {
    resetAllStateForTests();
    vi.stubGlobal("EventSource", MockEventSource);
  });

  afterEach(() => {
    resetAllStateForTests();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it("preserves completed message identity and updates streaming message in-place via reconcile", () => {
    const userMsg = makeMessage({
      id: "m1",
      entryId: 1,
      role: "user",
      content: "Run tests",
      status: "done",
    });
    const streamingMsg = makeMessage({
      id: "m2",
      entryId: 2,
      role: "assistant",
      content: "Starting...",
      status: "streaming",
      tool_calls: [
        {
          id: "tc1",
          name: "bash",
          args: { command: "npm test" },
          output: "running",
          status: "running",
        },
      ],
    });

    applyViewSnapshot(
      makeSnapshot({
        sessionId: 1,
        busy: true,
        messages: [userMsg, streamingMsg],
      }),
    );

    const firstRefBefore = chatState.liveMessages[0];
    const secondRefBefore = chatState.liveMessages[1];
    const toolRefBefore = chatState.liveMessages[1].tool_calls[0];

    // Apply a subsequent streaming snapshot with new fresh objects from JSON
    applyViewSnapshot(
      makeSnapshot({
        sessionId: 1,
        busy: true,
        messages: [
          makeMessage({
            id: "m1",
            entryId: 1,
            role: "user",
            content: "Run tests",
            status: "done",
          }),
          makeMessage({
            id: "m2",
            entryId: 2,
            role: "assistant",
            content: "Starting... all 10 tests passed!",
            status: "streaming",
            tool_calls: [
              {
                id: "tc1",
                name: "bash",
                args: { command: "npm test" },
                output: "running\nPASS 10/10",
                status: "done",
                durationMs: 420,
              },
            ],
          }),
        ],
      }),
    );

    expect(chatState.liveMessages[0]).toBe(firstRefBefore);
    expect(chatState.liveMessages[1]).toBe(secondRefBefore);
    expect(chatState.liveMessages[1].tool_calls[0]).toBe(toolRefBefore);
    expect(chatState.liveMessages[1].content).toBe(
      "Starting... all 10 tests passed!",
    );
    expect(chatState.liveMessages[1].tool_calls[0].output).toBe(
      "running\nPASS 10/10",
    );
    expect(chatState.liveMessages[1].tool_calls[0].status).toBe("done");
  });

  it("ignores snapshots for a different sessionId once active", () => {
    applyViewSnapshot(
      makeSnapshot({
        sessionId: 10,
        messages: [makeMessage({ id: "s10-m1", role: "user", content: "hi" })],
      }),
    );
    applyViewSnapshot(
      makeSnapshot({
        sessionId: 99,
        messages: [makeMessage({ id: "s99-m1", role: "user", content: "other" })],
      }),
    );

    expect(chatState.sessionId).toBe(10);
    expect(chatState.liveMessages.map((m) => m.id)).toEqual(["s10-m1"]);
  });

  it("deduplicates earlierMessages and liveMessages by both id and entryId in allMessages()", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.includes("before=10")) {
        return jsonResponse(
          makeSnapshot({
            sessionId: 1,
            hasEarlier: false,
            beforeEntryId: null,
            messages: [
              // Unique earlier message
              makeMessage({ id: "m-old", entryId: 8, role: "user", content: "earlier" }),
              // Duplicate by id (different entryId omitted)
              makeMessage({ id: "m-live-1", role: "assistant", content: "stale-by-id" }),
              // Duplicate by entryId (different id)
              makeMessage({
                id: "m-entry-dup",
                entryId: 11,
                role: "assistant",
                content: "stale-by-entryId",
              }),
            ],
          }),
        );
      }

      return jsonResponse({
        ...makeSnapshot({
          sessionId: 1,
          hasEarlier: true,
          beforeEntryId: 10,
          messages: [
            makeMessage({ id: "m-live-1", entryId: 10, role: "assistant", content: "live-1" }),
            makeMessage({ id: "m-live-2", entryId: 11, role: "assistant", content: "live-2" }),
          ],
        }),
        sessions: [],
      });
    });
    vi.stubGlobal("fetch", fetchMock);

    await openSandbox("test-box");
    const added = await loadEarlierMessages();

    expect(added).toBe(3);
    expect(chatState.earlierMessages).toHaveLength(3);

    const merged = allMessages();
    expect(merged.map((m) => m.id)).toEqual(["m-old", "m-live-1", "m-live-2"]);
    expect(merged[1].content).toBe("live-1");
    expect(merged[2].content).toBe("live-2");
  });

  it("preserves pendingRequestId and draftText on API error for idempotent retry and clears on success", async () => {
    const sentPayloads: Array<Record<string, unknown>> = [];
    let attempt = 0;

    const fetchMock = vi.fn(
      async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        const method = (init?.method || "GET").toUpperCase();

        if (method === "GET" && url.includes("/messages")) {
          return jsonResponse({
            ...makeSnapshot({ sessionId: 5, messages: [] }),
            sessions: [],
          });
        }

        if (method === "POST" && url.includes("/messages")) {
          attempt += 1;
          sentPayloads.push(JSON.parse(String(init?.body || "{}")));
          if (attempt === 1) {
            return jsonResponse({ error: "Temporary network error" }, 503);
          }
          return jsonResponse({
            sessionId: 5,
            submissionId: 42,
            queued: false,
          });
        }

        return jsonResponse({});
      },
    );
    vi.stubGlobal("fetch", fetchMock);

    await openSandbox("retry-box");
    setDraftText("Deploy the fix");

    const scrollBefore = chatState.scrollVersion;

    // First attempt fails
    const firstOk = await sendPrompt();
    expect(firstOk).toBe(false);
    expect(composerState.submitting).toBe(false);
    expect(composerState.draftText).toBe("Deploy the fix");
    expect(composerState.pendingRequestId).toBeTruthy();
    const preservedRequestId = composerState.pendingRequestId;

    // Second attempt succeeds with identical requestId
    const secondOk = await sendPrompt();
    expect(secondOk).toBe(true);
    expect(composerState.submitting).toBe(false);
    expect(composerState.draftText).toBe("");
    expect(composerState.pendingImages).toEqual([]);
    expect(composerState.pendingRequestId).toBeNull();
    expect(chatState.scrollVersion).toBe(scrollBefore + 1);

    expect(sentPayloads).toHaveLength(2);
    expect(sentPayloads[0].requestId).toBe(preservedRequestId);
    expect(sentPayloads[1].requestId).toBe(preservedRequestId);
    expect(sentPayloads[1].prompt).toBe("Deploy the fix");
  });
});
