import { Loader2, X } from "lucide-solid";
import { Show, createSignal } from "solid-js";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { closeConfirmDialog, modalState } from "~/state/app-store";

export function ConfirmDialog() {
  const [busy, setBusy] = createSignal(false);

  const isOpen = () => modalState.confirmDialog.open;

  const handleConfirm = async () => {
    if (busy()) return;
    const handler = modalState.confirmDialog.onConfirm;
    setBusy(true);
    try {
      await handler?.();
    } finally {
      setBusy(false);
      closeConfirmDialog();
    }
  };

  return (
    <Dialog
      open={isOpen()}
      onOpenChange={(open) => {
        if (!open && !busy()) closeConfirmDialog();
      }}
    >
      <DialogContent class="max-w-md">
        <DialogHeader>
          <DialogTitle>{modalState.confirmDialog.title}</DialogTitle>
          <Button
            type="button"
            variant="secondary"
            size="icon"
            aria-label="Close"
            disabled={busy()}
            onClick={() => closeConfirmDialog()}
          >
            <X class="h-4 w-4" />
          </Button>
        </DialogHeader>

        <Show when={modalState.confirmDialog.description}>
          <div class="p-3.5">
            <DialogDescription class="leading-relaxed">
              {modalState.confirmDialog.description}
            </DialogDescription>
          </div>
        </Show>

        <DialogFooter>
          <Button
            type="button"
            variant="secondary"
            size="sm"
            disabled={busy()}
            onClick={() => closeConfirmDialog()}
          >
            {modalState.confirmDialog.cancelLabel || "Cancel"}
          </Button>
          <Button
            type="button"
            variant={
              modalState.confirmDialog.destructive ? "destructive" : "default"
            }
            size="sm"
            disabled={busy()}
            onClick={() => void handleConfirm()}
          >
            <Show when={busy()}>
              <Loader2 class="h-3.5 w-3.5 animate-spin" />
            </Show>
            {modalState.confirmDialog.confirmLabel || "Confirm"}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
