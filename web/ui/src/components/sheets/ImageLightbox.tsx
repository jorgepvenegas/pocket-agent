import { ExternalLink, X } from "lucide-solid";
import { Show } from "solid-js";
import { Button, buttonVariants } from "~/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogHeader,
  DialogTitle,
} from "~/components/ui/dialog";
import { cn } from "~/lib/cn";
import { closeLightbox, modalState } from "~/state/app-store";

export function ImageLightbox() {
  const isOpen = () => modalState.lightbox.open;

  return (
    <Dialog
      open={isOpen()}
      onOpenChange={(open) => {
        if (!open) closeLightbox();
      }}
    >
      <DialogContent class="max-w-[96vw] max-h-[92dvh] sm:max-w-[960px]">
        <DialogHeader class="gap-2.5">
          <DialogTitle class="min-w-0 flex-1 truncate text-[13px] font-medium text-muted-foreground">
            {modalState.lightbox.alt || "Image preview"}
          </DialogTitle>
          <div class="flex shrink-0 items-center gap-1.5">
            <Show when={modalState.lightbox.src}>
              <a
                href={modalState.lightbox.src}
                target="_blank"
                rel="noopener noreferrer"
                class={cn(
                  buttonVariants({ variant: "ghost", size: "sm" }),
                  "no-underline",
                )}
              >
                <ExternalLink class="h-3.5 w-3.5" />
                Open
              </a>
            </Show>
            <Button
              type="button"
              variant="secondary"
              size="icon"
              aria-label="Close"
              onClick={() => closeLightbox()}
            >
              <X class="h-4 w-4" />
            </Button>
          </div>
        </DialogHeader>

        <div class="flex flex-1 items-center justify-center overflow-auto bg-[#060910] p-2.5">
          <Show when={modalState.lightbox.src}>
            <img
              src={modalState.lightbox.src}
              alt={modalState.lightbox.alt || ""}
              class="block max-h-[78dvh] max-w-full rounded-lg object-contain"
            />
          </Show>
        </div>
      </DialogContent>
    </Dialog>
  );
}
