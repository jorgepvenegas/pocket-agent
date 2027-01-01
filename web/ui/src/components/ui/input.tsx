import { type ComponentProps, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export type InputProps = ComponentProps<"input">;

export function Input(props: InputProps) {
  const [local, others] = splitProps(props, ["class"]);

  return (
    <input
      class={cn(
        "flex h-10 w-full rounded-[10px] border border-border bg-background px-3 py-2 text-base text-foreground placeholder:text-muted-foreground outline-none transition-colors focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45",
        local.class,
      )}
      {...others}
    />
  );
}
