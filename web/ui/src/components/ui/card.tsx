import { type ComponentProps, splitProps } from "solid-js";
import { cn } from "~/lib/cn";

export function Card(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <div
      class={cn(
        "rounded-[14px] border border-border bg-card text-card-foreground",
        local.class,
      )}
      {...others}
    />
  );
}

export function CardHeader(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <div class={cn("flex flex-col gap-1.5 p-3.5", local.class)} {...others} />
  );
}

export function CardTitle(props: ComponentProps<"h3">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <h3
      class={cn(
        "m-0 text-[15px] font-bold leading-snug tracking-tight text-foreground",
        local.class,
      )}
      {...others}
    />
  );
}

export function CardDescription(props: ComponentProps<"p">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <p
      class={cn("m-0 text-[13px] text-muted-foreground", local.class)}
      {...others}
    />
  );
}

export function CardContent(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return <div class={cn("p-3.5 pt-0", local.class)} {...others} />;
}

export function CardFooter(props: ComponentProps<"div">) {
  const [local, others] = splitProps(props, ["class"]);
  return (
    <div class={cn("flex items-center p-3.5 pt-0", local.class)} {...others} />
  );
}
