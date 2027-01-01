import type { PublishedPortInfo, SandboxPortsOverview } from "@shared/types.ts";
import { Copy, ExternalLink, RefreshCw, X } from "lucide-solid";
import { For, Show, createEffect, createMemo, createSignal } from "solid-js";
import { Alert, AlertDescription } from "~/components/ui/alert";
import { Badge } from "~/components/ui/badge";
import { Button, buttonVariants } from "~/components/ui/button";
import { Card } from "~/components/ui/card";
import { Input } from "~/components/ui/input";
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from "~/components/ui/sheet";
import { showToast } from "~/components/ui/toast";
import {
  deleteUnpublishPort,
  fetchPorts,
  postPublishPort,
  setSandboxKeepalive,
} from "~/lib/api";
import { cn } from "~/lib/cn";
import { appState, closeSheet, modalState } from "~/state/app-store";

const QUICK_PORTS = ["3000", "5173", "8000", "8080"] as const;

export function PortsSheet() {
  let portInputRef: HTMLInputElement | undefined;
  let requestSeq = 0;

  const [data, setData] = createSignal<SandboxPortsOverview | null>(null);
  const [loading, setLoading] = createSignal(false);
  const [error, setError] = createSignal<string | null>(null);
  const [keepaliveBusy, setKeepaliveBusy] = createSignal(false);
  const [portInput, setPortInput] = createSignal("");
  const [publishing, setPublishing] = createSignal(false);
  const [unpublishingPort, setUnpublishingPort] = createSignal<number | null>(
    null,
  );

  const isOpen = () => modalState.activeSheet === "ports";

  const loadPorts = async () => {
    const name = appState.currentName;
    if (!name) return;
    const seq = ++requestSeq;
    setLoading(true);
    setError(null);
    try {
      const res = await fetchPorts(name);
      if (seq !== requestSeq || appState.currentName !== name) return;
      setData(res);
    } catch (err) {
      if (seq !== requestSeq) return;
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (seq === requestSeq) {
        setLoading(false);
      }
    }
  };

  createEffect(() => {
    const open = isOpen();
    const name = appState.currentName;
    if (open && name) {
      void loadPorts();
    } else if (!open) {
      setError(null);
    }
  });

  const vmRunning = createMemo(() => data()?.vmStatus === "running");
  const keepaliveActive = createMemo(() => Boolean(data()?.keepaliveActive));
  const listening = createMemo(() => data()?.listening ?? []);
  const published = createMemo(() => data()?.published ?? []);
  const publishedMap = createMemo(() => {
    const map = new Map<number, PublishedPortInfo>();
    for (const p of published()) {
      map.set(p.sandboxPort, p);
    }
    return map;
  });

  const subtitleText = createMemo(() => {
    const d = data();
    if (!d) return "";
    return [
      d.vmStatus === "running" ? "VM running" : `VM ${d.vmStatus || "stopped"}`,
      d.keepaliveActive ? "keepalive on" : "auto-stops after 30s idle",
    ].join(" · ");
  });

  const copyPreviewUrl = (previewUrl: string) => {
    const fullUrl =
      typeof location !== "undefined"
        ? `${location.origin}${previewUrl}`
        : previewUrl;
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(fullUrl).then(
        () => showToast("Copied preview URL"),
        () => showToast(fullUrl),
      );
    } else {
      showToast(fullUrl);
    }
  };

  const handleToggleKeepalive = async () => {
    const name = appState.currentName;
    if (!name || keepaliveBusy()) return;
    const enable = !keepaliveActive();
    setKeepaliveBusy(true);
    try {
      await setSandboxKeepalive(name, enable);
      showToast(enable ? "Keepalive active" : "Keepalive stopped");
      await loadPorts();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 3500);
    } finally {
      setKeepaliveBusy(false);
    }
  };

  const handlePublishPort = async (e: SubmitEvent) => {
    e.preventDefault();
    const name = appState.currentName;
    if (!name || publishing()) return;
    const port = Number(portInput().trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
      showToast("Enter a valid port (1–65535)");
      return;
    }
    setPublishing(true);
    try {
      await postPublishPort(name, port);
      setPortInput("");
      showToast(`Published port ${port}`);
      await loadPorts();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 3800);
    } finally {
      setPublishing(false);
    }
  };

  const handleUnpublish = async (port: number) => {
    const name = appState.currentName;
    if (!name || unpublishingPort() === port) return;
    setUnpublishingPort(port);
    try {
      await deleteUnpublishPort(name, port);
      showToast(`Unpublished port ${port}`);
      await loadPorts();
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 3500);
    } finally {
      setUnpublishingPort(null);
    }
  };

  return (
    <Sheet
      open={isOpen()}
      onOpenChange={(open) => {
        if (!open) closeSheet();
      }}
    >
      <SheetContent size="tall" class="sm:max-w-[680px]">
        <SheetHeader>
          <div class="min-w-0 flex-1">
            <SheetTitle>Web Previews</SheetTitle>
            <Show when={subtitleText()}>
              <SheetDescription class="truncate">
                {subtitleText()}
              </SheetDescription>
            </Show>
          </div>
          <div class="flex shrink-0 items-center gap-1.5">
            <Button
              type="button"
              variant="secondary"
              size="icon"
              title="Refresh ports"
              aria-label="Refresh ports"
              disabled={loading()}
              onClick={() => void loadPorts()}
            >
              <RefreshCw class={cn("h-4 w-4", loading() && "animate-spin")} />
            </Button>
            <Button
              type="button"
              variant="secondary"
              size="icon"
              aria-label="Close"
              onClick={() => closeSheet()}
            >
              <X class="h-4 w-4" />
            </Button>
          </div>
        </SheetHeader>

        <SheetBody class="flex flex-col gap-4">
          <Show when={loading() && !data()}>
            <div class="flex flex-col items-center justify-center py-10 text-center text-sm text-muted-foreground">
              Checking sandbox ports…
            </div>
          </Show>

          <Show when={error()}>
            <Alert variant="destructive">
              <AlertDescription>{error()}</AlertDescription>
            </Alert>
          </Show>

          <Show when={data()}>
            {(overview) => (
              <>
                <Card class="flex items-center justify-between gap-3 rounded-xl bg-background p-3">
                  <div class="flex min-w-0 flex-1 flex-col gap-1">
                    <div class="flex items-center gap-2 text-sm font-semibold text-foreground">
                      <span
                        class={cn(
                          "h-2 w-2 shrink-0 rounded-full",
                          vmRunning()
                            ? "bg-status-green shadow-[0_0_6px_rgba(52,211,153,0.6)]"
                            : "bg-muted-foreground/60",
                        )}
                      />
                      <span>
                        {vmRunning()
                          ? "Sandbox Running"
                          : `Sandbox ${overview().vmStatus || "Stopped"}`}
                      </span>
                    </div>
                    <p class="m-0 text-[12.5px] leading-snug text-muted-foreground">
                      {keepaliveActive()
                        ? "Keepalive is active — web servers stay running while you browse."
                        : "Sandbox auto-stops 30s after idle. Enable keepalive or open a preview to keep web servers alive."}
                    </p>
                  </div>
                  <Button
                    type="button"
                    variant={keepaliveActive() ? "secondary" : "default"}
                    size="sm"
                    disabled={keepaliveBusy()}
                    onClick={() => void handleToggleKeepalive()}
                  >
                    {keepaliveBusy()
                      ? keepaliveActive()
                        ? "Stopping…"
                        : "Starting…"
                      : keepaliveActive()
                        ? "Stop Keepalive"
                        : vmRunning()
                          ? "Keep Alive"
                          : "Wake VM"}
                  </Button>
                </Card>

                <section class="flex flex-col gap-2">
                  <h4 class="m-0 text-[13px] font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                    Listening Inside Sandbox
                  </h4>
                  <Show
                    when={listening().length > 0}
                    fallback={
                      <div class="rounded-[10px] border border-dashed border-border bg-background px-3 py-2.5 text-[13px] leading-relaxed text-muted-foreground">
                        <Show
                          when={vmRunning()}
                          fallback="The sandbox VM is stopped, so any background web servers stopped with it. Wake the VM or ask the agent to serve the app again."
                        >
                          No web servers are currently listening inside this
                          sandbox. Ask the agent to start a server (bound to{" "}
                          <code class="rounded bg-secondary px-1 py-0.5 font-mono text-xs text-foreground">
                            0.0.0.0
                          </code>
                          ), then tap refresh.
                        </Show>
                      </div>
                    }
                  >
                    <div class="flex flex-col gap-2">
                      <For each={listening()}>
                        {(item) => {
                          const isLive = () =>
                            Boolean(publishedMap().get(item.port)?.active);
                          return (
                            <div class="flex items-center justify-between gap-2.5 rounded-[11px] border border-border bg-background px-3 py-2.5">
                              <div class="flex min-w-0 flex-1 flex-col gap-1">
                                <div class="flex items-center gap-1.5 text-[13.5px] font-semibold">
                                  <span class="shrink-0 rounded-[7px] border border-accent/30 bg-accent/12 px-1.5 py-0.5 font-mono text-[12.5px] font-bold text-accent">
                                    :{item.port}
                                  </span>
                                  <span class="truncate text-foreground">
                                    {item.process || "tcp server"}
                                  </span>
                                  <Show when={isLive()}>
                                    <Badge variant="success">live</Badge>
                                  </Show>
                                </div>
                                <div class="truncate font-mono text-[11.5px] text-muted-foreground">
                                  {item.bindAddress} · {item.previewUrl}
                                </div>
                              </div>
                              <div class="flex shrink-0 items-center gap-1.5">
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="xs"
                                  onClick={() => copyPreviewUrl(item.previewUrl)}
                                >
                                  <Copy class="h-3 w-3" />
                                  Copy
                                </Button>
                                <a
                                  href={item.previewUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  class={cn(
                                    buttonVariants({
                                      variant: "default",
                                      size: "xs",
                                    }),
                                    "no-underline",
                                  )}
                                >
                                  Open
                                  <ExternalLink class="h-3 w-3" />
                                </a>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </Show>
                </section>

                <Show when={published().length > 0}>
                  <section class="flex flex-col gap-2">
                    <h4 class="m-0 text-[13px] font-semibold uppercase tracking-[0.04em] text-muted-foreground">
                      Published Ports
                    </h4>
                    <div class="flex flex-col gap-2">
                      <For each={published()}>
                        {(port) => {
                          const hostInfo = () =>
                            port.active && port.hostPort
                              ? `${port.hostIp || "127.0.0.1"}:${port.hostPort}`
                              : "inactive (starts on open)";
                          return (
                            <div class="flex items-center justify-between gap-2.5 rounded-[11px] border border-border bg-background px-3 py-2.5">
                              <div class="flex min-w-0 flex-1 flex-col gap-1">
                                <div class="flex items-center gap-1.5 text-[13.5px] font-semibold">
                                  <span class="shrink-0 rounded-[7px] border border-accent/30 bg-accent/12 px-1.5 py-0.5 font-mono text-[12.5px] font-bold text-accent">
                                    :{port.sandboxPort}
                                  </span>
                                  <Badge
                                    variant={
                                      port.active ? "success" : "default"
                                    }
                                  >
                                    {port.active ? "published" : "inactive"}
                                  </Badge>
                                </div>
                                <div class="truncate font-mono text-[11.5px] text-muted-foreground">
                                  {hostInfo()}
                                </div>
                              </div>
                              <div class="flex shrink-0 items-center gap-1.5">
                                <Button
                                  type="button"
                                  variant="secondary"
                                  size="xs"
                                  onClick={() => copyPreviewUrl(port.previewUrl)}
                                >
                                  <Copy class="h-3 w-3" />
                                  Copy
                                </Button>
                                <a
                                  href={port.previewUrl}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  class={cn(
                                    buttonVariants({
                                      variant: "default",
                                      size: "xs",
                                    }),
                                    "no-underline",
                                  )}
                                >
                                  Open
                                  <ExternalLink class="h-3 w-3" />
                                </a>
                                <Button
                                  type="button"
                                  variant="destructive"
                                  size="icon-sm"
                                  aria-label={`Unpublish port ${port.sandboxPort}`}
                                  disabled={
                                    unpublishingPort() === port.sandboxPort
                                  }
                                  onClick={() =>
                                    void handleUnpublish(port.sandboxPort)
                                  }
                                >
                                  <X class="h-3.5 w-3.5" />
                                </Button>
                              </div>
                            </div>
                          );
                        }}
                      </For>
                    </div>
                  </section>
                </Show>
              </>
            )}
          </Show>
        </SheetBody>

        <SheetFooter>
          <form onSubmit={handlePublishPort} class="flex flex-col gap-2">
            <div class="flex flex-wrap items-center gap-1.5">
              <span class="mr-0.5 text-[11px] font-semibold uppercase tracking-wide text-muted-foreground">
                Quick port
              </span>
              <For each={QUICK_PORTS}>
                {(preset) => (
                  <button
                    type="button"
                    onClick={() => {
                      setPortInput(preset);
                      portInputRef?.focus();
                    }}
                    class="rounded-full border border-border bg-secondary px-2.5 py-0.5 text-xs text-muted-foreground transition-colors hover:bg-muted hover:text-foreground cursor-pointer"
                  >
                    {preset}
                  </button>
                )}
              </For>
            </div>
            <div class="flex items-center gap-2">
              <Input
                ref={portInputRef}
                type="number"
                min="1"
                max="65535"
                inputmode="numeric"
                value={portInput()}
                placeholder="Port number (e.g. 8080)"
                autocomplete="off"
                class="flex-1 bg-card"
                onInput={(e) => setPortInput(e.currentTarget.value)}
              />
              <Button type="submit" size="sm" disabled={publishing()}>
                {publishing() ? "Publishing…" : "Publish"}
              </Button>
            </div>
          </form>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
