import * as CheckboxPrimitive from "@kobalte/core/checkbox";
import { Check } from "lucide-solid";
import { type JSX, Show, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export type CheckboxProps = {
  checked?: boolean;
  defaultChecked?: boolean;
  onChange?: (checked: boolean) => void;
  label?: JSX.Element;
  children?: JSX.Element;
  class?: string;
  id?: string;
  disabled?: boolean;
  name?: string;
  value?: string;
};

export function Checkbox(props: CheckboxProps) {
  const [local, others] = splitProps(props, [
    "label",
    "children",
    "class",
    "id",
  ]);

  const labelContent = () => local.label ?? local.children;

  return (
    <CheckboxPrimitive.Root
      class={cn(
        "inline-flex items-center gap-2 text-[12.5px] text-muted-foreground cursor-pointer select-none data-[disabled]:cursor-not-allowed data-[disabled]:opacity-45",
        local.class,
      )}
      {...others}
    >
      <CheckboxPrimitive.Input id={local.id} class="peer" />
      <CheckboxPrimitive.Control class="flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border border-border bg-background text-primary-foreground transition-colors data-[checked]:border-accent data-[checked]:bg-primary peer-focus-visible:outline-none peer-focus-visible:ring-2 peer-focus-visible:ring-ring">
        <CheckboxPrimitive.Indicator class="flex items-center justify-center">
          <Check class="h-3 w-3 stroke-[3]" />
        </CheckboxPrimitive.Indicator>
      </CheckboxPrimitive.Control>
      <Show when={labelContent()}>
        <CheckboxPrimitive.Label class="cursor-pointer select-none text-[12.5px] text-muted-foreground">
          {labelContent()}
        </CheckboxPrimitive.Label>
      </Show>
    </CheckboxPrimitive.Root>
  );
}
