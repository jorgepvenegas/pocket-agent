import type { PolymorphicProps } from "@kobalte/core/polymorphic";
import * as TabsPrimitive from "@kobalte/core/tabs";
import { type ValidComponent, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export const Tabs = TabsPrimitive.Root;

export type TabsListProps<T extends ValidComponent = "div"> =
  TabsPrimitive.TabsListProps<T> & {
    class?: string;
  };

export function TabsList<T extends ValidComponent = "div">(
  props: PolymorphicProps<T, TabsListProps<T>>,
) {
  const [local, others] = splitProps(props as TabsListProps, ["class"]);
  return (
    <TabsPrimitive.List
      class={cn(
        "relative grid w-full auto-cols-fr grid-flow-col items-center gap-0.5 rounded-[10px] border border-border bg-background p-[3px]",
        local.class,
      )}
      {...others}
    />
  );
}

export type TabsTriggerProps<T extends ValidComponent = "button"> =
  TabsPrimitive.TabsTriggerProps<T> & {
    class?: string;
  };

export function TabsTrigger<T extends ValidComponent = "button">(
  props: PolymorphicProps<T, TabsTriggerProps<T>>,
) {
  const [local, others] = splitProps(props as TabsTriggerProps, ["class"]);
  return (
    <TabsPrimitive.Trigger
      class={cn(
        "inline-flex items-center justify-center whitespace-nowrap rounded-lg px-2.5 py-2 text-[13px] font-semibold text-muted-foreground transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 data-[selected]:bg-muted data-[selected]:text-foreground",
        local.class,
      )}
      {...others}
    />
  );
}

export type TabsContentProps<T extends ValidComponent = "div"> =
  TabsPrimitive.TabsContentProps<T> & {
    class?: string;
  };

export function TabsContent<T extends ValidComponent = "div">(
  props: PolymorphicProps<T, TabsContentProps<T>>,
) {
  const [local, others] = splitProps(props as TabsContentProps, ["class"]);
  return (
    <TabsPrimitive.Content
      class={cn("mt-2 focus-visible:outline-none", local.class)}
      {...others}
    />
  );
}
