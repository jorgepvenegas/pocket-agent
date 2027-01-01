import { type VariantProps, cva } from "class-variance-authority";
import { type ComponentProps, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export const badgeVariants = cva(
  "inline-flex items-center gap-1 rounded-full border px-2 py-0.5 text-[11px] font-semibold leading-tight transition-colors",
  {
    variants: {
      variant: {
        default: "bg-secondary border-border text-muted-foreground",
        secondary: "bg-muted border-border text-foreground",
        outline: "bg-transparent border-border text-muted-foreground",
        destructive:
          "bg-destructive/15 border-destructive/35 text-destructive",
        success:
          "bg-status-green/10 border-status-green/35 text-status-green",
        warning:
          "bg-status-amber/10 border-status-amber/35 text-status-amber",
        info: "bg-accent/10 border-accent/35 text-accent",
        coding: "bg-sky-400/12 border-sky-400/38 text-sky-400",
        research: "bg-purple-400/12 border-purple-400/38 text-purple-400",
        family: "bg-emerald-400/12 border-emerald-400/38 text-emerald-400",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export type BadgeProps = ComponentProps<"span"> &
  VariantProps<typeof badgeVariants>;

export function Badge(props: BadgeProps) {
  const [local, others] = splitProps(props, ["variant", "class"]);

  return (
    <span
      class={cn(badgeVariants({ variant: local.variant }), local.class)}
      {...others}
    />
  );
}
