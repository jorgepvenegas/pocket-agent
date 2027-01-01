import type { ChatItem } from "@shared/types.ts";
import { For, Match, Show, Switch, createMemo, createSignal } from "solid-js";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "~/components/ui/collapsible";
import { relativeTime } from "~/lib/format";
import {
  extractMarkdownImagePaths,
  normalizeImagePathForCompare,
} from "~/lib/markdown";
import { openLightbox } from "~/state/app-store";
import { MarkdownView } from "./MarkdownView";
import { ToolCallCard } from "./ToolCallCard";

export interface MessageItemProps {
  message: ChatItem;
  sandboxName: string | null;
}

export function MessageItem(props: MessageItemProps) {
  const [compactionOpen, setCompactionOpen] = createSignal(false);
  const [resetOpen, setResetOpen] = createSignal(false);
  const [thinkingOpen, setThinkingOpen] = createSignal(false);

  const extraAssistantImages = createMemo(() => {
    const imgs = props.message.images;
    if (!imgs || imgs.length === 0) return [];
    const embeddedPaths = extractMarkdownImagePaths(props.message.content);
    return imgs.filter((img) => {
      if (!img.path) return true;
      const norm = normalizeImagePathForCompare(img.path);
      const base = norm.split("/").pop();
      return !embeddedPaths.has(norm) && !(base && embeddedPaths.has(base));
    });
  });

  const compactionLabel = createMemo(() =>
    props.message.compactionReason
      ? `Context compacted · ${props.message.compactionReason}`
      : "Context compacted — summary",
  );

  const messageTime = createMemo(() =>
    relativeTime(props.message.updated_at || props.message.created_at),
  );

  return (
    <Switch>
      {/* Compaction Divider */}
      <Match when={props.message.role === "compaction"}>
        <div
          class="my-1 block w-full text-xs text-muted-foreground"
          data-msg-id={props.message.id}
        >
          <Collapsible open={compactionOpen()} onOpenChange={setCompactionOpen}>
            <CollapsibleTrigger class="flex w-full items-center gap-2">
              <span class="h-px flex-1 bg-border" />
              <span class="whitespace-nowrap rounded-full border border-border bg-secondary px-2.5 py-0.5 text-[11.5px] font-semibold text-muted-foreground transition-colors hover:text-foreground">
                {compactionLabel()}
              </span>
              <span class="h-px flex-1 bg-border" />
            </CollapsibleTrigger>
            <CollapsibleContent class="mt-2 max-h-[280px] overflow-y-auto rounded-[10px] border border-border bg-card px-3 py-2.5 text-[12.5px] text-muted-foreground">
              <MarkdownView
                content={
                  props.message.content ||
                  "Earlier turns were summarized to free context window."
                }
                sandboxName={props.sandboxName}
              />
            </CollapsibleContent>
          </Collapsible>
        </div>
      </Match>

      {/* Reset Context Divider */}
      <Match when={props.message.role === "reset"}>
        <Show
          when={Boolean(props.message.content && props.message.content.trim())}
          fallback={
            <div
              class="my-1 flex items-center gap-2 text-xs text-muted-foreground"
              data-msg-id={props.message.id}
            >
              <span class="h-px flex-1 bg-border" />
              <span class="whitespace-nowrap rounded-full border border-accent/30 bg-accent/8 px-2.5 py-0.5 text-[11.5px] font-semibold text-accent">
                New context
              </span>
              <span class="h-px flex-1 bg-border" />
            </div>
          }
        >
          <div
            class="my-1 block w-full text-xs text-muted-foreground"
            data-msg-id={props.message.id}
          >
            <Collapsible open={resetOpen()} onOpenChange={setResetOpen}>
              <CollapsibleTrigger class="flex w-full items-center gap-2">
                <span class="h-px flex-1 bg-border" />
                <span class="whitespace-nowrap rounded-full border border-accent/30 bg-accent/8 px-2.5 py-0.5 text-[11.5px] font-semibold text-accent transition-colors hover:bg-accent/15">
                  New context · handoff
                </span>
                <span class="h-px flex-1 bg-border" />
              </CollapsibleTrigger>
              <CollapsibleContent class="mt-2 max-h-[280px] overflow-y-auto rounded-[10px] border border-border bg-card px-3 py-2.5 text-[12.5px] text-muted-foreground">
                <MarkdownView
                  content={props.message.content}
                  sandboxName={props.sandboxName}
                />
              </CollapsibleContent>
            </Collapsible>
          </div>
        </Show>
      </Match>

      {/* System Notice */}
      <Match when={props.message.role === "system"}>
        <div
          class="max-w-[92%] self-center rounded-[10px] border border-border bg-secondary px-3 py-[7px] text-center text-[12.5px] text-muted-foreground"
          data-msg-id={props.message.id}
        >
          {props.message.content}
        </div>
      </Match>

      {/* User Bubble */}
      <Match when={props.message.role === "user"}>
        <div
          class="flex max-w-[86%] flex-col gap-1.5 self-end break-words rounded-[16px_16px_4px_16px] border border-accent/30 bg-primary/25 px-[13px] py-2.5"
          data-msg-id={props.message.id}
        >
          <Show when={(props.message.images?.length ?? 0) > 0}>
            <div class="mb-1 grid grid-cols-[repeat(auto-fit,minmax(110px,1fr))] gap-2">
              <For each={props.message.images}>
                {(img) => {
                  const label = () => img.alt || "Attached image";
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
                      <Show when={img.alt}>
                        <figcaption class="chat-image-caption">
                          {img.alt}
                        </figcaption>
                      </Show>
                    </figure>
                  );
                }}
              </For>
            </div>
          </Show>
          <Show when={props.message.content}>
            <div class="whitespace-pre-wrap">{props.message.content}</div>
          </Show>
        </div>
      </Match>

      {/* Assistant Card */}
      <Match when={props.message.role === "assistant"}>
        <div
          class="flex max-w-full flex-col gap-1.5 self-stretch rounded-[14px] border border-border bg-card px-[13px] py-3"
          data-msg-id={props.message.id}
        >
          {/* Meta row */}
          <div class="mb-0.5 flex items-center justify-between gap-2 text-[11px] text-muted-foreground">
            <Show
              when={props.message.status === "streaming"}
              fallback={
                <span class="flex min-w-0 items-center truncate">
                  <span class="truncate">
                    pi{props.message.model ? ` · ${props.message.model}` : ""}
                  </span>
                  <Show when={props.message.status === "cancelled"}>
                    <span class="ml-1.5 shrink-0 rounded-full bg-status-amber/15 px-1.5 py-px text-[10.5px] font-semibold text-status-amber">
                      stopped
                    </span>
                  </Show>
                  <Show when={props.message.status === "error"}>
                    <span class="ml-1.5 shrink-0 rounded-full bg-destructive/15 px-1.5 py-px text-[10.5px] font-semibold text-destructive">
                      error
                    </span>
                  </Show>
                </span>
              }
            >
              <span class="inline-flex items-center gap-1.5 text-xs font-medium text-status-amber">
                <span class="size-1.5 animate-pulse-dot rounded-full bg-status-amber" />
                Streaming…
              </span>
            </Show>
            <span class="shrink-0">{messageTime()}</span>
          </div>

          {/* Thinking Collapsible */}
          <Show when={Boolean(props.message.thinking)}>
            <Collapsible
              open={thinkingOpen()}
              onOpenChange={setThinkingOpen}
              class="mb-1.5 overflow-hidden rounded-[10px] border border-border bg-secondary"
            >
              <CollapsibleTrigger class="flex w-full items-center justify-between gap-2 px-2.5 py-[7px] text-[12.5px] transition-colors hover:bg-muted/40">
                <span class="font-medium text-foreground">Thinking</span>
                <span class="font-mono text-xs text-muted-foreground">
                  {props.message.thinking.length} chars
                </span>
              </CollapsibleTrigger>
              <CollapsibleContent class="max-h-[260px] overflow-y-auto border-t border-border bg-[#090d16] px-2.5 py-2 font-mono text-xs whitespace-pre-wrap break-words text-muted-foreground">
                {props.message.thinking}
              </CollapsibleContent>
            </Collapsible>
          </Show>

          {/* Tool Calls */}
          <For each={props.message.tool_calls}>
            {(tool) => (
              <ToolCallCard
                tool={tool}
                messageId={props.message.id}
                sandboxName={props.sandboxName}
              />
            )}
          </For>

          {/* Extra deduplicated assistant images */}
          <Show when={extraAssistantImages().length > 0}>
            <div class="my-1.5 grid grid-cols-[repeat(auto-fit,minmax(180px,1fr))] gap-2">
              <For each={extraAssistantImages()}>
                {(img) => {
                  const label = () => img.alt || "Image";
                  const caption = () => img.path || img.alt || "";
                  return (
                    <figure class="chat-image-figure !m-0">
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

          {/* Rendered Markdown content */}
          <Show when={Boolean(props.message.content)}>
            <MarkdownView
              content={props.message.content}
              sandboxName={props.sandboxName}
            />
          </Show>

          {/* Error block */}
          <Show when={Boolean(props.message.error)}>
            <div class="mt-1.5 whitespace-pre-wrap rounded-lg border border-destructive/35 bg-destructive/15 px-2.5 py-2 text-[12.5px] text-destructive-foreground">
              {props.message.error}
            </div>
          </Show>
        </div>
      </Match>
    </Switch>
  );
}
