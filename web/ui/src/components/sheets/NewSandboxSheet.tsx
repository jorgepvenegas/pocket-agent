import { AlertCircle, CheckCircle2, Loader2, X } from "lucide-solid";
import { For, Show, createEffect, createMemo } from "solid-js";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Progress } from "~/components/ui/progress";
import { NativeSelect } from "~/components/ui/select";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { cn } from "~/lib/cn";
import { PROFILE_META_FALLBACK, formatElapsed } from "~/lib/format";
import {
  type CreateWorkspaceMode,
  appState,
  closeNewSandboxSheet,
  createState,
  getProfileById,
  modalState,
  selectProfile,
  setNewModel,
  setNewName,
  setNewRepoPath,
  setWorkspaceMode,
  submitNewSandbox,
} from "~/state/app-store";

const MODEL_PRESETS = [
  { label: "deepseek-flash", value: "deepseek/deepseek-flash" },
  { label: "deepseek-v4-pro", value: "deepseek/deepseek-v4-pro" },
  { label: "default", value: "" },
] as const;

const WORKSPACE_MODES: ReadonlyArray<{ id: CreateWorkspaceMode; label: string }> = [
  { id: "clone", label: "--clone" },
  { id: "mount", label: "Bind mount" },
  { id: "readonly", label: "Read-only" },
];

export function NewSandboxSheet() {
  let logContainerRef: HTMLDivElement | undefined;
  let progressCardRef: HTMLDivElement | undefined;

  const isOpen = () => modalState.activeSheet === "new-sandbox";
  const selectedProfile = createMemo(() => getProfileById(createState.profile));
  const hideRepo = createMemo(() => selectedProfile()?.workspaceMode === "none");
  const showRepoOptional = createMemo(
    () => selectedProfile()?.defaultWorkspace !== "repo",
  );
  const showWorkspaceMode = createMemo(
    () => !hideRepo() && Boolean(createState.repoPath),
  );

  createEffect(() => {
    const count = createState.logs.length;
    if (count > 0 && logContainerRef) {
      logContainerRef.scrollTop = logContainerRef.scrollHeight;
    }
  });

  createEffect(() => {
    if (createState.status === "running" && progressCardRef) {
      progressCardRef.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  });

  const handleSubmit = (e: SubmitEvent) => {
    e.preventDefault();
    void submitNewSandbox();
  };

  const progressVariant = () => {
    if (createState.status === "done") return "success" as const;
    if (createState.status === "error") return "error" as const;
    return "shimmer" as const;
  };

  return (
    <Sheet
      open={isOpen()}
      onOpenChange={(open) => {
        if (!open) closeNewSandboxSheet();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <SheetTitle>New Sandbox</SheetTitle>
          <Button
            type="button"
            variant="secondary"
            size="icon"
            aria-label="Close"
            onClick={() => closeNewSandboxSheet()}
          >
            <X class="h-4 w-4" />
          </Button>
        </SheetHeader>

        <SheetBody>
          <form onSubmit={handleSubmit} class="flex flex-col gap-3.5">
            <div class="flex flex-col gap-1.5">
              <span class="text-[13px] font-semibold text-slate-300">
                Sandbox Type
              </span>
              <div
                class="grid grid-cols-3 gap-2"
                role="radiogroup"
                aria-label="Sandbox Type"
              >
                <For each={appState.profiles}>
                  {(profile) => {
                    const active = () => profile.id === createState.profile;
                    const subtitle = () =>
                      PROFILE_META_FALLBACK[profile.id]?.subtitle ||
                      profile.shortLabel ||
                      "";
                    return (
                      <button
                        type="button"
                        role="radio"
                        aria-checked={active() ? "true" : "false"}
                        disabled={createState.creating}
                        onClick={() =>
                          selectProfile(profile.id, { resetRepo: true })
                        }
                        class={cn(
                          "flex flex-col items-start gap-0.5 rounded-[11px] border px-2.5 py-2 text-left transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45",
                          active()
                            ? "border-accent bg-accent/12 text-foreground shadow-[inset_0_0_0_1px_rgba(56,189,248,0.25)]"
                            : "border-border bg-background text-muted-foreground hover:bg-secondary/70 hover:text-foreground",
                        )}
                      >
                        <span class="text-[13px] font-bold leading-snug text-foreground">
                          {profile.shortLabel || profile.label}
                        </span>
                        <span class="text-[11px] leading-tight text-muted-foreground">
                          {subtitle()}
                        </span>
                      </button>
                    );
                  }}
                </For>
              </div>
              <Show when={selectedProfile()?.description}>
                <p class="m-0 text-[12.5px] text-muted-foreground">
                  {selectedProfile()?.description}
                </p>
              </Show>
            </div>

            <Show when={!hideRepo()}>
              <label class="flex flex-col gap-1.5">
                <span class="text-[13px] font-semibold text-slate-300">
                  Repository{" "}
                  <Show when={showRepoOptional()}>
                    <span class="font-normal text-muted-foreground">
                      (optional)
                    </span>
                  </Show>
                </span>
                <NativeSelect
                  name="repoPath"
                  value={createState.repoPath}
                  disabled={createState.creating}
                  onChange={(e) => setNewRepoPath(e.currentTarget.value)}
                >
                  <Show
                    when={!appState.reposLoading || appState.repos.length > 0}
                    fallback={<option value="">Loading ~/code…</option>}
                  >
                    <option value="">No repo (empty workspace)</option>
                    <For each={appState.repos}>
                      {(repo) => (
                        <option value={repo.path}>
                          {repo.name}
                          {repo.branch ? ` (${repo.branch})` : ""}
                        </option>
                      )}
                    </For>
                  </Show>
                </NativeSelect>
              </label>
            </Show>

            <Show when={showWorkspaceMode()}>
              <div class="flex flex-col gap-1.5">
                <span class="text-[13px] font-semibold text-slate-300">
                  Workspace Mode
                </span>
                <div
                  class="grid grid-cols-3 gap-[3px] rounded-[10px] border border-border bg-background p-[3px]"
                  role="radiogroup"
                  aria-label="Workspace Mode"
                >
                  <For each={WORKSPACE_MODES}>
                    {(mode) => {
                      const active = () => createState.workspaceMode === mode.id;
                      return (
                        <button
                          type="button"
                          role="radio"
                          aria-checked={active() ? "true" : "false"}
                          disabled={createState.creating}
                          onClick={() => setWorkspaceMode(mode.id)}
                          class={cn(
                            "rounded-lg px-2.5 py-2 text-[13px] font-semibold transition-colors cursor-pointer disabled:cursor-not-allowed disabled:opacity-45",
                            active()
                              ? "bg-muted text-foreground"
                              : "text-muted-foreground hover:text-foreground",
                          )}
                        >
                          {mode.label}
                        </button>
                      );
                    }}
                  </For>
                </div>
              </div>
            </Show>

            <label class="flex flex-col gap-1.5">
              <span class="text-[13px] font-semibold text-slate-300">
                Sandbox Name{" "}
                <span class="font-normal text-muted-foreground">(optional)</span>
              </span>
              <Input
                name="name"
                type="text"
                value={createState.name}
                disabled={createState.creating}
                placeholder="Auto-generated if blank"
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                onInput={(e) => setNewName(e.currentTarget.value)}
              />
            </label>

            <div class="flex flex-col gap-1.5">
              <label for="new-sandbox-model" class="text-[13px] font-semibold text-slate-300">
                Model{" "}
                <span class="font-normal text-muted-foreground">(optional)</span>
              </label>
              <Input
                id="new-sandbox-model"
                name="model"
                type="text"
                value={createState.model}
                disabled={createState.creating}
                placeholder={
                  selectedProfile()?.defaultModel || "deepseek/deepseek-flash"
                }
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                onInput={(e) => setNewModel(e.currentTarget.value)}
              />
              <div class="flex flex-wrap gap-1.5">
                <For each={MODEL_PRESETS}>
                  {(preset) => (
                    <button
                      type="button"
                      disabled={createState.creating}
                      onClick={() => setNewModel(preset.value)}
                      class="rounded-full border border-border bg-secondary px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground active:bg-muted disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                    >
                      {preset.label}
                    </button>
                  )}
                </For>
              </div>
              <Show when={appState.unslothModels.length > 0}>
                <div class="mt-0.5 flex flex-wrap items-center gap-1.5">
                  <span class="mr-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                    Unsloth
                  </span>
                  <For each={appState.unslothModels}>
                    {(model) => (
                      <button
                        type="button"
                        disabled={createState.creating}
                        title={
                          model.loaded
                            ? `${model.id} (loaded)`
                            : `${model.id} (auto-loads on first prompt)`
                        }
                        onClick={() => setNewModel(model.spec)}
                        class="inline-flex items-center gap-1.5 rounded-full border border-border bg-secondary px-2.5 py-1 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground active:bg-muted disabled:cursor-not-allowed disabled:opacity-45 cursor-pointer"
                      >
                        <span
                          class={cn(
                            "h-[7px] w-[7px] shrink-0 rounded-full",
                            model.loaded
                              ? "bg-status-green shadow-[0_0_6px_rgba(52,211,153,0.7)]"
                              : "bg-muted-foreground/55",
                          )}
                        />
                        {model.displayName}
                      </button>
                    )}
                  </For>
                </div>
              </Show>
            </div>

            <Show when={createState.status !== "idle"}>
              <div
                ref={progressCardRef}
                aria-live="polite"
                class="flex flex-col gap-2 rounded-xl border border-border bg-[#080b12] px-3 py-2.5"
              >
                <div class="flex items-center justify-between gap-2.5 text-[13px] font-semibold">
                  <div class="flex min-w-0 items-center gap-2 text-foreground">
                    <Show when={createState.status === "running"}>
                      <Loader2 class="h-3.5 w-3.5 shrink-0 animate-spin text-accent" />
                    </Show>
                    <Show when={createState.status === "done"}>
                      <CheckCircle2 class="h-3.5 w-3.5 shrink-0 text-status-green" />
                    </Show>
                    <Show when={createState.status === "error"}>
                      <AlertCircle class="h-3.5 w-3.5 shrink-0 text-status-red" />
                    </Show>
                    <span class="truncate">{createState.step}</span>
                  </div>
                  <span class="shrink-0 font-mono text-xs text-muted-foreground">
                    {formatElapsed(createState.elapsedMs)}
                  </span>
                </div>

                <Progress
                  value={createState.progressPct}
                  minValue={0}
                  maxValue={100}
                  variant={progressVariant()}
                />

                <div
                  ref={logContainerRef}
                  class="flex max-h-[180px] flex-col gap-0.5 overflow-y-auto rounded-lg border border-border/70 bg-[#05070c] px-2.5 py-2 font-mono text-[11.5px] leading-[1.45]"
                >
                  <Show
                    when={createState.logs.length > 0}
                    fallback={
                      <span class="text-muted-foreground">
                        Waiting for sbx output…
                      </span>
                    }
                  >
                    <For each={createState.logs}>
                      {(entry) => (
                        <div
                          class={cn(
                            "log-line",
                            entry.stream === "system"
                              ? "log-system"
                              : entry.stream === "stderr"
                                ? "text-muted-foreground"
                                : "log-stdout",
                          )}
                        >
                          {entry.line}
                        </div>
                      )}
                    </For>
                  </Show>
                </div>
              </div>
            </Show>

            <Show when={createState.error}>
              <Alert variant="destructive">
                <AlertDescription class="whitespace-pre-wrap break-words">
                  {createState.error}
                </AlertDescription>
              </Alert>
            </Show>

            <Button
              type="submit"
              class="w-full"
              disabled={createState.creating}
            >
              <Show when={createState.creating}>
                <Loader2 class="h-4 w-4 animate-spin" />
              </Show>
              {createState.creating
                ? `Creating ${createState.creatingName || "sandbox VM"}…`
                : "Create Sandbox"}
            </Button>
          </form>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
