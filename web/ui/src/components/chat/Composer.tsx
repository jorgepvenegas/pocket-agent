import { ArrowUp, Image, Square, X } from "lucide-solid";
import { For, Show, createEffect, createMemo } from "solid-js";
import { Button } from "~/components/ui/button";
import { Textarea } from "~/components/ui/textarea";
import { cn } from "~/lib/cn";
import {
  addPendingImageFiles,
  cancelActiveTurn,
  chatState,
  composerState,
  removePendingImage,
  sendPrompt,
  setDraftText,
  setWhenBusy,
} from "~/state/app-store";

export function Composer() {
  let fileInputRef: HTMLInputElement | undefined;
  let textareaRef: HTMLTextAreaElement | undefined;

  const isSteer = createMemo(
    () => chatState.busy && composerState.whenBusy === "steer",
  );

  const placeholder = createMemo(() => {
    if (!chatState.busy) return "Message agent…";
    return isSteer()
      ? "Steer agent after current step…"
      : "Queue follow-up message…";
  });

  const sendLabel = createMemo(() => {
    if (!chatState.busy) return "Send";
    return isSteer() ? "Steer now" : "Queue follow-up";
  });

  const sendTitle = createMemo(() => {
    if (!chatState.busy) return "Send";
    return isSteer() ? "Steer agent mid-turn" : "Queue follow-up";
  });

  const autoGrow = () => {
    const el = textareaRef;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
  };

  // Keep height synced when draftText changes programmatically (e.g. cleared after submit)
  createEffect(() => {
    void composerState.draftText;
    queueMicrotask(autoGrow);
  });

  const handleSubmit = async (e?: Event) => {
    e?.preventDefault();
    await sendPrompt();
  };

  const handleKeyDown = (e: KeyboardEvent) => {
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.isComposing &&
      window.innerWidth >= 640
    ) {
      e.preventDefault();
      void handleSubmit();
    }
  };

  const handlePaste = (e: ClipboardEvent) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files: File[] = [];
    for (const item of Array.from(items)) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length > 0) {
      e.preventDefault();
      void addPendingImageFiles(files);
    }
  };

  const handleFileChange = (e: Event) => {
    const input = e.currentTarget as HTMLInputElement;
    if (input.files && input.files.length > 0) {
      void addPendingImageFiles(input.files);
      input.value = "";
    }
  };

  return (
    <div>
      {/* Busy mode bar (Queue vs Steer) */}
      <Show when={chatState.busy}>
        <div class="mb-1.5 flex items-center justify-between gap-2 px-0.5">
          <span class="text-[11.5px] text-muted-foreground">
            Running · next message:
          </span>
          <div
            class="inline-flex gap-0.5 rounded-lg border border-border bg-card p-0.5"
            role="radiogroup"
            aria-label="Submission mode while busy"
          >
            <button
              type="button"
              role="radio"
              aria-checked={composerState.whenBusy === "followUp"}
              class={cn(
                "min-h-[26px] cursor-pointer rounded-md px-2.5 py-[3px] text-xs font-semibold transition-colors",
                composerState.whenBusy === "followUp"
                  ? "bg-muted text-foreground"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setWhenBusy("followUp")}
            >
              Queue
            </button>
            <button
              type="button"
              role="radio"
              aria-checked={composerState.whenBusy === "steer"}
              class={cn(
                "min-h-[26px] cursor-pointer rounded-md px-2.5 py-[3px] text-xs font-semibold transition-colors",
                composerState.whenBusy === "steer"
                  ? "bg-status-amber/20 text-[#fde68a]"
                  : "text-muted-foreground hover:text-foreground",
              )}
              onClick={() => setWhenBusy("steer")}
            >
              Steer
            </button>
          </div>
        </div>
      </Show>

      {/* Pending image attachments */}
      <Show when={composerState.pendingImages.length > 0}>
        <div class="flex flex-nowrap gap-2 overflow-x-auto px-0.5 pb-2">
          <For each={composerState.pendingImages}>
            {(img) => (
              <div class="relative size-[60px] shrink-0 overflow-hidden rounded-[10px] border border-border bg-secondary">
                <img
                  src={img.dataUrl}
                  alt={img.name}
                  class="block size-full object-cover"
                />
                <button
                  type="button"
                  class="absolute right-0.5 top-0.5 flex size-5 cursor-pointer items-center justify-center rounded-full border border-border bg-background/85 text-foreground transition-colors hover:bg-destructive/80"
                  aria-label="Remove image"
                  onClick={() => removePendingImage(img.id)}
                >
                  <X class="size-3" />
                </button>
              </div>
            )}
          </For>
        </div>
      </Show>

      {/* Composer form */}
      <form
        class="flex items-end gap-2"
        onSubmit={(e) => void handleSubmit(e)}
      >
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          class="hidden"
          onChange={handleFileChange}
        />

        <Button
          type="button"
          variant="secondary"
          size="icon"
          class="size-10 rounded-xl text-muted-foreground hover:text-foreground"
          title="Attach image"
          aria-label="Attach image"
          onClick={() => fileInputRef?.click()}
        >
          <Image class="size-[18px]" />
        </Button>

        <Textarea
          ref={textareaRef}
          rows={1}
          value={composerState.draftText}
          placeholder={placeholder()}
          autocomplete="off"
          autocapitalize="sentences"
          spellcheck={true}
          class="max-h-[140px] min-h-[40px] flex-1 py-[9px]"
          onInput={(e) => {
            setDraftText(e.currentTarget.value);
            autoGrow();
          }}
          onKeyDown={handleKeyDown}
          onPaste={handlePaste}
        />

        <Button
          type="submit"
          variant="default"
          size="icon"
          disabled={composerState.submitting}
          aria-label={sendLabel()}
          title={sendTitle()}
          class={cn(
            "size-10 rounded-xl",
            isSteer() && "bg-amber-600 text-white hover:bg-amber-500",
          )}
        >
          <ArrowUp class="size-[18px]" />
        </Button>

        <Show when={chatState.busy}>
          <Button
            type="button"
            variant="destructive"
            size="icon"
            class="size-10 rounded-xl"
            aria-label="Stop"
            title="Stop active turn"
            onClick={() => void cancelActiveTurn()}
          >
            <Square class="size-3.5 fill-current" />
          </Button>
        </Show>
      </form>
    </div>
  );
}
