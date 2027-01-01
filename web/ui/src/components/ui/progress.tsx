import type { PolymorphicProps } from "@kobalte/core/polymorphic";
import * as ProgressPrimitive from "@kobalte/core/progress";
import { type JSX, type ValidComponent, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export type ProgressProps<T extends ValidComponent = "div"> =
  ProgressPrimitive.ProgressRootProps<T> & {
    class?: string;
    trackClass?: string;
    fillClass?: string;
    variant?: "default" | "success" | "error" | "shimmer";
    children?: JSX.Element;
  };

export function Progress<T extends ValidComponent = "div">(
  props: PolymorphicProps<T, ProgressProps<T>>,
) {
  const [local, others] = splitProps(props as ProgressProps, [
    "class",
    "trackClass",
    "fillClass",
    "variant",
    "children",
  ]);

  const fillVariantClass = () => {
    switch (local.variant) {
      case "success":
        return "bg-status-green";
      case "error":
        return "bg-status-red";
      case "shimmer":
        return "bg-[linear-gradient(90deg,var(--primary),var(--accent),#818cf8)] bg-[length:200%_100%] animate-progress-shimmer";
      default:
        return "bg-accent";
    }
  };

  return (
    <ProgressPrimitive.Root
      class={cn("flex w-full flex-col gap-1.5", local.class)}
      {...others}
    >
      {local.children}
      <ProgressPrimitive.Track
        class={cn(
          "h-[5px] w-full overflow-hidden rounded-full bg-secondary",
          local.trackClass,
        )}
      >
        <ProgressPrimitive.Fill
          class={cn(
            "h-full w-[var(--kb-progress-fill-width)] rounded-full transition-[width] duration-300 ease-out",
            fillVariantClass(),
            local.fillClass,
          )}
        />
      </ProgressPrimitive.Track>
    </ProgressPrimitive.Root>
  );
}
