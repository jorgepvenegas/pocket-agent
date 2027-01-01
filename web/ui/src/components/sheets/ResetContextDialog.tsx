import { Loader2, X } from "lucide-solid";
import { Show, createEffect, createSignal } from "solid-js";
import { Button } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { Textarea } from "~/components/ui/textarea";
import {
  closeResetDialog,
  modalState,
  triggerResetSession,
} from "~/state/app-store";

export function ResetContextDialog() {
  const [handoff, setHandoff] = createSignal("");
  const [submitting, setSubmitting] = createSignal(false);

  const isOpen = () => modalState.resetDialogOpen;

  createEffect(() => {
    if (isOpen()) {
      setHandoff("");
    }
  });

  const handleSubmit = async (e: SubmitEvent) => {
    e.preventDefault();
    if (submitting()) return;
    setSubmitting(true);
    try {
      await triggerResetSession(handoff());
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Dialog
      open={isOpen()}
      onOpenChange={(open) => {
        if (!open && !submitting()) closeResetDialog();
      }}
    >
      <DialogContent>
        <DialogHeader>
          <DialogTitle>Reset Context</DialogTitle>
          <Button
            type="button"
            variant="secondary"
            size="icon"
            aria-label="Close"
            disabled={submitting()}
            onClick={() => closeResetDialog()}
          >
            <X class="h-4 w-4" />
          </Button>
        </DialogHeader>

        <form onSubmit={handleSubmit} class="flex flex-col">
          <div class="flex flex-col gap-3 p-3.5">
            <DialogDescription>
              Start a fresh context window while keeping visible history.
              Optionally carry over a short handoff note for the next turn.
            </DialogDescription>
            <Textarea
              rows={3}
              value={handoff()}
              placeholder="Optional handoff note to carry into the fresh context…"
              disabled={submitting()}
              class="min-h-[84px] bg-background"
              onInput={(e) => setHandoff(e.currentTarget.value)}
            />
          </div>

          <DialogFooter>
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={submitting()}
              onClick={() => closeResetDialog()}
            >
              Cancel
            </Button>
            <Button type="submit" size="sm" disabled={submitting()}>
              <Show when={submitting()}>
                <Loader2 class="h-3.5 w-3.5 animate-spin" />
              </Show>
              {submitting() ? "Resetting…" : "Reset Context"}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
