import { Download, RefreshCw, X } from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { showToast } from "~/components/ui/toast";
import { type DiffResponse, fetchDiff, postFetchDiff } from "~/lib/api";
import { cn } from "~/lib/cn";
import { appState, closeSheet, modalState } from "~/state/app-store";

function diffLineClass(line: string): string {
  if (
    line.startsWith("diff --git") ||
    line.startsWith("+++") ||
    line.startsWith("---")
  ) {
    return "diff-line diff-file";
  }
  if (line.startsWith("@@")) {
    return "diff-line diff-hunk";
  }
  if (line.startsWith("+")) {
    return "diff-line diff-add";
  }
  if (line.startsWith("-")) {
    return "diff-line diff-del";
  }
  return "diff-line";
}

export function DiffSheet() {
  let requestSeq = 0;

  const [data, setData] = createSignal<DiffResponse | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [fetching, setFetching] = createSignal(false);

  const isOpen = () => modalState.activeSheet === "diff";

  const loadDiff = async () => {
    const name = appState.currentName;
    if (!name) return;
    const seq = ++requestSeq;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchDiff(name);
      if (seq !== requestSeq || appState.currentName !== name) return;
      setData(res);
    } catch (err) {
      if (seq !== requestSeq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeq) {
        setLoading(false);
      }
    }
  };

  createEffect(() => {
    const open = isOpen();
    const name = appState.currentName;
    if (open && name) {
      void loadDiff();
    } else if (!open) {
      setError(null);
    }
  });

  const subtitleText = createMemo(() => {
    const d = data();
    if (!d) return "";
    return [d.branch, d.workingDir].filter(Boolean).join(" · ");
  });

  const diffLines = createMemo(() => {
    const raw = data()?.diff;
    return raw ? raw.split("\n") : [];
  });

  const handleFetchToMac = async () => {
    const name = appState.currentName;
    if (!name || fetching()) return;
    setFetching(true);
    try {
      const res = await postFetchDiff(name);
      showToast(`Fetched ${res.remote}`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 3800);
    } finally {
      setFetching(false);
    }
  };

  return (
    <Sheet
      open={isOpen()}
      onOpenChange={(open) => {
        if (!open) closeSheet();
      }}
    >
      <SheetContent size="tall" class="sm:max-w-[720px]">
        <SheetHeader>
          <div class="min-w-0 flex-1">
            <SheetTitle>Diff &amp; Git</SheetTitle>
            <Show when={subtitleText()}>
              <SheetDescription class="truncate">
                {subtitleText()}
              </SheetDescription>
            </Show>
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <Show when={data()?.canFetch}>
              <Button
                type="button"
                size="sm"
                disabled={fetching()}
                onClick={() => void handleFetchToMac()}
              >
                <Download class="h-3.5 w-3.5" />
                {fetching() ? "Fetching…" : "Fetch to Mac"}
              </Button>
            </Show>
            <Button
              type="button"
              variant="secondary"
              size="icon"
              title="Refresh diff"
              aria-label="Refresh diff"
              disabled={loading()}
              onClick={() => void loadDiff()}
            >
              <RefreshCw class={cn("h-4 w-4", loading() && "animate-spin")} />
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="icon"
              aria-label="Close"
              onClick={() => closeSheet()}
            >
              <X class="h-4 w-4" />
            </Button>
          </div>
        </SheetHeader>

        <SheetBody class="flex flex-col gap-4">
          <Show when={loading() && !data()}>
            <div class="flex flex-col items-center justify-center py-10 text-center text-sm text-muted-foreground">
              Loading git diff…
            </div>
          </Show>

          <Show when={error()}>
            <Alert variant="destructive">
              <AlertDescription>{error()}</AlertDescription>
            </Alert>
          </Show>

          <Show when={data()}>
            {(diffData) => (
              <Show
                when={diffData().isGitRepo}
                fallback={
                  <div class="flex flex-col items-center justify-center gap-1.5 py-10 text-center">
                    <p class="m-0 text-sm text-foreground">
                      Working directory is not a git repository.
                    </p>
                    <p class="m-0 font-mono text-xs text-muted-foreground">
                      {diffData().workingDir}
                    </p>
                  </div>
                }
              >
                <Show when={diffData().statusShort}>
                  <section class="flex flex-col gap-2">
                    <h4 class="m-0 text-[13px] font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                      Working Tree Status
                    </h4>
                    <pre class="m-0 overflow-x-auto whitespace-pre rounded-[10px] border border-border bg-[#080b12] p-2.5 font-mono text-xs leading-[1.45] text-foreground">
                      {diffData().statusShort.trim()}
                    </pre>
                  </section>
                </Show>

                <Show when={diffData().commits.length > 0}>
                  <section class="flex flex-col gap-2">
                    <h4 class="m-0 text-[13px] font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                      {diffData().commitsAheadOnly
                        ? "Commits Ahead"
                        : "Recent Commits"}
                    </h4>
                    <div class="flex flex-col gap-1.5">
                      <For each={diffData().commits}>
                        {(commit) => (
                          <div class="flex items-baseline gap-2 rounded-lg border border-border bg-background px-2.5 py-1.5 text-[13px]">
                            <span class="shrink-0 font-mono text-xs text-accent">
                              {commit.hash}
                            </span>
                            <span class="min-w-0 flex-1 truncate text-foreground">
                              {commit.subject}
                            </span>
                            <span class="shrink-0 text-xs text-muted-foreground">
                              {commit.relativeDate}
                            </span>
                          </div>
                        )}
                      </For>
                    </div>
                  </section>
                </Show>

                <Show
                  when={diffData().diff}
                  fallback={
                    <Show when={!diffData().statusShort}>
                      <div class="flex flex-col items-center justify-center py-8 text-center text-sm text-muted-foreground">
                        Working tree is clean.
                      </div>
                    </Show>
                  }
                >
                  <section class="flex flex-col gap-2">
                    <h4 class="m-0 text-[13px] font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                      Uncommitted Diff
                      {diffData().truncated ? " (truncated)" : ""}
                    </h4>
                    <pre class="m-0 overflow-x-auto whitespace-pre rounded-[10px] border border-border bg-[#080b12] p-2.5 font-mono text-xs leading-[1.45] text-foreground">
                      <For each={diffLines()}>
                        {(line) => (
                          <span class={diffLineClass(line)}>
                            {line || " "}
                          </span>
                        )}
                      </For>
                    </pre>
                  </section>
                </Show>
              </Show>
            )}
          </Show>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
