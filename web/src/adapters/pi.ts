import { extractRawUsage } from "../context.ts";
import {
  buildRemoteWrapper,
  extractContentImages,
  extractContentText,
  shellQuote,
  type AgentAdapter,
  type LineParser,
  type NormalizedEvent,
} from "./types.ts";

/**
 * NDJSON parser for pi (--mode json).
 * Emits: session, message_update (thinking_delta/text_delta),
 * tool_execution_start/update/end, message_end, agent_end.
 */
export function createPiParser(): LineParser {
  let sawTextDelta = false;
  let lastAssistantText = "";

  return {
    parseLine(rawLine: string): NormalizedEvent[] {
      const line = rawLine.trim();
      if (!line || !line.startsWith("{")) return [];

      let obj: Record<string, unknown>;
      try {
        obj = JSON.parse(line) as Record<string, unknown>;
      } catch {
        return [];
      }

      const type = obj.type;
      const events: NormalizedEvent[] = [];

      if (type === "session" && typeof obj.id === "string") {
        events.push({ type: "session", sessionId: obj.id });
        return events;
      }

      if (type === "message_update" && obj.assistantMessageEvent && typeof obj.assistantMessageEvent === "object") {
        const ame = obj.assistantMessageEvent as Record<string, unknown>;
        if (ame.type === "thinking_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
          events.push({ type: "thinking_delta", delta: ame.delta });
        } else if (ame.type === "text_delta" && typeof ame.delta === "string" && ame.delta.length > 0) {
          sawTextDelta = true;
          events.push({ type: "text_delta", delta: ame.delta });
        } else if (ame.type === "text_end" && typeof ame.content === "string") {
          lastAssistantText = ame.content;
        }
        const updateUsage = extractRawUsage(obj.usage);
        if (updateUsage) {
          events.push({ type: "usage", usage: updateUsage });
        }
        return events;
      }

      if (type === "tool_execution_start") {
        const id = typeof obj.toolCallId === "string" ? obj.toolCallId : crypto.randomUUID();
        const name = typeof obj.toolName === "string" ? obj.toolName : "tool";
        events.push({
          type: "tool_start",
          id,
          name,
          args: obj.args ?? {},
        });
        return events;
      }

      if (type === "tool_execution_update") {
        const id = typeof obj.toolCallId === "string" ? obj.toolCallId : "";
        const name = typeof obj.toolName === "string" ? obj.toolName : "tool";
        const partial = obj.partialResult as Record<string, unknown> | undefined;
        const output = extractContentText(partial?.content);
        if (id && output) {
          events.push({ type: "tool_update", id, name, output });
        }
        return events;
      }

      if (type === "tool_execution_end") {
        const id = typeof obj.toolCallId === "string" ? obj.toolCallId : "";
        const name = typeof obj.toolName === "string" ? obj.toolName : "tool";
        const result = obj.result as Record<string, unknown> | undefined;
        const output = extractContentText(result?.content);
        const images = extractContentImages(result?.content);
        const durationMs = typeof obj.durationMs === "number" ? obj.durationMs : undefined;
        events.push({
          type: "tool_end",
          id,
          name,
          output,
          isError: Boolean(obj.isError),
          durationMs,
          ...(images.length > 0 ? { images } : {}),
        });
        return events;
      }

      if (type === "message_end" && obj.message && typeof obj.message === "object") {
        const msg = obj.message as Record<string, unknown>;
        if (msg.role === "assistant") {
          if (msg.stopReason === "error") {
            const errMsg =
              typeof msg.errorMessage === "string"
                ? msg.errorMessage
                : extractContentText(msg.content) || "Agent returned an error";
            events.push({ type: "error", message: errMsg });
          } else {
            const text = extractContentText(msg.content);
            if (text) lastAssistantText = text;
            if (msg.stopReason !== "aborted") {
              const msgUsage = extractRawUsage(msg.usage, {
                provider: msg.provider,
                model: msg.model,
              });
              if (msgUsage) {
                events.push({ type: "usage", usage: msgUsage });
              }
            }
          }
        }
        return events;
      }

      if (type === "compaction_start") {
        events.push({
          type: "compaction_start",
          reason: typeof obj.reason === "string" ? obj.reason : undefined,
        });
        return events;
      }

      if (type === "compaction_end") {
        events.push({
          type: "compaction_end",
          aborted: Boolean(obj.aborted),
          errorMessage: typeof obj.errorMessage === "string" ? obj.errorMessage : undefined,
        });
        return events;
      }

      if (type === "error") {
        const msg =
          typeof obj.message === "string"
            ? obj.message
            : typeof obj.error === "string"
              ? obj.error
              : "Unknown agent error";
        events.push({ type: "error", message: msg });
        return events;
      }

      if (type === "agent_end") {
        events.push({
          type: "done",
          finalText: sawTextDelta ? undefined : lastAssistantText || undefined,
        });
        return events;
      }

      return events;
    },
  };
}

export const piAdapter: AgentAdapter = {
  name: "pi",
  defaultModel: "deepseek/deepseek-flash",
  buildCommand({ sessionId, model, workingDir, runId }) {
    const sid = sessionId || crypto.randomUUID();
    const chosenModel = model?.trim() || this.defaultModel;
    const args = ["pi", "-p", "--mode", "json", "--session-id", shellQuote(sid)];
    if (chosenModel) {
      args.push("--model", shellQuote(chosenModel));
    }
    args.push("--", '"$PROMPT"');
    return {
      sessionId: sid,
      remoteScript: buildRemoteWrapper({
        workingDir,
        runId,
        commandLine: args.join(" "),
      }),
    };
  },
  createParser: createPiParser,
};
