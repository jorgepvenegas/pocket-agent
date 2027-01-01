import * as ToastPrimitive from "@kobalte/core/toast";
import { Portal } from "solid-js/web";
import { cn } from "~/lib/cn";

export function showToast(message: string, durationMs = 2400): void {
  ToastPrimitive.toaster.show((props) => (
    <ToastPrimitive.Root
      toastId={props.toastId}
      duration={durationMs}
      class={cn(
        "pointer-events-auto flex max-w-[90vw] items-center justify-center rounded-full border border-border bg-muted px-3.5 py-2 text-center text-[13px] font-semibold text-foreground shadow-[0_8px_24px_rgba(0,0,0,0.45)]",
      )}
    >
      <ToastPrimitive.Description class="m-0 leading-snug">
        {message}
      </ToastPrimitive.Description>
    </ToastPrimitive.Root>
  ));
}

export function Toaster() {
  return (
    <Portal>
      <ToastPrimitive.Region
        limit={3}
        duration={2400}
        swipeDirection="down"
        class="pointer-events-none fixed inset-x-0 bottom-[calc(env(safe-area-inset-bottom,0px)+74px)] z-[80] flex flex-col items-center px-4"
      >
        <ToastPrimitive.List class="m-0 flex list-none flex-col items-center gap-2 p-0" />
      </ToastPrimitive.Region>
    </Portal>
  );
}
