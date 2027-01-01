import { For, Show, createEffect, createMemo, on } from "solid-js";
import { Button } from "~/components/ui/button";
import { PROFILE_META_FALLBACK } from "~/lib/format";
import {
  allMessages,
  appState,
  chatState,
  loadEarlierMessages,
} from "~/state/app-store";
import { MessageItem } from "./MessageItem";

export function MessageList() {
  let containerRef: HTMLElement | undefined;
  let nearBottom = true;
  let restoringEarlierScroll = false;

  const updateNearBottom = () => {
    const el = containerRef;
    if (!el) return;
    nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 120;
  };

  const scrollToBottom = () => {
    const el = containerRef;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    nearBottom = true;
  };

  const profileHint = createMemo(() => {
    const profileId = appState.currentSandbox?.profile;
    return (
      (profileId && PROFILE_META_FALLBACK[profileId]?.hint) ||
      "Send a prompt below — runs continue even if you lock your phone."
    );
  });

  // Track changes to live messages / streaming tail so we follow output when user is near bottom
  const streamSignature = createMemo(() => {
    const msgs = allMessages();
    const last = msgs[msgs.length - 1];
    if (!last) return "empty";
    const lastTool = last.tool_calls?.[last.tool_calls.length - 1];
    return [
      msgs.length,
      last.id,
      last.status,
      last.content.length,
      last.thinking.length,
      last.tool_calls.length,
      lastTool ? `${lastTool.id}:${lastTool.status}:${lastTool.output.length}` : "",
      last.updated_at,
    ].join("|");
  });

  // Explicit scroll-to-bottom trigger (e.g. openSandbox, switchSession, sendPrompt)
  createEffect(
    on(
      () => chatState.scrollVersion,
      () => {
        nearBottom = true;
        queueMicrotask(scrollToBottom);
      },
    ),
  );

  // Follow streaming updates only when user was already near bottom
  createEffect(
    on(streamSignature, () => {
      if (restoringEarlierScroll || !nearBottom) return;
      queueMicrotask(() => {
        if (!restoringEarlierScroll && nearBottom) {
          scrollToBottom();
        }
      });
    }),
  );

  const handleLoadEarlier = async () => {
    const el = containerRef;
    const prevHeight = el?.scrollHeight ?? 0;
    const prevTop = el?.scrollTop ?? 0;
    restoringEarlierScroll = true;
    try {
      await loadEarlierMessages();
    } finally {
      queueMicrotask(() => {
        if (el) {
          const newHeight = el.scrollHeight;
          el.scrollTop = prevTop + Math.max(0, newHeight - prevHeight);
          updateNearBottom();
        }
        restoringEarlierScroll = false;
      });
    }
  };

  return (
    <main
      ref={containerRef}
      onScroll={updateNearBottom}
      class="flex flex-1 flex-col gap-3 overflow-y-auto px-3 pb-4 pt-3 [-webkit-overflow-scrolling:touch]"
    >
      <Show
        when={!chatState.loadingMessages || allMessages().length > 0}
        fallback={
          <div class="flex flex-col items-center gap-3 px-5 py-14 text-center text-muted-foreground">
            <p class="m-0">Loading conversation…</p>
          </div>
        }
      >
        <Show
          when={allMessages().length > 0}
          fallback={
            <div class="flex flex-col items-center gap-3 px-5 py-14 text-center text-muted-foreground">
              <p class="m-0">
                Ready in{" "}
                <strong class="text-foreground">
                  {appState.currentName || ""}
                </strong>
                .
              </p>
              <p class="m-0 text-[12.5px]">{profileHint()}</p>
            </div>
          }
        >
          <Show when={chatState.hasEarlier}>
            <div class="flex justify-center pb-1 pt-0.5">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                disabled={chatState.loadingEarlier}
                onClick={() => void handleLoadEarlier()}
              >
                {chatState.loadingEarlier
                  ? "Loading earlier…"
                  : "Load earlier messages"}
              </Button>
            </div>
          </Show>

          <For each={allMessages()}>
            {(message) => (
              <MessageItem
                message={message}
                sandboxName={appState.currentName}
              />
            )}
          </For>
        </Show>
      </Show>
    </main>
  );
}
