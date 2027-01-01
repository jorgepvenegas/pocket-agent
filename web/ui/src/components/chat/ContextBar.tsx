import { ChevronDown } from "lucide-solid";
import { Show, createMemo } from "solid-js";
import { Button } from "~/components/ui/button";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "~/components/ui/collapsible";
import { cn } from "~/lib/cn";
import {
  formatCostUsd,
  formatTokensCompact,
  formatTokensFull,
} from "~/lib/format";
import {
  activeSession,
  appState,
  chatState,
  openResetDialog,
  toggleContextDetails,
  triggerCompactSession,
} from "~/state/app-store";

type ContextLevel = "ok" | "warn" | "danger" | "compacting";

export function ContextBar() {
  const metrics = createMemo(() => {
    const ctx = chatState.contextUsage;
    if (!ctx) return null;

    const compacting = Boolean(chatState.compacting || ctx.compacting);
    const used = Math.max(0, Number(ctx.usedTokens) || 0);
    const win =
      typeof ctx.contextWindow === "number" && ctx.contextWindow > 0
        ? ctx.contextWindow
        : null;
    const avail = win !== null ? Math.max(0, win - used) : null;
    const rawPct = win !== null ? (used / win) * 100 : null;
    const clampedPct =
      rawPct !== null ? Math.min(100, Math.max(0, rawPct)) : 0;

    let level: ContextLevel = "ok";
    if (compacting) {
      level = "compacting";
    } else if (rawPct !== null && rawPct >= 85) {
      level = "danger";
    } else if (rawPct !== null && rawPct >= 65) {
      level = "warn";
    }

    const prefix = ctx.estimated && used > 0 ? "~" : "";
    const usedText =
      win !== null
        ? `${prefix}${formatTokensCompact(used)} / ${formatTokensCompact(win)}`
        : `${prefix}${formatTokensCompact(used)} used`;
    const availText =
      avail !== null ? `${formatTokensCompact(avail)} free` : "window unknown";
    const pctLabel = compacting
      ? "…"
      : rawPct === null
        ? "—"
        : rawPct > 0 && rawPct < 1
          ? "<1%"
          : `${Math.round(rawPct)}%`;

    const cacheTok = Math.max(0, Number(ctx.cacheReadTokens) || 0);
    const inputTok =
      Math.max(0, Number(ctx.inputTokens) || 0) +
      Math.max(0, Number(ctx.cacheWriteTokens) || 0);
    const outputTok = Math.max(0, Number(ctx.outputTokens) || 0);
    const reasonTok = Math.max(0, Number(ctx.reasoningTokens) || 0);
    const streamTok = Math.max(0, Number(ctx.streamingTokens) || 0);

    let cachePct = "0%";
    let inputPct = "0%";
    let outputPct = "0%";
    let streamPct = "0%";

    if (compacting) {
      inputPct = "100%";
    } else if (win !== null && used > 0) {
      const knownSum = cacheTok + inputTok + outputTok + streamTok;
      const visualPct = Math.max(clampedPct, 0.8);
      if (knownSum > 0) {
        cachePct = `${((cacheTok / knownSum) * visualPct).toFixed(2)}%`;
        inputPct = `${((inputTok / knownSum) * visualPct).toFixed(2)}%`;
        outputPct = `${((outputTok / knownSum) * visualPct).toFixed(2)}%`;
        streamPct = `${((streamTok / knownSum) * visualPct).toFixed(2)}%`;
      } else {
        inputPct = `${visualPct.toFixed(2)}%`;
      }
    }

    const freePct = rawPct !== null ? Math.max(0, 100 - rawPct).toFixed(1) : null;
    const usedPctStr = rawPct !== null ? `${rawPct.toFixed(1)}%` : "—";
    const costLabel = formatCostUsd(chatState.totalCostUsd || ctx.totalCostUsd);

    let statusNote = "Exact usage from latest model step.";
    let noteTone: "default" | "warn" | "danger" = "default";
    if (compacting) {
      statusNote = "Compacting older turns to free up context space…";
      noteTone = "warn";
    } else if (rawPct !== null && rawPct >= 85) {
      statusNote = "Near context limit — pi-durable will auto-compact soon.";
      noteTone = "danger";
    } else if (rawPct !== null && rawPct >= 65) {
      statusNote =
        "Over 65% used — you can compact anytime or let pi-durable auto-compact.";
      noteTone = "warn";
    } else if (win === null) {
      statusNote = "Context window limit unknown for this model.";
    } else if (ctx.estimated && used > 0) {
      statusNote =
        "Live estimate while streaming; snaps to exact provider usage each step.";
    }

    const modelLabel =
      ctx.model ||
      activeSession()?.model ||
      appState.currentSandbox?.model ||
      "default";
    const shortModelLabel = modelLabel.split("/").pop() || modelLabel;

    return {
      ctx,
      compacting,
      used,
      win,
      avail,
      rawPct,
      clampedPct,
      level,
      prefix,
      usedText,
      availText,
      pctLabel,
      cacheTok,
      inputTok,
      outputTok,
      reasonTok,
      streamTok,
      cachePct,
      inputPct,
      outputPct,
      streamPct,
      freePct,
      usedPctStr,
      costLabel,
      statusNote,
      noteTone,
      modelLabel,
      shortModelLabel,
    };
  });

  return (
    <Show when={metrics()}>
      {(m) => (
        <Collapsible
          open={chatState.contextExpanded}
          onOpenChange={() => toggleContextDetails()}
          data-level={m().level}
          class="z-[9] shrink-0 border-b border-border bg-[#0f1522]/94"
          aria-label="Context window usage"
        >
          <CollapsibleTrigger class="flex w-full flex-col gap-[5px] px-3 pb-2 pt-[7px] text-left transition-colors active:bg-secondary">
            <div class="flex items-center justify-between gap-2.5 text-[11.5px] leading-tight">
              <span class="flex min-w-0 items-center gap-1.5">
                <span
                  class={cn(
                    "text-[10.5px] font-bold uppercase tracking-[0.02em]",
                    m().level === "compacting"
                      ? "text-status-amber"
                      : "text-muted-foreground",
                  )}
                >
                  {m().compacting ? "Compacting" : "Context"}
                </span>
                <span class="truncate font-mono font-semibold text-foreground">
                  {m().usedText}
                </span>
              </span>

              <span class="flex shrink-0 items-center gap-1.5">
                <span
                  class={cn(
                    "font-mono",
                    m().level === "warn" && "text-[#fde68a]",
                    m().level === "danger" && "text-[#fecaca]",
                    (m().level === "ok" || m().level === "compacting") &&
                      "text-muted-foreground",
                  )}
                >
                  {m().availText}
                </span>
                <span
                  class={cn(
                    "rounded-full border px-1.5 py-px font-mono text-[11px] font-bold",
                    m().level === "ok" &&
                      "border-accent/25 bg-accent/12 text-accent",
                    (m().level === "warn" || m().level === "compacting") &&
                      "border-status-amber/35 bg-status-amber/15 text-status-amber",
                    m().level === "danger" &&
                      "border-status-red/36 bg-status-red/16 text-status-red",
                  )}
                >
                  {m().pctLabel}
                </span>
                <ChevronDown
                  class={cn(
                    "size-3.5 text-muted-foreground transition-transform duration-150",
                    chatState.contextExpanded && "rotate-180",
                  )}
                  aria-hidden="true"
                />
              </span>
            </div>

            <div
              class="flex h-[5px] w-full items-stretch overflow-hidden rounded-full border border-border/80 bg-secondary"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={Math.round(m().clampedPct)}
            >
              <div
                class={cn(
                  "h-full transition-[width] duration-300 ease-out",
                  m().level === "warn"
                    ? "bg-[#eab308]"
                    : m().level === "danger"
                      ? "bg-[#fb7185]"
                      : "bg-[#2dd4bf]",
                )}
                style={{ width: m().cachePct }}
              />
              <div
                class={cn(
                  "h-full transition-[width] duration-300 ease-out",
                  m().level === "compacting"
                    ? "animate-progress-shimmer bg-[linear-gradient(90deg,var(--primary),var(--status-amber),var(--accent))] bg-[length:200%_100%]"
                    : m().level === "warn"
                      ? "bg-status-amber"
                      : m().level === "danger"
                        ? "bg-status-red"
                        : "bg-accent",
                )}
                style={{ width: m().inputPct }}
              />
              <div
                class={cn(
                  "h-full transition-[width] duration-300 ease-out",
                  m().level === "warn"
                    ? "bg-status-amber"
                    : m().level === "danger"
                      ? "bg-status-red"
                      : "bg-[#818cf8]",
                )}
                style={{ width: m().outputPct }}
              />
              <div
                class="h-full animate-pulse-dot bg-status-amber transition-[width] duration-300 ease-out"
                style={{ width: m().streamPct }}
              />
            </div>
          </CollapsibleTrigger>

          <CollapsibleContent class="flex flex-col gap-[9px] border-t border-border/85 bg-[#0c111d] px-3 pb-3 pt-2.5">
            {/* 3-card stat grid */}
            <div class="grid grid-cols-3 gap-2">
              <div class="flex min-w-0 flex-col gap-0.5 rounded-[10px] border border-border bg-card px-[9px] py-[7px]">
                <span class="text-[10.5px] font-semibold uppercase tracking-[0.03em] text-muted-foreground">
                  Used
                </span>
                <span class="font-mono text-[13.5px] font-bold text-foreground">
                  {m().prefix}
                  {formatTokensFull(m().used)}
                </span>
                <span class="text-[11px] text-muted-foreground">
                  {m().usedPctStr}
                  {m().ctx.estimated && m().used > 0 ? " · live" : ""}
                </span>
              </div>

              <div class="flex min-w-0 flex-col gap-0.5 rounded-[10px] border border-border bg-card px-[9px] py-[7px]">
                <span class="text-[10.5px] font-semibold uppercase tracking-[0.03em] text-muted-foreground">
                  Available
                </span>
                <span
                  class={cn(
                    "font-mono text-[13.5px] font-bold",
                    m().level === "warn"
                      ? "text-status-amber"
                      : m().level === "danger"
                        ? "text-status-red"
                        : "text-status-green",
                  )}
                >
                  {m().avail !== null ? formatTokensFull(m().avail) : "—"}
                </span>
                <span class="text-[11px] text-muted-foreground">
                  {m().freePct !== null ? `${m().freePct}% free` : "unknown"}
                </span>
              </div>

              <div class="flex min-w-0 flex-col gap-0.5 rounded-[10px] border border-border bg-card px-[9px] py-[7px]">
                <span class="text-[10.5px] font-semibold uppercase tracking-[0.03em] text-muted-foreground">
                  Window
                </span>
                <span class="font-mono text-[13.5px] font-bold text-foreground">
                  {m().win !== null ? formatTokensCompact(m().win) : "—"}
                </span>
                <span
                  class="truncate text-[11px] text-muted-foreground"
                  title={m().modelLabel}
                >
                  {m().shortModelLabel}
                </span>
              </div>
            </div>

            {/* Legend & cumulative cost */}
            <div class="flex flex-wrap items-center gap-x-3.5 gap-y-2 text-[11.5px] text-muted-foreground">
              <Show when={m().cacheTok > 0}>
                <span class="inline-flex items-center gap-[5px] font-mono">
                  <span class="size-[7px] shrink-0 rounded-full bg-[#2dd4bf]" />
                  Cached {formatTokensFull(m().cacheTok)}
                </span>
              </Show>
              <Show
                when={
                  m().inputTok > 0 ||
                  (m().cacheTok === 0 &&
                    m().outputTok === 0 &&
                    m().streamTok === 0)
                }
              >
                <span class="inline-flex items-center gap-[5px] font-mono">
                  <span class="size-[7px] shrink-0 rounded-full bg-accent" />
                  Input {formatTokensFull(m().inputTok)}
                </span>
              </Show>
              <Show when={m().outputTok > 0}>
                <span class="inline-flex items-center gap-[5px] font-mono">
                  <span class="size-[7px] shrink-0 rounded-full bg-[#818cf8]" />
                  Output {formatTokensFull(m().outputTok)}
                  {m().reasonTok > 0
                    ? ` (${formatTokensFull(m().reasonTok)} thinking)`
                    : ""}
                </span>
              </Show>
              <Show when={m().streamTok > 0}>
                <span class="inline-flex items-center gap-[5px] font-mono">
                  <span class="size-[7px] shrink-0 rounded-full bg-status-amber" />
                  Live +~{formatTokensFull(m().streamTok)}
                </span>
              </Show>
              <Show when={m().costLabel}>
                <span
                  class="rounded-full border border-status-green/28 bg-status-green/10 px-[7px] py-0.5 font-mono text-[11.5px] text-status-green"
                  title="Cumulative thread cost"
                >
                  {m().costLabel}
                </span>
              </Show>
            </div>

            {/* Action buttons */}
            <div class="flex flex-wrap items-center gap-2">
              <Button
                type="button"
                variant="secondary"
                size="xs"
                class="min-w-[120px] flex-1"
                disabled={m().compacting}
                onClick={() => void triggerCompactSession()}
              >
                {m().compacting ? "Compacting…" : "Compact Context"}
              </Button>
              <Button
                type="button"
                variant="secondary"
                size="xs"
                class="min-w-[120px] flex-1"
                onClick={openResetDialog}
              >
                Reset Context
              </Button>
            </div>

            {/* Status note */}
            <div
              class={cn(
                "text-[11.5px]",
                m().noteTone === "warn" && "text-[#fde68a]",
                m().noteTone === "danger" && "text-[#fecaca]",
                m().noteTone === "default" && "text-muted-foreground",
              )}
            >
              {m().statusNote}
            </div>
          </CollapsibleContent>
        </Collapsible>
      )}
    </Show>
  );
}
