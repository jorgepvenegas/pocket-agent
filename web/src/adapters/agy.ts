import {
  buildRemoteWrapper,
  shellQuote,
  type AgentAdapter,
  type LineParser,
  type NormalizedEvent,
} from "./types.ts";

export const agyAdapter: AgentAdapter = {
  name: "agy",
  defaultModel: null,
  buildCommand({ sessionId, model, workingDir, runId }) {
    const args = [
      "agy",
      "--dangerously-skip-permissions",
      "--output-format",
      "stream-json",
    ];
    if (sessionId) {
      args.push(`--conversation=${shellQuote(sessionId)}`);
    }
    if (model?.trim()) {
      args.push(`--model=${shellQuote(model.trim())}`);
    }
    args.push('-p="$PROMPT"');
    return {
      sessionId: sessionId || undefined,
      remoteScript: buildRemoteWrapper({
        workingDir,
        runId,
        commandLine: args.join(" "),
      }),
    };
  },
  createParser(): LineParser {
    const startedTools = new Set<string>();
    let sawTextDelta = false;
    let conversationId: string | undefined;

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

        const eventName = obj.event;
        const events: NormalizedEvent[] = [];

        if (eventName === "init") {
          if (typeof obj.conversation_id === "string" && obj.conversation_id) {
            conversationId = obj.conversation_id;
            events.push({ type: "session", sessionId: conversationId });
          }
          return events;
        }

        if (eventName === "step_update" && obj.step_update && typeof obj.step_update === "object") {
          const su = obj.step_update as Record<string, unknown>;
          if (typeof su.conversation_id === "string" && su.conversation_id && !conversationId) {
            conversationId = su.conversation_id;
            events.push({ type: "session", sessionId: conversationId });
          }

          const stepType = su.step_type;
          const state = su.state;
          const stepIndex = su.step_index;

          if (stepType === "agent_response") {
            if (typeof su.thinking_delta === "string" && su.thinking_delta.length > 0) {
              events.push({ type: "thinking_delta", delta: su.thinking_delta });
            }
            if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
              sawTextDelta = true;
              events.push({ type: "text_delta", delta: su.text_delta });
            }
            return events;
          }

          if (stepType === "tool") {
            const toolInfo = (su.tool_info ?? {}) as Record<string, unknown>;
            const toolId = `agy-step-${String(stepIndex ?? crypto.randomUUID())}`;
            const toolName =
              typeof su.tool_name === "string"
                ? su.tool_name
                : typeof toolInfo.name === "string"
                  ? toolInfo.name
                  : "tool";
            const args = toolInfo.parameters ?? {};

            if (!startedTools.has(toolId)) {
              startedTools.add(toolId);
              events.push({ type: "tool_start", id: toolId, name: toolName, args });
            }

            if (state === "DONE" || state === "ERROR" || state === "CANCELED") {
              const output =
                typeof toolInfo.output === "string"
                  ? toolInfo.output
                  : typeof toolInfo.error === "string"
                    ? toolInfo.error
                    : "";
              const durationMs =
                typeof su.duration_seconds === "number"
                  ? Math.round(su.duration_seconds * 1000)
                  : undefined;
              events.push({
                type: "tool_end",
                id: toolId,
                name: toolName,
                output,
                isError: state === "ERROR" || Boolean(toolInfo.error),
                durationMs,
              });
            }
            return events;
          }
          return events;
        }

        if (eventName === "result" && obj.result && typeof obj.result === "object") {
          const res = obj.result as Record<string, unknown>;
          const cid = typeof res.conversation_id === "string" ? res.conversation_id : conversationId;
          if (cid && cid !== conversationId) {
            conversationId = cid;
            events.push({ type: "session", sessionId: cid });
          }
          const status = typeof res.status === "string" ? res.status.toUpperCase() : "SUCCESS";
          if (status !== "SUCCESS") {
            const errMsg =
              typeof res.error === "string"
                ? res.error
                : typeof res.response === "string" && res.response
                  ? res.response
                  : `agy finished with status ${status}`;
            events.push({ type: "error", message: errMsg });
          } else {
            events.push({
              type: "done",
              sessionId: cid,
              finalText:
                !sawTextDelta && typeof res.response === "string" ? res.response : undefined,
            });
          }
          return events;
        }

        if (eventName === "error") {
          const msg =
            typeof obj.error === "string"
              ? obj.error
              : typeof obj.message === "string"
                ? obj.message
                : "agy error";
          events.push({ type: "error", message: msg });
          return events;
        }

        return events;
      },
    };
  },
};
