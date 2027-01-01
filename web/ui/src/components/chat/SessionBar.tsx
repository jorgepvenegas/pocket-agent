import { CornerDownRight, Pencil, Plus, Zap } from "lucide-solid";
import { For, Show, createSignal } from "solid-js";
import { Button } from "~/components/ui/button";
import { Tabs, TabsList, TabsTrigger } from "~/components/ui/tabs";
import { cn } from "~/lib/cn";
import {
  chatState,
  createNewSession,
  openSheet,
  switchSession,
} from "~/state/app-store";

export function SessionBar() {
  const [creating, setCreating] = createSignal(false);

  const handleTabChange = (value: string) => {
    const id = Number(value);
    if (Number.isFinite(id) && id !== chatState.sessionId) {
      void switchSession(id);
    }
  };

  const handleCreateSession = async () => {
    if (creating()) return;
    setCreating(true);
    try {
      await createNewSession();
    } finally {
      setCreating(false);
    }
  };

  return (
    <Show when={chatState.sessions.length > 0}>
      <div
        class="z-[9] flex shrink-0 items-center justify-between gap-1.5 border-b border-border bg-[#0d121e]/94 px-2.5 py-1.5"
        aria-label="Conversation threads"
      >
        <Tabs
          value={String(chatState.sessionId ?? "")}
          onChange={handleTabChange}
          class="min-w-0 flex-1"
        >
          <TabsList class="no-scrollbar flex w-full items-center justify-start gap-1.5 overflow-x-auto rounded-none border-0 bg-transparent p-0 [-webkit-overflow-scrolling:touch]">
            <For each={chatState.sessions}>
              {(session) => {
                const tooltip = () =>
                  session.parentConversationId
                    ? `${session.title} (${session.kind || "thread"} ← #${session.parentConversationId})`
                    : session.title;

                return (
                  <TabsTrigger
                    value={String(session.id)}
                    title={tooltip()}
                    class={cn(
                      "inline-flex min-h-[30px] max-w-[170px] shrink-0 items-center gap-1.5 rounded-full border border-border bg-card px-2.5 py-1 text-[12.5px] font-semibold text-muted-foreground transition-colors hover:bg-secondary data-[selected]:border-accent/45 data-[selected]:bg-accent/14 data-[selected]:text-foreground",
                      session.kind === "worker" && "border-dashed",
                      session.kind === "subagent" && "opacity-90",
                    )}
                  >
                    <Show when={session.busy}>
                      <span
                        class="size-1.5 shrink-0 animate-pulse-dot rounded-full bg-status-amber"
                        aria-label="Running"
                      />
                    </Show>
                    <Show when={session.kind === "worker"}>
                      <span
                        class="inline-flex shrink-0 items-center text-[11px] text-accent"
                        title="Background worker thread"
                      >
                        <Zap class="size-3" />
                      </span>
                    </Show>
                    <Show when={session.kind === "subagent"}>
                      <span
                        class="inline-flex shrink-0 items-center text-[11px] text-accent"
                        title="Subagent thread"
                      >
                        <CornerDownRight class="size-3" />
                      </span>
                    </Show>
                    <span class="truncate">{session.title}</span>
                  </TabsTrigger>
                );
              }}
            </For>
          </TabsList>
        </Tabs>

        <div class="inline-flex shrink-0 items-center gap-[5px]">
          <Button
            type="button"
            variant="secondary"
            size="icon-sm"
            class="size-[30px] rounded-lg text-muted-foreground hover:text-foreground"
            title="Thread options"
            aria-label="Thread options"
            onClick={() => openSheet("session")}
          >
            <Pencil class="size-3.5" />
          </Button>
          <Button
            type="button"
            variant="secondary"
            size="xs"
            class="h-[30px] rounded-lg px-2.5 text-xs text-accent"
            title="New thread"
            aria-label="New thread"
            disabled={creating()}
            onClick={() => void handleCreateSession()}
          >
            <Plus class="size-3.5" />
            <span>New</span>
          </Button>
        </div>
      </div>
    </Show>
  );
}
