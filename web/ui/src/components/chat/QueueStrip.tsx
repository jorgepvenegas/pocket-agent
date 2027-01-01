import { X } from "lucide-solid";
import { For, Show } from "solid-js";
import { Badge } from "~/components/ui/badge";
import { chatState, withdrawQueuedMessage } from "~/state/app-store";

export function QueueStrip() {
  return (
    <Show when={chatState.queue.length > 0}>
      <div
        class="mb-1.5 flex max-h-[120px] flex-col gap-[5px] overflow-y-auto"
        aria-label="Queued messages"
      >
        <For each={chatState.queue}>
          {(item) => {
            const isSteer = () => item.mode === "steer";
            return (
              <div class="flex items-center gap-2 rounded-[9px] border border-border bg-card py-[5px] pl-[9px] pr-[7px] text-[12.5px]">
                <Badge
                  variant={isSteer() ? "warning" : "info"}
                  class="shrink-0 px-1.5 py-px text-[10.5px] font-bold uppercase tracking-[0.02em]"
                >
                  {isSteer() ? "Steer" : "Queued"}
                </Badge>
                <span class="min-w-0 flex-1 truncate text-foreground">
                  {item.preview || "(attached image)"}
                </span>
                <button
                  type="button"
                  class="inline-flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-[7px] border border-border bg-secondary text-muted-foreground transition-colors hover:bg-destructive/20 hover:text-destructive active:bg-destructive/25"
                  title="Withdraw queued message"
                  aria-label="Withdraw queued message"
                  onClick={() => void withdrawQueuedMessage(item.id)}
                >
                  <X class="size-3.5" />
                </button>
              </div>
            );
          }}
        </For>
      </div>
    </Show>
  );
}
