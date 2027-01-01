import * as ButtonPrimitive from "@kobalte/core/button";
import type { PolymorphicProps } from "@kobalte/core/polymorphic";
import { type VariantProps, cva } from "class-variance-authority";
import { type JSX, type ValidComponent, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export const buttonVariants = cva(
  "inline-flex items-center justify-center gap-1.5 whitespace-nowrap font-semibold transition-colors cursor-pointer select-none focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none disabled:opacity-45 [&_svg]:pointer-events-none [&_svg]:shrink-0",
  {
    variants: {
      variant: {
        default:
          "bg-primary text-primary-foreground hover:bg-primary/90 active:opacity-85",
        secondary:
          "bg-secondary text-secondary-foreground border border-border hover:bg-muted active:bg-muted",
        ghost: "text-foreground hover:bg-secondary active:bg-muted",
        outline:
          "border border-border bg-transparent text-foreground hover:bg-secondary active:bg-muted",
        destructive:
          "bg-destructive/15 text-destructive border border-destructive/35 hover:bg-destructive/25 active:bg-destructive/30",
        link: "text-accent underline-offset-4 hover:underline",
      },
      size: {
        default: "h-10 px-3.5 py-2 text-sm rounded-[10px]",
        sm: "h-8 px-2.5 text-[13px] rounded-[9px]",
        xs: "h-7 px-2.5 text-xs rounded-[7px]",
        icon: "h-[34px] w-[34px] p-0 rounded-[9px] shrink-0",
        "icon-sm": "h-7 w-7 p-0 rounded-[7px] shrink-0",
      },
    },
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export type ButtonProps<T extends ValidComponent = "button"> =
  ButtonPrimitive.ButtonRootProps<T> &
    VariantProps<typeof buttonVariants> & {
      class?: string;
      children?: JSX.Element;
    };

export function Button<T extends ValidComponent = "button">(
  props: PolymorphicProps<T, ButtonProps<T>>,
) {
  const [local, others] = splitProps(props as ButtonProps, [
    "variant",
    "size",
    "class",
  ]);

  return (
    <ButtonPrimitive.Root
      class={cn(
        buttonVariants({ variant: local.variant, size: local.size }),
        local.class,
      )}
      {...others}
    />
  );
}
