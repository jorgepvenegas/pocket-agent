import type { AgentType } from "../types.ts";

export type NormalizedEvent =
  | { type: "session"; sessionId: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "tool_start"; id: string; name: string; args: unknown }
  | { type: "tool_update"; id: string; name: string; output: string }
  | {
      type: "tool_end";
      id: string;
      name: string;
      output: string;
      isError: boolean;
      durationMs?: number;
    }
  | { type: "done"; finalText?: string; sessionId?: string }
  | { type: "error"; message: string };

export interface CommandSpec {
  /** Shell command to run inside the sandbox; expects prompt text on stdin. */
  remoteScript: string;
  /** Session ID assigned up front (for pi/omp) or existing conversation ID (for agy). */
  sessionId?: string;
}

export interface AgentAdapter {
  readonly name: AgentType;
  readonly defaultModel: string | null;
  buildCommand(opts: {
    sessionId?: string | null;
    model?: string | null;
    workingDir: string;
    runId: string;
  }): CommandSpec;
  createParser(): LineParser;
}

export interface LineParser {
  parseLine(line: string): NormalizedEvent[];
}

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function extractContentText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const item of content) {
    if (typeof item === "string") {
      parts.push(item);
    } else if (item && typeof item === "object") {
      const rec = item as Record<string, unknown>;
      if (typeof rec.text === "string") {
        parts.push(rec.text);
      }
    }
  }
  return parts.join("");
}

export function buildRemoteWrapper(opts: {
  workingDir: string;
  runId: string;
  commandLine: string;
}): string {
  const pidFile = `/tmp/sbx-web-run-${opts.runId.replace(/[^a-zA-Z0-9_-]/g, "")}.pid`;
  return [
    "set -uo pipefail",
    "source /etc/sandbox-persistent.sh 2>/dev/null || true",
    `cd ${shellQuote(opts.workingDir)} 2>/dev/null || cd "$HOME/workspace" 2>/dev/null || true`,
    'PROMPT="$(cat)"',
    `PIDFILE=${shellQuote(pidFile)}`,
    'trap \'rm -f "$PIDFILE"\' EXIT',
    `${opts.commandLine} </dev/null &`,
    "CHILD=$!",
    'echo "$CHILD" > "$PIDFILE"',
    'wait "$CHILD"',
    "exit $?",
  ].join("\n");
}
