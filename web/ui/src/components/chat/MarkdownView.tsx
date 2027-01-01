import { createMemo, onCleanup, onMount } from "solid-js";
import { showToast } from "~/components/ui/toast";
import { cn } from "~/lib/cn";
import { renderMarkdown } from "~/lib/markdown";
import { openLightbox } from "~/state/app-store";

export interface MarkdownViewProps {
  content: string;
  sandboxName?: string | null;
  class?: string;
}

export function MarkdownView(props: MarkdownViewProps) {
  let containerRef: HTMLDivElement | undefined;

  const html = createMemo(() =>
    renderMarkdown(props.content, { sandboxName: props.sandboxName }),
  );

  const handleClick = (e: MouseEvent) => {
    const target = e.target as HTMLElement | null;
    if (!target) return;

    const copyBtn = target.closest?.(".copy-code-btn") as HTMLElement | null;
    if (copyBtn) {
      const code =
        copyBtn.closest(".code-block")?.querySelector("code")?.textContent ?? "";
      navigator.clipboard?.writeText(code).then(
        () => showToast("Copied code"),
        () => showToast("Failed to copy code"),
      );
      return;
    }

    const lightboxBtn = target.closest?.("[data-lightbox-src]") as HTMLElement | null;
    if (lightboxBtn) {
      const src = lightboxBtn.getAttribute("data-lightbox-src") ?? "";
      const alt = lightboxBtn.getAttribute("data-lightbox-alt") ?? "";
      if (src) {
        openLightbox(src, alt);
      }
    }
  };

  onMount(() => {
    const el = containerRef;
    if (!el) return;

    const onImageError = (e: Event) => {
      const target = e.target as HTMLElement | null;
      if (target?.classList?.contains("chat-image")) {
        target.closest(".chat-image-figure")?.classList.add("broken");
      }
    };

    el.addEventListener("error", onImageError, true);
    onCleanup(() => {
      el.removeEventListener("error", onImageError, true);
    });
  });

  return (
    <div
      ref={containerRef}
      class={cn("prose-chat", props.class)}
      innerHTML={html()}
      onClick={handleClick}
    />
  );
}
