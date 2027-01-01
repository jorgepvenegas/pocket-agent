import {
  ArrowLeft,
  GitCompare,
  Globe,
  MoreHorizontal,
  Terminal,
} from "lucide-solid";
import { createMemo } from "solid-js";
import { Button } from "~/components/ui/button";
import { cn } from "~/lib/cn";
import { profileShortLabel } from "~/lib/format";
import {
  activeSession,
  appState,
  chatState,
  openSheet,
  showHome,
} from "~/state/app-store";

export function ChatHeader() {
  const subtitle = createMemo(() => {
    const s = appState.currentSandbox;
    if (!s) return "Loading…";
    const effectiveModel =
      activeSession()?.model || chatState.contextUsage?.model || s.model;
    const parts: string[] = [
      s.profile ? profileShortLabel(s.profile, appState.profiles) : s.agent,
    ];
    if (effectiveModel) parts.push(effectiveModel);
    if (s.repo_name) parts.push(s.repo_name);
    return parts.join(" · ");
  });

  return (
    <header class="pt-safe z-10 flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background/92 px-3 pb-2.5 backdrop-blur-md">
      <div class="flex min-w-0 items-center gap-2 pt-2.5">
        <Button
          type="button"
          variant="secondary"
          size="icon"
          title="Back"
          aria-label="Back"
          onClick={showHome}
        >
          <ArrowLeft class="size-[18px]" />
        </Button>

        <div class="flex min-w-0 flex-col">
          <div class="flex items-center gap-1.5">
            <span
              class={cn(
                "size-2 shrink-0 rounded-full",
                chatState.busy
                  ? "animate-pulse-dot bg-status-amber"
                  : "bg-status-green",
              )}
              aria-label={chatState.busy ? "Running turn" : "Idle"}
            />
            <h2 class="m-0 truncate text-[17px] font-bold tracking-[-0.01em] text-foreground">
              {appState.currentName || "sandbox"}
            </h2>
          </div>
          <div class="truncate text-xs text-muted-foreground">{subtitle()}</div>
        </div>
      </div>

      <div class="flex shrink-0 items-center gap-1.5 pt-2.5">
        <Button
          type="button"
          variant="secondary"
          size="sm"
          title="Web previews and ports"
          onClick={() => openSheet("ports")}
        >
          <Globe class="hidden size-3.5 sm:inline" />
          <span>Web</span>
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          title="Diff and git"
          onClick={() => openSheet("diff")}
        >
          <GitCompare class="hidden size-3.5 sm:inline" />
          <span>Diff</span>
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="sm"
          title="Logs and shell"
          onClick={() => openSheet("logs")}
        >
          <Terminal class="hidden size-3.5 sm:inline" />
          <span>Logs</span>
        </Button>
        <Button
          type="button"
          variant="secondary"
          size="icon"
          title="Sandbox settings"
          aria-label="Sandbox settings"
          onClick={() => openSheet("menu")}
        >
          <MoreHorizontal class="size-[18px]" />
        </Button>
      </div>
    </header>
  );
}
