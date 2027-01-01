import type { RawUsageData } from "../context.ts";
import type { AgentType } from "../types.ts";

export interface RawImageBlock {
  data: string;
  mimeType?: string;
}

export type NormalizedEvent =
  | { type: "session"; sessionId: string }
  | { type: "thinking_delta"; delta: string }
  | { type: "text_delta"; delta: string }
  | { type: "usage"; usage: RawUsageData }
  | { type: "compaction_start"; reason?: string }
  | { type: "compaction_end"; aborted?: boolean; errorMessage?: string }
  | { type: "tool_start"; id: string; name: string; args: unknown }
  | { type: "tool_update"; id: string; name: string; output: string }
  | {
      type: "tool_end";
      id: string;
      name: string;
      output: string;
      isError: boolean;
      durationMs?: number;
      images?: RawImageBlock[];
    }
  | { type: "done"; finalText?: string; sessionId?: string }
  | { type: "error"; message: string };

export interface CommandSpec {
  /** Shell command to run inside the sandbox; expects prompt text on stdin. */
  remoteScript: string;
  /** Session ID assigned up front for pi. */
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

export function extractContentImages(content: unknown): RawImageBlock[] {
  if (!Array.isArray(content)) return [];
  const images: RawImageBlock[] = [];
  for (const item of content) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    if (rec.type !== "image") continue;

    if (typeof rec.data === "string" && rec.data.length > 0) {
      const mimeType =
        typeof rec.mimeType === "string"
          ? rec.mimeType
          : typeof rec.mediaType === "string"
            ? rec.mediaType
            : typeof rec.mime_type === "string"
              ? rec.mime_type
              : undefined;
      images.push({ data: rec.data, mimeType });
      continue;
    }

    if (rec.source && typeof rec.source === "object") {
      const src = rec.source as Record<string, unknown>;
      if (typeof src.data === "string" && src.data.length > 0) {
        const mimeType =
          typeof src.media_type === "string"
            ? src.media_type
            : typeof src.mimeType === "string"
              ? src.mimeType
              : undefined;
        images.push({ data: src.data, mimeType });
      }
    }
  }
  return images;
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
