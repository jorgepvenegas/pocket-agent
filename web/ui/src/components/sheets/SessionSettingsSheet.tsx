import { Archive, X } from "lucide-solid";
import { createEffect, createSignal } from "solid-js";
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
import {
  activeSession,
  archiveCurrentSession,
  chatState,
  closeSheet,
  modalState,
  openConfirmDialog,
  renameCurrentSession,
} from "~/state/app-store";

export function SessionSettingsSheet() {
  let titleInputRef: HTMLInputElement | undefined;

  const [titleInput, setTitleInput] = createSignal("");
  const [saving, setSaving] = createSignal(false);

  const isOpen = () => modalState.activeSheet === "session";

  createEffect(() => {
    if (isOpen()) {
      setTitleInput(activeSession()?.title || "");
      queueMicrotask(() => {
        titleInputRef?.focus();
      });
    }
  });

  const handleSave = async (e: SubmitEvent) => {
    e.preventDefault();
    if (saving()) return;
    setSaving(true);
    try {
      await renameCurrentSession(titleInput());
    } finally {
      setSaving(false);
    }
  };

  const handleArchive = () => {
    const label =
      activeSession()?.title ||
      (chatState.sessionId != null ? `Thread ${chatState.sessionId}` : "this thread");
    closeSheet();
    openConfirmDialog({
      title: "Archive Thread",
      description: `Archive thread "${label}"? If it is the last thread, a fresh thread is started automatically.`,
      confirmLabel: "Archive Thread",
      destructive: true,
      onConfirm: async () => {
        await archiveCurrentSession();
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
          <SheetTitle>Thread Settings</SheetTitle>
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
            <label class="flex flex-col gap-1.5">
              <span class="text-[13px] font-semibold text-slate-300">
                Thread Title
              </span>
              <Input
                ref={titleInputRef}
                type="text"
                maxlength={80}
                value={titleInput()}
                placeholder="Main"
                autocomplete="off"
                disabled={saving()}
                onInput={(e) => setTitleInput(e.currentTarget.value)}
              />
            </label>
            <Button type="submit" class="w-full" disabled={saving()}>
              {saving() ? "Saving…" : "Save Title"}
            </Button>
          </form>

          <Separator class="my-0.5" />

          <div class="flex flex-col gap-2.5">
            <p class="m-0 text-[12.5px] leading-snug text-muted-foreground">
              Removes this thread from the sandbox tab bar. If it is the last
              thread, a fresh thread is started automatically.
            </p>
            <Button
              type="button"
              variant="destructive"
              class="w-full"
              onClick={handleArchive}
            >
              <Archive class="h-4 w-4" />
              Archive Thread
            </Button>
          </div>
        </SheetBody>
      </SheetContent>
    </Sheet>
  );
}
