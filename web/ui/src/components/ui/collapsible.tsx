import * as CollapsiblePrimitive from "@kobalte/core/collapsible";
import type { PolymorphicProps } from "@kobalte/core/polymorphic";
import { type ValidComponent, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export const Collapsible = CollapsiblePrimitive.Root;

export type CollapsibleTriggerProps<T extends ValidComponent = "button"> =
  CollapsiblePrimitive.CollapsibleTriggerProps<T> & {
    class?: string;
  };

export function CollapsibleTrigger<T extends ValidComponent = "button">(
  props: PolymorphicProps<T, CollapsibleTriggerProps<T>>,
) {
  const [local, others] = splitProps(props as CollapsibleTriggerProps, [
    "class",
  ]);
  return (
    <CollapsiblePrimitive.Trigger
      class={cn("cursor-pointer select-none", local.class)}
      {...others}
    />
  );
}

export type CollapsibleContentProps<T extends ValidComponent = "div"> =
  CollapsiblePrimitive.CollapsibleContentProps<T> & {
    class?: string;
  };

export function CollapsibleContent<T extends ValidComponent = "div">(
  props: PolymorphicProps<T, CollapsibleContentProps<T>>,
) {
  const [local, others] = splitProps(props as CollapsibleContentProps, [
    "class",
  ]);
  return (
    <CollapsiblePrimitive.Content
      class={cn("overflow-hidden", local.class)}
      {...others}
    />
  );
}
