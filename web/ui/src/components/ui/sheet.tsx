import * as DialogPrimitive from "@kobalte/core/dialog";
import type { PolymorphicProps } from "@kobalte/core/polymorphic";
import {
  type ComponentProps,
  type JSX,
  type ValidComponent,
  splitProps,
} from "solid-js";
import { cn } from "~/lib/cn";

export const Sheet = DialogPrimitive.Root;
export const SheetTrigger = DialogPrimitive.Trigger;
export const SheetClose = DialogPrimitive.CloseButton;

export type SheetContentProps<T extends ValidComponent = "div"> =
  DialogPrimitive.DialogContentProps<T> & {
    size?: "default" | "tall";
    class?: string;
    children?: JSX.Element;
  };

export function SheetContent<T extends ValidComponent = "div">(
  props: PolymorphicProps<T, SheetContentProps<T>>,
) {
  const [local, others] = splitProps(props as SheetContentProps, [
    "size",
    "class",
    "children",
  ]);

  return (
    <DialogPrimitive.Portal>
      <DialogPrimitive.Overlay class="fixed inset-0 z-50 bg-black/65 backdrop-blur-xs" />
      <div class="fixed inset-0 z-50 flex items-end justify-center sm:items-center sm:p-5">
        <DialogPrimitive.Content
          class={cn(
            "relative z-50 flex w-full flex-col overflow-hidden rounded-t-2xl border border-b-0 border-border bg-card text-card-foreground shadow-2xl pb-safe focus:outline-none sm:max-w-[540px] sm:rounded-2xl sm:border-b sm:pb-0",
            local.size === "tall" ? "h-[88dvh]" : "max-h-[90dvh]",
            local.class,
          )}
          {...others}
        >
          {local.children}
        </DialogPrimitive.Content>
      </div>
    </DialogPrimitive.Portal>
  );
}

export function SheetHeader(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <div
      class={cn(
        "flex shrink-0 items-center justify-between gap-2 border-b border-border px-3.5 py-3",
        local.class,
      )}
      {...others}
    />
  );
}

export type SheetTitleProps<T extends ValidComponent = "h3"> =
  DialogPrimitive.DialogTitleProps<T> & {
    class?: string;
  };

export function SheetTitle<T extends ValidComponent = "h3">(
  props: PolymorphicProps<T, SheetTitleProps<T>>,
) {
  const [local, others] = splitProps(props as SheetTitleProps, ["class"]);
  return (
    <DialogPrimitive.Title
      class={cn("m-0 text-base font-bold leading-snug text-foreground", local.class)}
      {...others}
    />
  );
}

export type SheetDescriptionProps<T extends ValidComponent = "p"> =
  DialogPrimitive.DialogDescriptionProps<T> & {
    class?: string;
  };

export function SheetDescription<T extends ValidComponent = "p">(
  props: PolymorphicProps<T, SheetDescriptionProps<T>>,
) {
  const [local, others] = splitProps(props as SheetDescriptionProps, ["class"]);
  return (
    <DialogPrimitive.Description
      class={cn("m-0 text-xs text-muted-foreground", local.class)}
      {...others}
    />
  );
}

export function SheetBody(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <div
      class={cn("flex-1 overflow-y-auto p-3.5", local.class)}
      {...others}
    />
  );
}

export function SheetFooter(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <div
      class={cn(
        "shrink-0 border-t border-border bg-background px-3 py-2.5",
        local.class,
      )}
      {...others}
    />
  );
}
