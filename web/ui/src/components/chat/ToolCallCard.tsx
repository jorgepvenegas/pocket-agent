import type { ToolCallItem } from "@shared/types.ts";
import { For, Show, createMemo, createSignal } from "solid-js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "~/components/ui/collapsible";
import { cn } from "~/lib/cn";
import { summarizeToolArgs } from "~/lib/format";
import {
  appState,
  openLightbox,
  openSandbox,
  switchSession,
} from "~/state/app-store";

export interface ToolCallCardProps {
  tool: ToolCallItem;
  messageId: string;
  sandboxName: string | null;
}

interface ChildThreadLink {
  conversationId: number;
  sandboxName: string | null;
  label: string;
  busy: boolean;
}

export function ToolCallCard(props: ToolCallCardProps) {
  const [open, setOpen] = createSignal(false);

  const preview = createMemo(() =>
    summarizeToolArgs(props.tool.name, props.tool.args),
  );

  const statusLabel = createMemo(() => {
    const t = props.tool;
    if (t.status === "running") {
      return t.slotStatus && t.slotStatus !== "running"
        ? `${t.slotStatus}…`
        : "running…";
    }
    if (t.status === "error") return "error";
    if (t.durationMs !== undefined) return `${t.durationMs}ms ✓`;
    return "✓";
  });

  const bodyText = createMemo(() => {
    const t = props.tool;
    const parts: string[] = [];
    if (
      t.args &&
      typeof t.args === "object" &&
      Object.keys(t.args as Record<string, unknown>).length > 0
    ) {
      parts.push(`Args:\n${JSON.stringify(t.args, null, 2)}`);
    }
    if (t.output) {
      parts.push(`Output:\n${t.output}`);
    }
    return parts.join("\n\n") || "(no output)";
  });

  const threadLinks = createMemo<ChildThreadLink[]>(() => {
    const details = props.tool.details;
    if (!details || typeof details !== "object") return [];

    const links: ChildThreadLink[] = [];
    if (typeof details.conversationId === "number") {
      const label =
        (typeof details.workerName === "string" && details.workerName) ||
        (typeof details.title === "string" && details.title) ||
        `Thread #${details.conversationId}`;
      links.push({
        conversationId: details.conversationId,
        sandboxName:
          typeof details.sandboxName === "string" && details.sandboxName
            ? details.sandboxName
            : props.sandboxName,
        label,
        busy: props.tool.status === "running",
      });
    } else if (Array.isArray(details.workers)) {
      for (const raw of details.workers) {
        if (!raw || typeof raw !== "object") continue;
        const w = raw as Record<string, unknown>;
        if (typeof w.conversationId !== "number") continue;
        const label =
          (typeof w.name === "string" && w.name) ||
          (typeof w.title === "string" && w.title) ||
          `Thread #${w.conversationId}`;
        links.push({
          conversationId: w.conversationId,
          sandboxName:
            typeof w.sandboxName === "string" && w.sandboxName
              ? w.sandboxName
              : props.sandboxName,
          label,
          busy: Boolean(w.busy),
        });
      }
    }
    return links;
  });

  const handleJumpThread = (link: ChildThreadLink, e: MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    const targetSandbox = link.sandboxName || appState.currentName;
    if (!targetSandbox) return;
    if (targetSandbox === appState.currentName) {
      void switchSession(link.conversationId);
    } else {
      void openSandbox(targetSandbox, link.conversationId);
    }
  };

  return (
    <div class="mb-1.5" data-tool-key={`tool-${props.messageId}-${props.tool.id}`}>
      <Collapsible
        open={open()}
        onOpenChange={setOpen}
        class="overflow-hidden rounded-[10px] border border-border bg-secondary"
      >
        <CollapsibleTrigger class="flex w-full items-center justify-between gap-2 px-2.5 py-[7px] text-left text-[12.5px] transition-colors hover:bg-muted/40">
          <span class="flex min-w-0 items-center gap-[7px]">
            <span class="shrink-0 font-mono font-bold text-accent">
              {props.tool.name}
            </span>
            <Show when={preview()}>
              <span class="truncate font-mono text-xs text-muted-foreground">
                {preview()}
              </span>
            </Show>
          </span>
          <span
            class={cn(
              "shrink-0 font-mono text-[11px]",
              props.tool.status === "running" && "text-status-amber",
              props.tool.status === "done" && "text-status-green",
              props.tool.status === "error" && "text-status-red",
            )}
          >
            {statusLabel()}
          </span>
        </CollapsibleTrigger>

        <CollapsibleContent class="max-h-[260px] overflow-y-auto border-t border-border bg-[#090d16] px-2.5 py-2 font-mono text-xs text-slate-300">
          <div class="whitespace-pre-wrap break-words">{bodyText()}</div>

          <Show when={(props.tool.diagnostics?.length ?? 0) > 0}>
            <div class="mt-1.5 flex flex-col gap-0.5 border-t border-dashed border-border pt-1.5">
              <For each={props.tool.diagnostics}>
                {(diag) => (
                  <div
                    class={cn(
                      "text-[11.5px]",
                      diag.severity === "error" && "text-[#fecaca]",
                      diag.severity === "warn" && "text-[#fde68a]",
                      diag.severity === "info" && "text-[#bae6fd]",
                    )}
                  >
                    {diag.code ? `[${diag.code}] ${diag.message}` : diag.message}
                  </div>
                )}
              </For>
            </div>
          </Show>

          <Show when={(props.tool.images?.length ?? 0) > 0}>
            <div class="mt-2 flex flex-wrap gap-2">
              <For each={props.tool.images}>
                {(img) => {
                  const label = () => img.alt || props.tool.name;
                  const caption = () => img.path || img.alt || "";
                  return (
                    <figure class="chat-image-figure compact !m-0">
                      <button
                        type="button"
                        class="chat-image-btn"
                        onClick={() => openLightbox(img.url, label())}
                      >
                        <img
                          class="chat-image"
                          src={img.url}
                          alt={label()}
                          loading="lazy"
                          onError={(e) => {
                            e.currentTarget
                              .closest(".chat-image-figure")
                              ?.classList.add("broken");
                          }}
                        />
                      </button>
                      <Show when={caption()}>
                        <figcaption class="chat-image-caption">
                          {caption()}
                        </figcaption>
                      </Show>
                    </figure>
                  );
                }}
              </For>
            </div>
          </Show>
        </CollapsibleContent>
      </Collapsible>

      <Show when={threadLinks().length > 0}>
        <div class="flex flex-wrap gap-1.5 px-2 pb-0.5 pt-[5px]">
          <For each={threadLinks()}>
            {(link) => (
              <button
                type="button"
                class="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-accent/35 bg-accent/10 px-2.5 py-1 text-xs font-semibold text-accent transition-colors hover:bg-accent/20 active:bg-accent/25"
                onClick={(e) => handleJumpThread(link, e)}
              >
                <Show when={link.busy}>
                  <span class="size-1.5 shrink-0 animate-pulse-dot rounded-full bg-status-amber" />
                </Show>
                <span class="truncate">
                  Open {link.label} (#{link.conversationId}) →
                </span>
              </button>
            )}
          </For>
        </div>
      </Show>
    </div>
  );
}
