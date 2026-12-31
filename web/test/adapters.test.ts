import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { agyAdapter } from "../src/adapters/agy.ts";
import { ompAdapter } from "../src/adapters/omp.ts";
import { piAdapter } from "../src/adapters/pi.ts";
import { shellQuote, type NormalizedEvent } from "../src/adapters/types.ts";
import { StateDB } from "../src/db.ts";
import { assertValidSandboxName, generateSandboxName } from "../src/sbx.ts";
import { createServer } from "../src/server.ts";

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

describe("Agent adapters", () => {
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

  test("omp parser extracts thinking deltas, tool calls, and text", () => {
    const events = parseFixture("omp.ndjson", ompAdapter);
    expect(events.find((e) => e.type === "session")).toEqual({
      type: "session",
      sessionId: "22222222-2222-4222-8222-222222222222",
    });

    const thinking = events
      .filter(
        (e): e is Extract<NormalizedEvent, { type: "thinking_delta" }> => e.type === "thinking_delta"
      )
      .map((e) => e.delta)
      .join("");
    expect(thinking).toBe("The user wants me to run pwd.");

    const text = events
      .filter((e): e is Extract<NormalizedEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.delta)
      .join("");
    expect(text).toBe("The current working directory is /home/agent/workspace.");
    expect(events.some((e) => e.type === "tool_end")).toBe(true);
    expect(events.some((e) => e.type === "done")).toBe(true);
  });

  test("agy parser extracts conversation_id, tool steps, text deltas, and result", () => {
    const events = parseFixture("agy.ndjson", agyAdapter);
    expect(events.find((e) => e.type === "session")).toEqual({
      type: "session",
      sessionId: "aaaa1509-907a-47f9-922f-2b79afa8368b",
    });

    const toolStart = events.find((e) => e.type === "tool_start");
    expect(toolStart).toEqual({
      type: "tool_start",
      id: "agy-step-2",
      name: "run_command",
      args: { CommandLine: "pwd" },
    });

    const toolEnd = events.find((e) => e.type === "tool_end");
    expect(toolEnd).toMatchObject({
      type: "tool_end",
      id: "agy-step-2",
      name: "run_command",
      isError: false,
      durationMs: 244,
    });

    const text = events
      .filter((e): e is Extract<NormalizedEvent, { type: "text_delta" }> => e.type === "text_delta")
      .map((e) => e.delta)
      .join("");
    expect(text).toBe("The current working directory is /home/agent/workspace.\n");
    expect(events.some((e) => e.type === "done")).toBe(true);
  });

  test("agy parser handles failed result status", () => {
    const parser = agyAdapter.createParser();
    const events = parser.parseLine(
      JSON.stringify({
        event: "result",
        result: { status: "ERROR", error: "Not authenticated" },
      })
    );
    expect(events).toEqual([{ type: "error", message: "Not authenticated" }]);
  });

  test("command builders include session, model, and prompt safety", () => {
    const piCmd = piAdapter.buildCommand({
      sessionId: "11111111-1111-4111-8111-111111111111",
      model: "deepseek/deepseek-v4-pro",
      workingDir: "/home/agent/workspace",
      runId: "run1",
    });
    expect(piCmd.remoteScript).toContain("pi -p --mode json --session-id '11111111-1111-4111-8111-111111111111'");
    expect(piCmd.remoteScript).toContain("--model 'deepseek/deepseek-v4-pro'");
    expect(piCmd.remoteScript).toContain('-- "$PROMPT" </dev/null');

    const ompCmd = ompAdapter.buildCommand({
      sessionId: "22222222-2222-4222-8222-222222222222",
      model: null,
      workingDir: "/home/agent/workspace",
      runId: "run2",
    });
    expect(ompCmd.remoteScript).toContain("omp -p --mode=json --session-id='22222222-2222-4222-8222-222222222222'");
    expect(ompCmd.remoteScript).toContain("--model='deepseek/deepseek-flash'");

    const agyCmd = agyAdapter.buildCommand({
      sessionId: "conv-123",
      model: null,
      workingDir: "/home/agent/workspace",
      runId: "run3",
    });
    expect(agyCmd.remoteScript).toContain("agy --dangerously-skip-permissions --output-format stream-json --conversation='conv-123' -p=\"$PROMPT\"");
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

      db.setSessionId("demo-box", "pi", "pi-sess-1");
      db.setSessionId("demo-box", "omp", "omp-sess-1");
      db.setSessionId("demo-box", "agy", "agy-conv-1");
      const updated = db.getSandbox("demo-box")!;
      expect(db.getSessionId(updated, "pi")).toBe("pi-sess-1");
      expect(db.getSessionId(updated, "omp")).toBe("omp-sess-1");
      expect(db.getSessionId(updated, "agy")).toBe("agy-conv-1");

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

  test("validation and quoting helpers", () => {
    expect(assertValidSandboxName("my-box_01")).toBe("my-box_01");
    expect(() => assertValidSandboxName("../bad")).toThrow();
    expect(() => assertValidSandboxName("bad;rm -rf /")).toThrow();
    expect(generateSandboxName("My Repo!")).toMatch(/^my-repo-[0-9a-f]{4}$/);
    expect(shellQuote("it's ok")).toBe("'it'\\''s ok'");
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

      const badPrompt = await handleRequest(
        new Request("http://localhost/api/sandboxes/demo/messages", {
          method: "POST",
          body: JSON.stringify({ prompt: "   " }),
        })
      );
      expect(badPrompt.status).toBe(400);
    } finally {
      db.close();
    }
  });
});
