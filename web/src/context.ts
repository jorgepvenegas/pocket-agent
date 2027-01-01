import type { ContextUsage } from "./types.ts";
import { extractUnslothModelId, isUnslothModel } from "./unsloth.ts";

/** Matches pi's internal token estimator constants. */
export const CHARS_PER_TOKEN = 3.5;
export const ESTIMATED_IMAGE_CHARS = 4800;

export interface RawUsageData {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  reasoning?: number;
  totalTokens?: number;
  provider?: string;
  model?: string;
}

/**
 * Known model context windows (in tokens), matched against exact spec or bare model id.
 * DeepSeek values match pi's built-in registry (`pi --list-models`).
 */
const KNOWN_CONTEXT_WINDOWS: Array<{ pattern: RegExp; tokens: number }> = [
  { pattern: /^(?:deepseek\/)?deepseek-flash$/i, tokens: 1_000_000 },
  { pattern: /^(?:deepseek\/)?deepseek-v4(?:-pro)?(?:-\d+)?$/i, tokens: 1_000_000 },
  { pattern: /^(?:deepseek\/)?deepseek-(?:chat|reasoner|r1|v3)/i, tokens: 128_000 },
  { pattern: /(?:^|\/)gemini-(?:2|3|4)/i, tokens: 1_000_000 },
  { pattern: /(?:^|\/)claude-.*1m/i, tokens: 1_000_000 },
  { pattern: /(?:^|\/)claude-(?:3|4|opus|sonnet|haiku)/i, tokens: 200_000 },
  { pattern: /(?:^|\/)gpt-5/i, tokens: 400_000 },
  { pattern: /(?:^|\/)gpt-4\.1/i, tokens: 1_047_576 },
  { pattern: /(?:^|\/)gpt-4o/i, tokens: 128_000 },
  { pattern: /(?:^|\/)o(?:1|3|4)/i, tokens: 200_000 },
];

const unslothContextWindowCache = new Map<string, number>();

export function rememberUnslothContextWindows(
  models: Array<{ id: string; contextWindow?: number }>
): void {
  for (const m of models) {
    if (
      typeof m.id === "string" &&
      m.id.trim() &&
      typeof m.contextWindow === "number" &&
      m.contextWindow > 0
    ) {
      unslothContextWindowCache.set(m.id.trim(), Math.round(m.contextWindow));
    }
  }
}

export function resolveModelContextWindow(
  model: string | null | undefined,
  overrideWindow?: number | null
): number | null {
  if (typeof overrideWindow === "number" && Number.isFinite(overrideWindow) && overrideWindow > 0) {
    return Math.round(overrideWindow);
  }
  if (!model || typeof model !== "string" || !model.trim()) {
    return null;
  }
  const trimmed = model.trim();

  if (isUnslothModel(trimmed)) {
    const id = extractUnslothModelId(trimmed);
    const cached = unslothContextWindowCache.get(id);
    if (cached && cached > 0) return cached;
    // Default configured in buildPiModelsConfig / REMOTE_SYNC_PY
    return 131_072;
  }

  for (const entry of KNOWN_CONTEXT_WINDOWS) {
    if (entry.pattern.test(trimmed)) {
      return entry.tokens;
    }
  }

  // Also check bare model id after provider prefix (e.g. "openrouter/claude-sonnet-4")
  const slashIdx = trimmed.indexOf("/");
  if (slashIdx > 0) {
    const bare = trimmed.slice(slashIdx + 1);
    for (const entry of KNOWN_CONTEXT_WINDOWS) {
      if (entry.pattern.test(bare)) {
        return entry.tokens;
      }
    }
  }

  return null;
}

export function calculateContextTokensFromRaw(usage: RawUsageData): number {
  const total =
    typeof usage.totalTokens === "number" && Number.isFinite(usage.totalTokens)
      ? Math.max(0, Math.round(usage.totalTokens))
      : 0;
  if (total > 0) return total;
  const sum =
    Math.max(0, usage.input || 0) +
    Math.max(0, usage.output || 0) +
    Math.max(0, usage.cacheRead || 0) +
    Math.max(0, usage.cacheWrite || 0);
  return Math.round(sum);
}

export function estimateTokensFromText(text: string, imageCount = 0): number {
  const charCount = (text ? text.length : 0) + Math.max(0, imageCount) * ESTIMATED_IMAGE_CHARS;
  if (charCount <= 0) return 0;
  return Math.ceil(charCount / CHARS_PER_TOKEN);
}

export function buildContextUsage(input: {
  usedTokens: number;
  contextWindow: number | null;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  streamingTokens?: number;
  estimated?: boolean;
  compacting?: boolean;
  model?: string | null;
  updatedAt?: number;
}): ContextUsage {
  const usedTokens = Math.max(0, Math.round(input.usedTokens));
  const contextWindow =
    typeof input.contextWindow === "number" &&
    Number.isFinite(input.contextWindow) &&
    input.contextWindow > 0
      ? Math.round(input.contextWindow)
      : null;
  const availableTokens =
    contextWindow !== null ? Math.max(0, contextWindow - usedTokens) : null;
  const percentUsed =
    contextWindow !== null
      ? Math.round((usedTokens / contextWindow) * 1000) / 10
      : null;

  return {
    usedTokens,
    contextWindow,
    availableTokens,
    percentUsed,
    inputTokens: Math.max(0, Math.round(input.inputTokens ?? 0)),
    outputTokens: Math.max(0, Math.round(input.outputTokens ?? 0)),
    cacheReadTokens: Math.max(0, Math.round(input.cacheReadTokens ?? 0)),
    cacheWriteTokens: Math.max(0, Math.round(input.cacheWriteTokens ?? 0)),
    reasoningTokens: Math.max(0, Math.round(input.reasoningTokens ?? 0)),
    streamingTokens: Math.max(0, Math.round(input.streamingTokens ?? 0)),
    estimated: Boolean(input.estimated),
    compacting: Boolean(input.compacting),
    model: input.model ?? null,
    updatedAt: input.updatedAt ?? Date.now(),
  };
}

export function recalculateForModel(
  existing: ContextUsage | null,
  model: string | null | undefined,
  overrideWindow?: number | null
): ContextUsage {
  const contextWindow = resolveModelContextWindow(model, overrideWindow);
  if (!existing) {
    return buildContextUsage({
      usedTokens: 0,
      contextWindow,
      model: model ?? null,
      estimated: false,
      compacting: false,
    });
  }
  return buildContextUsage({
    ...existing,
    contextWindow,
    model: model ?? existing.model ?? null,
  });
}

/**
 * Extracts normalized RawUsageData from a pi usage JSON object if it contains non-zero tokens.
 */
export function extractRawUsage(
  raw: unknown,
  meta?: { provider?: unknown; model?: unknown }
): RawUsageData | null {
  if (!raw || typeof raw !== "object") return null;
  const u = raw as Record<string, unknown>;
  const num = (val: unknown): number =>
    typeof val === "number" && Number.isFinite(val) && val > 0 ? val : 0;

  const input = num(u.input) || num(u.inputTokens) || num(u.prompt_tokens);
  const output = num(u.output) || num(u.outputTokens) || num(u.completion_tokens);
  const cacheRead = num(u.cacheRead) || num(u.cache_read_input_tokens);
  const cacheWrite = num(u.cacheWrite) || num(u.cache_creation_input_tokens);
  const reasoning = num(u.reasoning) || num(u.reasoningTokens);
  const totalTokens = num(u.totalTokens) || num(u.total_tokens);

  const computedTotal = totalTokens || input + output + cacheRead + cacheWrite;
  if (computedTotal <= 0) return null;

  return {
    input,
    output,
    cacheRead,
    cacheWrite,
    ...(reasoning > 0 ? { reasoning } : {}),
    totalTokens: computedTotal,
    ...(typeof meta?.provider === "string" && meta.provider ? { provider: meta.provider } : {}),
    ...(typeof meta?.model === "string" && meta.model ? { model: meta.model } : {}),
  };
}

/**
 * Attempts to recover the most recent exact usage from stored pi stdout NDJSON log lines.
 */
export function extractLatestUsageFromLogs(
  logLines: Array<{ stream: string; line: string; created_at?: number }>,
  fallbackModel: string | null | undefined
): ContextUsage | null {
  for (let i = logLines.length - 1; i >= 0; i--) {
    const entry = logLines[i];
    if (entry.stream !== "stdout") continue;
    const trimmed = entry.line.trim();
    if (!trimmed.startsWith("{") || !trimmed.includes('"usage"')) continue;
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      let msg: Record<string, unknown> | null = null;
      if (obj.type === "message_end" || obj.type === "turn_end") {
        if (obj.message && typeof obj.message === "object") {
          msg = obj.message as Record<string, unknown>;
        }
      }
      if (!msg || msg.role !== "assistant") continue;
      if (msg.stopReason === "error" || msg.stopReason === "aborted") continue;

      const raw = extractRawUsage(msg.usage, {
        provider: msg.provider,
        model: msg.model,
      });
      if (!raw) continue;

      const effectiveModel =
        fallbackModel ||
        (raw.provider && raw.model ? `${raw.provider}/${raw.model}` : raw.model) ||
        null;
      const usedTokens = calculateContextTokensFromRaw(raw);
      return buildContextUsage({
        usedTokens,
        contextWindow: resolveModelContextWindow(effectiveModel),
        inputTokens: raw.input,
        outputTokens: raw.output,
        cacheReadTokens: raw.cacheRead,
        cacheWriteTokens: raw.cacheWrite,
        reasoningTokens: raw.reasoning ?? 0,
        streamingTokens: 0,
        estimated: false,
        compacting: false,
        model: effectiveModel,
        updatedAt: entry.created_at ?? Date.now(),
      });
    } catch {
      // ignore truncated/invalid log line
    }
  }
  return null;
}
