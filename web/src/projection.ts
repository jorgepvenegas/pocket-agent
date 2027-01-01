import type {
  AssistantMessage,
  ImageContent,
  TextContent,
  ThinkingContent,
  ToolCall,
  ToolResultMessage,
  UserMessage,
} from "@earendil-works/pi-ai";
import {
  AssistantEntry,
  CompactionEntry,
  ResetEntry,
  ToolResultEntry,
  UserEntry,
  type AgentState,
  type ConversationView,
  type EntryRecord,
  type InboxState,
  type LiveState,
} from "@earendil-works/pi-durable";
import { projectUsageFromDurable } from "./context.ts";
import type { MediaStore } from "./media.ts";
import { formatModelRef } from "./models.ts";
import type {
  ChatItem,
  CompactionStatusInfo,
  DurableViewSnapshot,
  ImageAttachment,
  QueuedInputItem,
  RetryStatusInfo,
  RunFailureInfo,
  ToolCallItem,
} from "./types.ts";

export interface ProjectEntriesOptions {
  sandboxName: string;
  media: MediaStore;
}

export interface ProjectConversationViewOptions extends ProjectEntriesOptions {
  fallbackModel?: string | null;
  modelContextWindow?: number | null;
  transientStatusMessage?: string | null;
}

function extractTextAndImages(
  content: string | readonly (TextContent | ImageContent)[] | undefined,
  opts: { sandboxName: string; media: MediaStore; keyPrefix: string }
): { text: string; images: ImageAttachment[] } {
  if (typeof content === "string") {
    return { text: content, images: [] };
  }
  if (!Array.isArray(content)) {
    return { text: "", images: [] };
  }
  const textParts: string[] = [];
  const images: ImageAttachment[] = [];
  let imgIdx = 0;

  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      textParts.push(block.text);
    } else if (block.type === "image" && typeof block.data === "string" && block.data.length > 0) {
      try {
        const saved = opts.media.saveBase64({
          sandboxName: opts.sandboxName,
          data: block.data,
          mimeType: block.mimeType,
          deterministicKey: `${opts.keyPrefix}-img-${imgIdx}`,
        });
        images.push(saved);
      } catch {
        // Ignore unrenderable image block
      }
      imgIdx++;
    }
  }

  return { text: textParts.join("\n"), images };
}

function previewUserContent(content: unknown): string {
  if (typeof content === "string") {
    return content.replace(/\s+/g, " ").trim().slice(0, 160);
  }
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  let imageCount = 0;
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    const rec = block as Record<string, unknown>;
    if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
      parts.push(rec.text.trim());
    } else if (rec.type === "image") {
      imageCount++;
    }
  }
  const joined = parts.join(" ").replace(/\s+/g, " ").trim();
  if (joined) {
    return imageCount > 0 ? `[${imageCount} image${imageCount > 1 ? "s" : ""}] ${joined}`.slice(0, 160) : joined.slice(0, 160);
  }
  return imageCount > 0 ? `[${imageCount} image${imageCount > 1 ? "s" : ""}]` : "";
}

function projectAssistantMessage(
  msg: AssistantMessage,
  meta: { id: string; entryId?: number; status: ChatItem["status"] }
): ChatItem {
  const textParts: string[] = [];
  const thinkingParts: string[] = [];
  const toolCalls: ToolCallItem[] = [];

  if (Array.isArray(msg.content)) {
    for (const block of msg.content) {
      if (!block || typeof block !== "object") continue;
      if (block.type === "text") {
        const tb = block as TextContent;
        if (typeof tb.text === "string" && tb.text.length > 0) {
          textParts.push(tb.text);
        }
      } else if (block.type === "thinking") {
        const th = block as ThinkingContent;
        if (typeof th.thinking === "string" && th.thinking.length > 0) {
          thinkingParts.push(th.thinking);
        }
      } else if (block.type === "toolCall") {
        const tc = block as ToolCall;
        toolCalls.push({
          id: tc.id,
          name: tc.name,
          args: tc.arguments ?? {},
          output: "",
          status: meta.status === "streaming" ? "running" : "done",
        });
      }
    }
  }

  const modelSpec =
    msg.provider && msg.model
      ? `${msg.provider}/${msg.model}`
      : msg.model || null;
  const ts = typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : Date.now();

  return {
    id: meta.id,
    ...(meta.entryId !== undefined ? { entryId: meta.entryId } : {}),
    role: "assistant",
    model: modelSpec,
    content: textParts.join(""),
    thinking: thinkingParts.join(""),
    tool_calls: toolCalls,
    images: [],
    status: meta.status,
    error: typeof msg.errorMessage === "string" && msg.errorMessage ? msg.errorMessage : null,
    stopReason: msg.stopReason,
    created_at: ts,
    updated_at: ts,
  };
}

/**
 * Projects committed transcript entries into renderable ChatItems, pairing ToolResultEntry
 * records onto their originating AssistantEntry tool calls.
 */
export function projectEntries(
  entries: readonly EntryRecord[],
  opts: ProjectEntriesOptions
): {
  items: ChatItem[];
  toolCallIndex: Map<string, { item: ChatItem; tool: ToolCallItem }>;
} {
  const items: ChatItem[] = [];
  const toolCallIndex = new Map<string, { item: ChatItem; tool: ToolCallItem }>();

  for (const entry of entries) {
    if (UserEntry.is(entry)) {
      const msg = entry.model?.[0] as UserMessage | undefined;
      if (!msg) continue;
      const { text, images } = extractTextAndImages(msg.content, {
        sandboxName: opts.sandboxName,
        media: opts.media,
        keyPrefix: `e-${entry.id}`,
      });
      const ts = typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : Date.now();
      items.push({
        id: `entry-${entry.id}`,
        entryId: entry.id,
        role: "user",
        model: null,
        content: text,
        thinking: "",
        tool_calls: [],
        images,
        status: "done",
        error: null,
        created_at: ts,
        updated_at: ts,
      });
      continue;
    }

    if (AssistantEntry.is(entry)) {
      const msg = entry.model?.[0] as AssistantMessage | undefined;
      if (!msg) continue;
      const status: ChatItem["status"] =
        msg.stopReason === "error"
          ? "error"
          : msg.stopReason === "aborted"
            ? "cancelled"
            : "done";
      const item = projectAssistantMessage(msg, {
        id: `entry-${entry.id}`,
        entryId: entry.id,
        status,
      });
      for (const tool of item.tool_calls) {
        toolCallIndex.set(tool.id, { item, tool });
      }
      items.push(item);
      continue;
    }

    if (ToolResultEntry.is(entry)) {
      const msg = entry.model?.[0] as ToolResultMessage | undefined;
      if (!msg) continue;
      const { text, images } = extractTextAndImages(msg.content, {
        sandboxName: opts.sandboxName,
        media: opts.media,
        keyPrefix: `e-${entry.id}`,
      });
      const diagnostics = Array.isArray(entry.data?.diagnostics) ? entry.data.diagnostics : undefined;
      const rawDetails =
        msg.details && typeof msg.details === "object" && !Array.isArray(msg.details)
          ? (msg.details as Record<string, unknown>)
          : undefined;
      const match = toolCallIndex.get(msg.toolCallId);
      if (match) {
        match.tool.output = text;
        match.tool.status = msg.isError ? "error" : "done";
        match.tool.slotStatus = "done";
        if (typeof msg.durationMs === "number") {
          match.tool.durationMs = msg.durationMs;
        }
        if (rawDetails) {
          match.tool.details = rawDetails;
        }
        if (images.length > 0) {
          match.tool.images = images;
          const existingUrls = new Set(match.item.images.map((i) => i.url));
          for (const img of images) {
            if (!existingUrls.has(img.url)) {
              match.item.images.push(img);
              existingUrls.add(img.url);
            }
          }
        }
        if (diagnostics && diagnostics.length > 0) {
          match.tool.diagnostics = diagnostics;
        }
        if (typeof msg.timestamp === "number" && msg.timestamp > match.item.updated_at) {
          match.item.updated_at = msg.timestamp;
        }
      }
      continue;
    }

    if (CompactionEntry.is(entry)) {
      const msg = entry.model?.[0] as UserMessage | undefined;
      const { text } = extractTextAndImages(msg?.content, {
        sandboxName: opts.sandboxName,
        media: opts.media,
        keyPrefix: `e-${entry.id}`,
      });
      const ts =
        msg && typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : Date.now();
      items.push({
        id: `entry-${entry.id}`,
        entryId: entry.id,
        role: "compaction",
        model: null,
        content: text,
        thinking: "",
        tool_calls: [],
        images: [],
        status: "done",
        error: null,
        compactionReason: entry.data?.reason,
        created_at: ts,
        updated_at: ts,
      });
      continue;
    }

    if (ResetEntry.is(entry)) {
      const msg = entry.model?.[0] as UserMessage | undefined;
      const { text } = extractTextAndImages(msg?.content, {
        sandboxName: opts.sandboxName,
        media: opts.media,
        keyPrefix: `e-${entry.id}`,
      });
      const ts =
        msg && typeof msg.timestamp === "number" && msg.timestamp > 0 ? msg.timestamp : Date.now();
      items.push({
        id: `entry-${entry.id}`,
        entryId: entry.id,
        role: "reset",
        model: null,
        content: text,
        thinking: "",
        tool_calls: [],
        images: [],
        status: "done",
        error: null,
        created_at: ts,
        updated_at: ts,
      });
      continue;
    }
  }

  return { items, toolCallIndex };
}

export function extractLatestPreviewFromView(view: ConversationView): string | null {
  for (let i = view.entries.length - 1; i >= 0; i--) {
    const entry = view.entries[i];
    if (AssistantEntry.is(entry)) {
      const msg = entry.model?.[0] as AssistantMessage | undefined;
      if (!msg || !Array.isArray(msg.content)) continue;
      const text = msg.content
        .filter((b): b is TextContent => b.type === "text" && typeof b.text === "string")
        .map((b) => b.text)
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (text) return text.slice(0, 140);
    } else if (UserEntry.is(entry)) {
      const msg = entry.model?.[0] as UserMessage | undefined;
      const preview = previewUserContent(msg?.content);
      if (preview) return preview.slice(0, 140);
    }
  }
  return null;
}

function computeCanContinue(
  busy: boolean,
  live: LiveState | undefined,
  queue: readonly QueuedInputItem[],
  entries: readonly EntryRecord[]
): boolean {
  if (busy) return false;
  if (!live?.runFailure) return false;
  const reason = live.runFailure.reason;
  if (reason === "nothing_to_answer" || reason === "reset") {
    return false;
  }
  if (queue.length > 0) return true;

  // Check if active context ends with something the model owes an answer to
  for (let i = entries.length - 1; i >= 0; i--) {
    const entry = entries[i];
    if (entry.kind === "pi.system") continue;
    if (entry.kind === "pi.user" || entry.kind === "pi.toolResult") {
      return true;
    }
    if (entry.kind === "pi.assistant") {
      const msg = entry.model?.[0] as AssistantMessage | undefined;
      if (!msg) return true;
      if (msg.stopReason === "error" || msg.stopReason === "aborted") {
        // Error/aborted assistant entry is excluded from model context, so previous user/toolResult is still open
        continue;
      }
      if (msg.stopReason === "toolUse") return true;
      return false;
    }
    if (entry.kind === "pi.reset") {
      return Boolean(entry.model && entry.model.length > 0);
    }
    if (entry.kind === "pi.compaction") {
      return true;
    }
  }
  return false;
}

export function projectConversationView(
  view: ConversationView,
  opts: ProjectConversationViewOptions
): DurableViewSnapshot {
  const live = view.docs["pi.live"] as LiveState | undefined;
  const inbox = view.docs["pi.inbox"] as InboxState | undefined;
  const agentDoc = view.docs["pi.agent"] as AgentState | undefined;

  const model = formatModelRef(agentDoc?.model) ?? opts.fallbackModel ?? null;
  const thinkingLevel = agentDoc?.thinkingLevel ?? null;
  const busy = Boolean(live?.run);

  const { items, toolCallIndex } = projectEntries(view.entries, {
    sandboxName: opts.sandboxName,
    media: opts.media,
  });

  // Overlay live running tool slots onto committed assistant tool calls
  if (live?.tools && Array.isArray(live.tools)) {
    for (const slot of live.tools) {
      const match = toolCallIndex.get(slot.callId);
      if (!match) continue;
      match.tool.slotStatus = slot.status;
      if (slot.status !== "done") {
        match.tool.status = "running";
        if (typeof slot.output === "string" && slot.output.length > 0) {
          match.tool.output = slot.output;
        }
      }
      if (Array.isArray(slot.diagnostics) && slot.diagnostics.length > 0) {
        match.tool.diagnostics = slot.diagnostics;
      }
      if (slot.details && typeof slot.details === "object" && !Array.isArray(slot.details)) {
        match.tool.details = slot.details as Record<string, unknown>;
      }
    }
  }

  // Overlay live in-flight assistant partial message
  const partialMsg = live?.generation?.message as AssistantMessage | undefined;
  if (busy && partialMsg && partialMsg.role === "assistant") {
    const liveItem = projectAssistantMessage(partialMsg, {
      id: "live-generation",
      status: "streaming",
    });
    if (!liveItem.model && model) {
      liveItem.model = model;
    }
    items.push(liveItem);
  }

  // Queued inbox inputs (steers & follow-ups)
  const queue: QueuedInputItem[] = [];
  if (inbox?.items && Array.isArray(inbox.items)) {
    for (const item of inbox.items) {
      if (item.mode === "steer" || item.mode === "followUp") {
        queue.push({
          id: item.id,
          mode: item.mode,
          preview: previewUserContent(item.content),
        });
      }
    }
  }

  // Retry status
  const retry: RetryStatusInfo | null = live?.generation?.retry
    ? {
        attempt: live.generation.attempt,
        from: live.generation.retry.from,
        at: live.generation.retry.at,
        error: live.generation.retry.error,
      }
    : null;

  // Compactions
  const compactions: CompactionStatusInfo[] = (live?.compactions ?? []).map((c) => ({
    trigger: c.trigger,
    blocking: c.blocking,
    attempt: c.attempt,
    ...(c.retry ? { retry: { ...c.retry } } : {}),
  }));
  const compacting = compactions.length > 0;
  const compactionFailure = live?.compactionFailure?.error ?? null;

  // Run failure & continuability
  const canContinue = computeCanContinue(busy, live, queue, view.entries);
  const runFailure: RunFailureInfo | null = live?.runFailure
    ? {
        reason: live.runFailure.reason,
        ...(live.runFailure.detail ? { detail: live.runFailure.detail } : {}),
        canContinue,
      }
    : null;

  // Context usage + cumulative cost
  const { contextUsage, totalCostUsd } = projectUsageFromDurable(
    view,
    model,
    opts.modelContextWindow
  );

  // Human-readable status banner message
  let statusMessage = opts.transientStatusMessage ?? null;
  if (!statusMessage) {
    if (retry) {
      const secs = Math.max(1, Math.ceil((retry.at - Date.now()) / 1000));
      statusMessage = `Retrying in ${secs}s (attempt ${retry.attempt}): ${retry.error}`;
    } else if (compacting) {
      statusMessage = "Compacting conversation context…";
    }
  }

  return {
    sessionId: view.conversation.id,
    busy,
    statusMessage,
    model,
    thinkingLevel,
    contextUsage,
    totalCostUsd,
    queue,
    retry,
    compacting,
    compactions,
    compactionFailure,
    runFailure,
    canContinue,
    hasEarlier: view.before !== undefined,
    beforeEntryId: view.before ?? null,
    messages: items,
  };
}
