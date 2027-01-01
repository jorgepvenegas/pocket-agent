import { type ComponentProps, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export type TextareaProps = ComponentProps<"textarea">;

export function Textarea(props: TextareaProps) {
  const [local, others] = splitProps(props, ["class"]);

  return (
    <textarea
      class={cn(
        "flex min-h-[40px] w-full rounded-xl border border-border bg-card px-3 py-2 text-base leading-[1.35] text-foreground placeholder:text-muted-foreground outline-none transition-colors resize-none focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45",
        local.class,
      )}
      {...others}
    />
  );
}
