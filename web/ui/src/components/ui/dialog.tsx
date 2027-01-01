import * as DialogPrimitive from "@kobalte/core/dialog";
import type { PolymorphicProps } from "@kobalte/core/polymorphic";
import { X } from "lucide-solid";
import {
  type ComponentProps,
  type JSX,
  Show,
  type ValidComponent,
  splitProps,
} from "solid-js";
import { cn } from "~/lib/cn";

export const Dialog = DialogPrimitive.Root;
export const DialogTrigger = DialogPrimitive.Trigger;
export const DialogClose = DialogPrimitive.CloseButton;

export type DialogContentProps<T extends ValidComponent = "div"> =
  DialogPrimitive.DialogContentProps<T> & {
    class?: string;
    children?: JSX.Element;
    showCloseButton?: boolean;
  };

export function DialogContent<T extends ValidComponent = "div">(
  props: PolymorphicProps<T, DialogContentProps<T>>,
) {
  const [local, others] = splitProps(props as DialogContentProps, [
    "class",
    "children",
    "showCloseButton",
  ]);

  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay class="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs" />
      <div class="fixed inset-0 z-50 flex items-center justify-center p-3.5 sm:p-5">
        <DialogPrimitive.Content
          class={cn(
            "relative z-50 flex w-full max-w-lg max-h-[92dvh] flex-col overflow-hidden rounded-[14px] border border-border bg-card text-card-foreground shadow-2xl focus:outline-none",
            local.class,
          )}
          {...others}
        >
          {local.children}
          <Show when={local.showCloseButton}>
            <DialogPrimitive.CloseButton
              aria-label="Close"
              class="absolute right-3 top-3 inline-flex h-8 w-8 items-center justify-center rounded-lg border border-border bg-secondary text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              <X class="h-4 w-4" />
            </DialogPrimitive.CloseButton>
          </Show>
        </DialogPrimitive.Content>
      </div>
    </DialogPrimitive.Portal>
  );
}

export function DialogHeader(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <div
      class={cn(
        "flex shrink-0 items-center justify-between gap-2.5 border-b border-border px-3.5 py-2.5",
        local.class,
      )}
      {...others}
    />
  );
}

export function DialogFooter(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <div
      class={cn(
        "flex shrink-0 items-center justify-end gap-2 border-t border-border bg-background px-3.5 py-2.5",
        local.class,
      )}
      {...others}
    />
  );
}

export type DialogTitleProps<T extends ValidComponent = "h2"> =
  DialogPrimitive.DialogTitleProps<T> & {
    class?: string;
  };

export function DialogTitle<T extends ValidComponent = "h2">(
  props: PolymorphicProps<T, DialogTitleProps<T>>,
) {
  const [local, others] = splitProps(props as DialogTitleProps, ["class"]);
  return (
    <DialogPrimitive.Title
      class={cn("m-0 text-base font-bold leading-snug text-foreground", local.class)}
      {...others}
    />
  );
}

export type DialogDescriptionProps<T extends ValidComponent = "p"> =
  DialogPrimitive.DialogDescriptionProps<T> & {
    class?: string;
  };

export function DialogDescription<T extends ValidComponent = "p">(
  props: PolymorphicProps<T, DialogDescriptionProps<T>>,
) {
  const [local, others] = splitProps(props as DialogDescriptionProps, [
    "class",
  ]);
  return (
    <DialogPrimitive.Description
      class={cn("m-0 text-[13px] text-muted-foreground", local.class)}
      {...others}
    />
  );
}
