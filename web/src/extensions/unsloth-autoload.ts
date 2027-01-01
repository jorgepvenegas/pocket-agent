import type { AssistantMessage, TextContent, ThinkingContent } from "@earendil-works/pi-ai";
import type { MutableModels } from "@earendil-works/pi-ai/models";
import {
  defineExtension,
  GenerationTask,
  hook,
  type ConversationId,
  type Extension,
} from "@earendil-works/pi-durable";
import { refreshUnslothProvider } from "../models.ts";
import { ensureUnslothModelLoaded, UNSLOTH_PROVIDER } from "../unsloth.ts";
import { SbxSessionDoc } from "./sbx-context.ts";

export interface CreateUnslothAutoloadExtensionOptions {
  models: MutableModels;
  ensureLoadedFn?: typeof ensureUnslothModelLoaded;
  onStatus?: (sandboxName: string, conversationId: ConversationId, message: string | null) => void;
}

const GEMMA_CHANNEL_CLOSE = "<channel|>";
const GEMMA_CHANNEL_OPEN_RE = /<\|channel>(?:thought\r?\n?)?/g;

export function isGemma4ModelId(modelId: string | null | undefined): boolean {
  return typeof modelId === "string" && /gemma[-_ ]?4/i.test(modelId);
}

/**
 * Finds the last bare Gemma 4 `<channel|>` thought-closing marker in text (ignoring
 * occurrences quoted in inline backticks) and splits the text into thought vs visible answer.
 */
export function splitGemmaChannelLeak(text: string): { thinking: string; text: string } | null {
  if (!text || !text.includes(GEMMA_CHANNEL_CLOSE)) return null;

  let lastBareIdx = -1;
  let searchFrom = 0;
  while (searchFrom < text.length) {
    const idx = text.indexOf(GEMMA_CHANNEL_CLOSE, searchFrom);
    if (idx === -1) break;
    const before = idx > 0 ? text[idx - 1] : "";
    const after = text[idx + GEMMA_CHANNEL_CLOSE.length] ?? "";
    if (!(before === "`" && after === "`")) {
      lastBareIdx = idx;
    }
    searchFrom = idx + GEMMA_CHANNEL_CLOSE.length;
  }

  if (lastBareIdx === -1) return null;

  const rawThought = text
    .slice(0, lastBareIdx)
    .replace(GEMMA_CHANNEL_OPEN_RE, "")
    .replaceAll(GEMMA_CHANNEL_CLOSE, "")
    .trim();
  const rawAfter = text.slice(lastBareIdx + GEMMA_CHANNEL_CLOSE.length).trimStart();

  return { thinking: rawThought, text: rawAfter };
}

/**
 * Converts leaked Gemma 4 `<channel|>` reasoning text blocks into structured `thinking`
 * blocks before `pi-durable` persists the assistant entry or runs tool calls.
 */
export function normalizeGemma4AssistantMessage(message: AssistantMessage): boolean {
  if (
    message.provider !== UNSLOTH_PROVIDER ||
    !isGemma4ModelId(message.model) ||
    !Array.isArray(message.content)
  ) {
    return false;
  }

  let changed = false;
  const nextContent: AssistantMessage["content"] = [];

  for (const block of message.content) {
    if (block && typeof block === "object" && block.type === "text") {
      const split = splitGemmaChannelLeak((block as TextContent).text);
      if (split) {
        changed = true;
        if (split.thinking.length > 0) {
          const thinkingBlock: ThinkingContent = {
            type: "thinking",
            thinking: split.thinking,
            thinkingSignature: "reasoning_content",
          };
          nextContent.push(thinkingBlock);
        }
        if (split.text.length > 0) {
          nextContent.push({ ...block, text: split.text });
        }
        continue;
      }
    }
    nextContent.push(block);
  }

  if (changed) {
    message.content.splice(0, message.content.length, ...nextContent);
  }
  return changed;
}

function extractOpenAIMessageText(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const part of content) {
    if (part && typeof part === "object" && (part as { type?: unknown }).type === "text") {
      const text = (part as { text?: unknown }).text;
      if (typeof text === "string") parts.push(text);
    }
  }
  return parts.join("");
}

function stripGemmaChannelTokens(text: string): string {
  return text.replace(GEMMA_CHANNEL_OPEN_RE, "").replaceAll(GEMMA_CHANNEL_CLOSE, "").trim();
}

function mergeReasoningContent(existing: unknown, addition: string): string {
  const cleanAddition = addition.trim();
  const cleanExisting = typeof existing === "string" ? existing.trim() : "";
  if (!cleanAddition) return cleanExisting;
  if (!cleanExisting) return cleanAddition;
  if (cleanExisting.includes(cleanAddition)) return cleanExisting;
  return `${cleanExisting}\n\n${cleanAddition}`;
}

/**
 * Workaround for Gemma 4's `chat_template.jinja` multi-turn tool-calling bug:
 * When an assistant message carries BOTH `tool_calls` AND non-empty `content`, Gemma 4's
 * template renders `content` AFTER `<tool_response|>` and closes the turn with `<turn|>\n`,
 * while `add_generation_prompt` skips `<|turn>model\n` because `prev_message_type` is still
 * `'tool_response'`. That leaves the prompt ending on a closed turn, causing Gemma 4 to emit
 * an immediate 1-token empty stop (or raw malformed `<|tool_call>` text) instead of continuing.
 *
 * Moving any pre-tool assistant text into `reasoning_content` and setting `content: null`
 * keeps the text before `<|tool_call>` in `<|channel>thought\n...\n<channel|>` and leaves the
 * model turn open right after `<tool_response|>`.
 */
export function sanitizeGemma4ProviderPayload<T>(payload: T, modelId: string): T {
  if (!isGemma4ModelId(modelId) || !payload || typeof payload !== "object") {
    return payload;
  }

  const record = payload as Record<string, unknown>;
  if (!Array.isArray(record.messages)) {
    return payload;
  }

  let changed = false;
  const nextMessages = record.messages.map((rawMsg) => {
    if (!rawMsg || typeof rawMsg !== "object") return rawMsg;
    const msg = rawMsg as Record<string, unknown>;
    if (msg.role !== "assistant") return rawMsg;

    const hasToolCalls = Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0;
    const rawText = extractOpenAIMessageText(msg.content);

    if (hasToolCalls) {
      if (rawText.trim().length === 0) return rawMsg;
      const cleaned = stripGemmaChannelTokens(rawText);
      const nextMsg: Record<string, unknown> = {
        ...msg,
        content: null,
      };
      const mergedReasoning = mergeReasoningContent(msg.reasoning_content, cleaned);
      if (mergedReasoning) {
        nextMsg.reasoning_content = mergedReasoning;
      }
      changed = true;
      return nextMsg;
    }

    const split = splitGemmaChannelLeak(rawText);
    if (split) {
      const nextMsg: Record<string, unknown> = {
        ...msg,
        content: split.text.length > 0 ? split.text : null,
      };
      const mergedReasoning = mergeReasoningContent(msg.reasoning_content, split.thinking);
      if (mergedReasoning) {
        nextMsg.reasoning_content = mergedReasoning;
      }
      changed = true;
      return nextMsg;
    }

    return rawMsg;
  });

  if (!changed) return payload;
  return {
    ...record,
    messages: nextMessages,
  } as T;
}

export function createUnslothAutoloadExtension(
  opts: CreateUnslothAutoloadExtensionOptions
): Extension {
  const ensureLoaded = opts.ensureLoadedFn ?? ensureUnslothModelLoaded;

  return defineExtension({
    name: "sbx-unsloth-autoload",
    hooks: [
      hook(GenerationTask, {
        async beforeRequest(_request, api, context) {
          const agent = await api.agent(context);
          if (!agent.model || agent.model.provider !== UNSLOTH_PROVIDER) {
            return undefined;
          }

          const session = await api.snapshot(SbxSessionDoc, api.conversationId, context);
          const sandboxName = session?.sandboxName || "";
          const modelId = agent.model.modelId;

          try {
            const loaded = await ensureLoaded(modelId, {
              signal: context.abortSignal,
              onStatus: (message) => {
                if (sandboxName) {
                  opts.onStatus?.(sandboxName, api.conversationId, message);
                }
              },
            });
            if (loaded.models.length > 0) {
              refreshUnslothProvider(opts.models, loaded.models);
            }
          } finally {
            if (sandboxName) {
              opts.onStatus?.(sandboxName, api.conversationId, null);
            }
          }
          return undefined;
        },

        async beforeProviderRequest({ model, payload }, api, context) {
          if (model.provider !== UNSLOTH_PROVIDER || model.api !== "openai-completions") {
            return undefined;
          }

          let nextPayload = sanitizeGemma4ProviderPayload(payload, model.id);

          if (model.reasoning && nextPayload && typeof nextPayload === "object") {
            const agent = await api.agent(context);
            const rec = nextPayload as Record<string, unknown>;
            if (
              agent.thinkingLevel &&
              agent.thinkingLevel !== "off" &&
              rec.enable_thinking === undefined
            ) {
              nextPayload = {
                ...rec,
                enable_thinking: true,
              };
            }
          }

          return nextPayload === payload ? undefined : { payload: nextPayload };
        },

        afterResponse(message) {
          normalizeGemma4AssistantMessage(message);
        },
      }),
    ],
  });
}
