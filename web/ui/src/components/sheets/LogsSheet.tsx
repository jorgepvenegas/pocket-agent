import { Play, RefreshCw, X } from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Checkbox } from "~/components/ui/checkbox";
import { Input } from "~/components/ui/input";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { showToast } from "~/components/ui/toast";
import { postQuickExec } from "~/lib/api";
import { cn } from "~/lib/cn";
import {
  appState,
  chatState,
  closeSheet,
  loadSandboxLogs,
  modalState,
} from "~/state/app-store";

export function LogsSheet() {
  let bodyRef: HTMLDivElement | undefined;

  const [compact, setCompact] = createSignal(true);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [cmdInput, setCmdInput] = createSignal("");
  const [running, setRunning] = createSignal(false);

  const isOpen = () => modalState.activeSheet === "logs";

  const refreshLogs = async () => {
    if (!appState.currentName) return;
    setLoading(true);
    setError(null);
    try {
      await loadSandboxLogs(300);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  createEffect(() => {
    const open = isOpen();
    const name = appState.currentName;
    if (open && name) {
      void refreshLogs();
    } else if (!open) {
      setError(null);
    }
  });

  const filteredLogs = createMemo(() => {
    if (!compact()) return chatState.logs;
    return chatState.logs.filter(
      (entry) =>
        !(entry.stream === "stdout" && entry.line.trim().startsWith("{")),
    );
  });

  createEffect(() => {
    const count = filteredLogs().length;
    const isCompact = compact();
    if (isOpen() && (count >= 0 || isCompact) && bodyRef) {
      queueMicrotask(() => {
        if (bodyRef) {
          bodyRef.scrollTop = bodyRef.scrollHeight;
        }
      });
    }
  });

  const handleQuickExec = async (e: SubmitEvent) => {
    e.preventDefault();
    const name = appState.currentName;
    const cmd = cmdInput().trim();
    if (!name || !cmd || running()) return;

    setRunning(true);
    setCmdInput("");
    try {
      await postQuickExec(name, cmd);
      await refreshLogs();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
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
          <SheetTitle>Logs &amp; Shell</SheetTitle>
          <div class="flex shrink-0 items-center gap-2">
            <Checkbox
              checked={compact()}
              onChange={setCompact}
              label="Compact"
            />
            <Button
              type="button"
              variant="secondary"
              size="icon"
              title="Refresh logs"
              aria-label="Refresh logs"
              disabled={loading()}
              onClick={() => void refreshLogs()}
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

        <SheetBody
          ref={bodyRef}
          class="flex flex-col gap-[3px] bg-[#080b12] font-mono text-xs leading-[1.45]"
        >
          <Show when={error()}>
            <Alert variant="destructive" class="font-sans">
              <AlertDescription>{error()}</AlertDescription>
            </Alert>
          </Show>

          <Show
            when={filteredLogs().length > 0}
            fallback={
              <Show when={!error()}>
                <div class="flex flex-1 flex-col items-center justify-center py-10 font-sans text-sm text-muted-foreground">
                  {loading() ? "Loading logs…" : "No logs yet."}
                </div>
              </Show>
            }
          >
            <For each={filteredLogs()}>
              {(entry) => (
                <div class={`log-line log-${entry.stream}`}>{entry.line}</div>
              )}
            </For>
          </Show>
        </SheetBody>

        <SheetFooter>
          <form onSubmit={handleQuickExec} class="flex items-center gap-2">
            <Input
              type="text"
              value={cmdInput()}
              placeholder="$ quick shell command…"
              autocomplete="off"
              autocapitalize="none"
              spellcheck={false}
              disabled={running()}
              class="flex-1 bg-card font-mono text-sm"
              onInput={(e) => setCmdInput(e.currentTarget.value)}
            />
            <Button type="submit" size="sm" disabled={running()}>
              <Play class="h-3.5 w-3.5" />
              {running() ? "Running…" : "Run"}
            </Button>
          </form>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
