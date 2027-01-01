import { Trash2, X } from "lucide-solid";
import { For, Show, createEffect, createSignal } from "solid-js";
import { Button } from "~/components/ui/button";
import { Input } from "~/components/ui/input";
import { Separator } from "~/components/ui/separator";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { cn } from "~/lib/cn";
import {
  activeSession,
  appState,
  chatState,
  closeSheet,
  deleteCurrentSandbox,
  loadUnslothModels,
  modalState,
  openConfirmDialog,
  openResetDialog,
  saveSandboxModel,
  triggerCompactSession,
} from "~/state/app-store";

const MODEL_PRESETS = [
  { label: "deepseek-flash", value: "deepseek/deepseek-flash" },
  { label: "deepseek-v4-pro", value: "deepseek/deepseek-v4-pro" },
  { label: "default", value: "" },
] as const;

export function SandboxSettingsSheet() {
  const [modelInput, setModelInput] = createSignal("");
  const [saving, setSaving] = createSignal(false);

  const isOpen = () => modalState.activeSheet === "menu";

  createEffect(() => {
    if (isOpen()) {
      const currentModel =
        activeSession()?.model || appState.currentSandbox?.model || "";
      setModelInput(currentModel);
      void loadUnslothModels();
    }
  });

  const handleSave = async (e: SubmitEvent) => {
    e.preventDefault();
    if (saving()) return;
    setSaving(true);
    try {
      const ok = await saveSandboxModel(modelInput());
      if (ok && modalState.activeSheet === "menu") {
        closeSheet();
      }
    } finally {
      setSaving(false);
    }
  };

  const handleCompact = () => {
    void triggerCompactSession();
    closeSheet();
  };

  const handleReset = () => {
    closeSheet();
    openResetDialog();
  };

  const handleDelete = () => {
    const name = appState.currentName;
    if (!name) return;
    closeSheet();
    openConfirmDialog({
      title: "Delete Sandbox",
      description: `Delete sandbox "${name}"? This stops and removes the microVM and deletes local chat history.`,
      confirmLabel: "Delete Sandbox",
      destructive: true,
      onConfirm: async () => {
        await deleteCurrentSandbox();
      },
    });
  };

  return (
    <Sheet
      open={isOpen()}
      onOpenChange={(open) => {
        if (!open) closeSheet();
      }}
    >
      <SheetContent>
        <SheetHeader>
          <SheetTitle>Sandbox Settings</SheetTitle>
          <Button
            type="button"
            variant="secondary"
            size="icon"
            aria-label="Close"
            onClick={() => closeSheet()}
          >
            <X class="h-4 w-4" />
          </Button>
        </SheetHeader>

        <SheetBody class="flex flex-col gap-3.5">
          <form onSubmit={handleSave} class="flex flex-col gap-3.5">
            <div class="flex flex-col gap-1.5">
              <label
                for="sandbox-settings-model"
                class="text-[13px] font-semibold text-slate-300"
              >
                Model
              </label>
              <Input
                id="sandbox-settings-model"
                type="text"
                value={modelInput()}
                placeholder="deepseek/deepseek-flash"
                autocomplete="off"
                autocapitalize="none"
                spellcheck={false}
                disabled={saving()}
                onInput={(e) => setModelInput(e.currentTarget.value)}
              />
              <div class="flex flex-wrap gap-1.5">
                <For each={MODEL_PRESETS}>
                  {(preset) => (
                    <button
                      type="button"
                      disabled={saving()}
                      onClick={() => setModelInput(preset.value)}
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
                        disabled={saving()}
                        title={
                          model.loaded
                            ? `${model.id} (loaded)`
                            : `${model.id} (auto-loads on first prompt)`
                        }
                        onClick={() => setModelInput(model.spec)}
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

            <Button type="submit" class="w-full" disabled={saving()}>
              {saving() ? "Saving…" : "Save Model Settings"}
            </Button>
          </form>

          <Separator class="my-0.5" />

          <div class="flex flex-col gap-2">
            <span class="text-[13px] font-semibold text-slate-300">
              Thread Context
            </span>
            <p class="m-0 text-[12.5px] leading-snug text-muted-foreground">
              Compact summarizes older turns to free context window; Reset
              starts a fresh context while keeping visible history.
            </p>
            <div class="grid grid-cols-2 gap-2">
              <Button
                type="button"
                variant="secondary"
                disabled={chatState.compacting}
                onClick={handleCompact}
              >
                {chatState.compacting ? "Compacting…" : "Compact Context"}
              </Button>
              <Button type="button" variant="secondary" onClick={handleReset}>
                Reset Context
              </Button>
            </div>
          </div>

          <Separator class="my-0.5" />

          <div class="flex flex-col gap-2.5">
            <p class="m-0 text-[12.5px] leading-snug text-muted-foreground">
              Stops keepalive, removes the microVM and Rex host entry, and
              deletes local chat history for this sandbox.
            </p>
            <Button
              type="button"
              variant="destructive"
              class="w-full"
              onClick={handleDelete}
            >
              <Trash2 class="h-4 w-4" />
              Delete Sandbox
            </Button>
          </div>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
