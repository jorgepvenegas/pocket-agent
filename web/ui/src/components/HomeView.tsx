import type { SandboxSummary } from "@shared/types.ts";
import { Copy, Plus, RefreshCw, X } from "lucide-solid";
import { For, Show } from "solid-js";
import { Alert } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { showToast } from "~/components/ui/toast";
import { cn } from "~/lib/cn";
import { profileShortLabel, relativeTime } from "~/lib/format";
import {
  appState,
  createState,
  dismissProviderBanner,
  loadHealth,
  loadSandboxes,
  openNewSandboxSheet,
  openSandbox,
} from "~/state/app-store";

function profileBadgeVariant(
  id: string | null,
): "coding" | "research" | "family" | "info" {
  if (id === "coding" || id === "research" || id === "family") {
    return id;
  }
  return "info";
}

function repoWorkspaceLabel(s: SandboxSummary): string {
  if (s.repoName) {
    return `${s.repoName}${s.cloneMode ? " · clone" : " · mount"}`;
  }
  if (s.profile === "family") return "household workspace";
  if (s.profile === "research") return "research workspace";
  return "empty workspace";
}

export function HomeView() {
  const showProviderNotice = () =>
    !appState.providerBannerDismissed &&
    Boolean(appState.health?.providers) &&
    !appState.health?.providers.deepseek;

  const handleRefresh = () => {
    void loadHealth();
    void loadSandboxes();
  };

  const handleCopySetupKeys = () => {
    navigator.clipboard?.writeText("./sbx-web setup-keys").then(
      () => showToast("Copied command"),
      () => showToast("Run ./sbx-web setup-keys in terminal"),
    );
  };

  const handleCardClick = (s: SandboxSummary) => {
    if (s.runStatus === "creating") {
      if (createState.creating) {
        void openNewSandboxSheet();
      } else {
        showToast(s.lastPreview || `Creating ${s.name}…`);
      }
      return;
    }
    void openSandbox(s.name);
  };

  return (
    <section
      class="flex h-full w-full flex-col overflow-hidden"
      aria-label="Sandboxes"
    >
      {/* Topbar */}
      <header class="pt-safe z-10 flex shrink-0 items-center justify-between gap-2 border-b border-border bg-background/92 px-3 pb-2.5 backdrop-blur-md">
        <div class="flex items-center gap-2 pt-2.5">
          <span class="size-2.5 rounded-full bg-gradient-to-br from-sky-400 to-indigo-500 shadow-[0_0_12px_rgba(56,189,248,0.65)]" />
          <h1 class="m-0 text-[17px] font-bold tracking-[-0.01em] text-foreground">
            sbx
          </h1>
        </div>
        <div class="flex shrink-0 items-center gap-1.5 pt-2.5">
          <Button
            type="button"
            variant="secondary"
            size="icon"
            title="Refresh"
            aria-label="Refresh"
            onClick={handleRefresh}
          >
            <RefreshCw
              class={cn("size-4", appState.sandboxesLoading && "animate-spin")}
            />
          </Button>
          <Button
            type="button"
            variant="default"
            size="sm"
            onClick={() => void openNewSandboxSheet()}
          >
            <Plus class="size-4" />
            <span>New</span>
          </Button>
        </div>
      </header>

      {/* Provider credentials notice */}
      <Show when={showProviderNotice()}>
        <Alert
          variant="warning"
          role="status"
          class="mx-3 mt-2.5 flex w-auto shrink-0 flex-col gap-2 rounded-xl px-3 py-2.5"
        >
          <div class="flex items-start justify-between gap-2">
            <div class="text-[12.5px] leading-snug">
              <Show
                when={appState.health?.providers.unsloth}
                fallback={
                  <>
                    No host LLM credentials found. Run{" "}
                    <code class="rounded-[5px] bg-background/55 px-1.5 py-px font-mono text-xs text-amber-100">
                      ./sbx-web setup-keys
                    </code>{" "}
                    on your Mac to store your{" "}
                    <code class="rounded-[5px] bg-background/55 px-1.5 py-px font-mono text-xs text-amber-100">
                      DEEPSEEK_API_KEY
                    </code>{" "}
                    in Keychain.
                  </>
                }
              >
                Host{" "}
                <code class="rounded-[5px] bg-background/55 px-1.5 py-px font-mono text-xs text-amber-100">
                  DEEPSEEK_API_KEY
                </code>{" "}
                is not configured (Unsloth Studio is available). Run{" "}
                <code class="rounded-[5px] bg-background/55 px-1.5 py-px font-mono text-xs text-amber-100">
                  ./sbx-web setup-keys
                </code>{" "}
                on your Mac to enable DeepSeek.
              </Show>
            </div>
            <button
              type="button"
              class="inline-flex size-[26px] shrink-0 cursor-pointer items-center justify-center rounded-[7px] bg-status-amber/12 text-[#fde68a] transition-colors hover:bg-status-amber/25"
              aria-label="Dismiss"
              onClick={dismissProviderBanner}
            >
              <X class="size-3.5" />
            </button>
          </div>
          <div class="flex items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="xs"
              onClick={handleCopySetupKeys}
            >
              <Copy class="size-3" />
              <span>Copy ./sbx-web setup-keys</span>
            </Button>
          </div>
        </Alert>
      </Show>

      {/* Scrollable Sandbox List */}
      <main class="pb-safe flex flex-1 flex-col gap-2.5 overflow-y-auto px-3 pt-3 [-webkit-overflow-scrolling:touch]">
        <Show
          when={!appState.sandboxesError || appState.sandboxes.length > 0}
          fallback={
            <div class="flex flex-col items-center gap-3 px-5 py-14 text-center text-muted-foreground">
              <p class="m-0">
                Failed to load sandboxes: {appState.sandboxesError}
              </p>
            </div>
          }
        >
          <Show
            when={appState.sandboxes.length > 0}
            fallback={
              <div class="flex flex-col items-center gap-3 px-5 py-14 text-center text-muted-foreground">
                <p class="m-0">No active sandboxes yet.</p>
                <Button
                  type="button"
                  variant="default"
                  onClick={() => void openNewSandboxSheet()}
                >
                  <Plus class="size-4" />
                  <span>New Sandbox</span>
                </Button>
              </div>
            }
          >
            <div class="flex flex-col gap-2.5 pb-5">
              <For each={appState.sandboxes}>
                {(sandbox) => {
                  const dotTone = () =>
                    sandbox.runStatus === "busy" ||
                    sandbox.runStatus === "creating"
                      ? "amber"
                      : sandbox.vmStatus === "running"
                        ? "green"
                        : "muted";

                  return (
                    <Card
                      role="button"
                      tabIndex={0}
                      class="flex w-full cursor-pointer flex-col gap-[7px] px-3.5 py-[13px] text-left transition-colors hover:border-border/90 hover:bg-secondary/50 active:bg-secondary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
                      onClick={() => handleCardClick(sandbox)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          handleCardClick(sandbox);
                        }
                      }}
                    >
                      <div class="flex items-center justify-between gap-2">
                        <div class="flex min-w-0 items-center gap-2 text-[15px] font-bold">
                          <span
                            class={cn(
                              "size-2 shrink-0 rounded-full",
                              dotTone() === "amber" &&
                                "animate-pulse-dot bg-status-amber",
                              dotTone() === "green" && "bg-status-green",
                              dotTone() === "muted" && "bg-muted-foreground",
                            )}
                          />
                          <span class="truncate">{sandbox.name}</span>
                        </div>
                        <span class="shrink-0 text-xs text-muted-foreground">
                          {relativeTime(sandbox.lastActivityAt)}
                        </span>
                      </div>

                      <div class="flex flex-wrap gap-1.5">
                        <Show
                          when={sandbox.profile}
                          fallback={
                            <Badge variant="info">{sandbox.agent}</Badge>
                          }
                        >
                          <Badge variant={profileBadgeVariant(sandbox.profile)}>
                            {profileShortLabel(
                              sandbox.profile,
                              appState.profiles,
                            )}
                          </Badge>
                        </Show>

                        <Badge variant="default">
                          {repoWorkspaceLabel(sandbox)}
                        </Badge>

                        <Show when={sandbox.sessionCount > 1}>
                          <Badge variant="default">
                            {sandbox.sessionCount} threads
                          </Badge>
                        </Show>

                        <Show
                          when={sandbox.runStatus === "busy"}
                          fallback={
                            <Show
                              when={sandbox.runStatus === "creating"}
                              fallback={
                                <Badge variant="default">
                                  {sandbox.vmStatus}
                                </Badge>
                              }
                            >
                              <Badge variant="warning">starting VM</Badge>
                            </Show>
                          }
                        >
                          <Badge variant="warning">running turn</Badge>
                        </Show>
                      </div>

                      <Show when={sandbox.lastPreview}>
                        <div class="line-clamp-2 text-[13px] text-muted-foreground">
                          {sandbox.lastPreview}
                        </div>
                      </Show>
                    </Card>
                  );
                }}
              </For>
            </div>
          </Show>
        </Show>
      </main>
    </section>
  );
}
