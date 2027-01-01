import { type VariantProps, cva } from "class-variance-authority";
import { type ComponentProps, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export const alertVariants = cva(
  "relative w-full rounded-[10px] border px-3 py-2.5 text-[12.5px] leading-snug",
  {
    variants: {
      variant: {
        default: "bg-secondary/60 border-border text-foreground",
        info: "bg-accent/12 border-accent/35 text-[#bae6fd]",
        warning: "bg-status-amber/12 border-status-amber/35 text-[#fde68a]",
        destructive:
          "bg-destructive/14 border-destructive/40 text-destructive-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export type AlertProps = ComponentProps<"div"> &
  VariantProps<typeof alertVariants>;

export function Alert(props: AlertProps) {
  const [local, others] = splitProps(props, ["variant", "class"]);

  return (
    <div
      role="alert"
      class={cn(alertVariants({ variant: local.variant }), local.class)}
      {...others}
    />
  );
}

export function AlertTitle(props: ComponentProps<"h5">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <h5
      class={cn("m-0 mb-1 font-semibold leading-none tracking-tight", local.class)}
      {...others}
    />
  );
}

export function AlertDescription(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <div
      class={cn("text-[12.5px] leading-relaxed [&_p]:leading-relaxed", local.class)}
      {...others}
    />
  );
}
