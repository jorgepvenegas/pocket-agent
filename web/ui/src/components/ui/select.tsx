import { ChevronDown } from "lucide-solid";
import { type ComponentProps, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export type NativeSelectProps = ComponentProps<"select"> & {
  wrapperClass?: string;
};

export function NativeSelect(props: NativeSelectProps) {
  const [local, others] = splitProps(props, [
    "class",
    "wrapperClass",
    "children",
  ]);

  return (
    <div class={cn("relative w-full", local.wrapperClass)}>
      <select
        class={cn(
          "h-10 w-full appearance-none rounded-[10px] border border-border bg-background py-2 pl-3 pr-9 text-base text-foreground outline-none transition-colors focus:border-accent focus-visible:ring-2 focus-visible:ring-ring/30 disabled:cursor-not-allowed disabled:opacity-45",
          local.class,
        )}
        {...others}
      >
        {local.children}
      </select>
      <ChevronDown
        aria-hidden="true"
        class="pointer-events-none absolute right-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
      />
    </div>
  );
}
