import type { PolymorphicProps } from "@kobalte/core/polymorphic";
import * as SeparatorPrimitive from "@kobalte/core/separator";
import { type ValidComponent, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export type SeparatorProps<T extends ValidComponent = "hr"> =
  SeparatorPrimitive.SeparatorRootProps<T> & {
    class?: string;
  };

export function Separator<T extends ValidComponent = "hr">(
  props: PolymorphicProps<T, SeparatorProps<T>>,
) {
  const [local, others] = splitProps(props as SeparatorProps, [
    "class",
    "orientation",
  ]);

  return (
    <SeparatorPrimitive.Root
      orientation={local.orientation ?? "horizontal"}
      class={cn(
        "m-0 shrink-0 border-none bg-border data-[orientation=horizontal]:h-px data-[orientation=horizontal]:w-full data-[orientation=vertical]:h-full data-[orientation=vertical]:w-px",
        local.class,
      )}
      {...others}
    />
  );
}
