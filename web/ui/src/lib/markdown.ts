const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif)(?:[?#].*)?$/i;

const LOCALHOST_PREVIEW_URL_RE =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(\/[^\s<>()'"`]*)?$/i;

export interface PreviewLinkInfo {
  port: number;
  href: string;
  originalUrl: string;
}

export interface ImageFigureOptions {
  url: string;
  alt?: string;
  caption?: string;
  compact?: boolean;
}

export function escapeHtml(str: unknown): string {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function resolveChatImageSrc(
  rawSrc: unknown,
  sandboxName?: string | null
): string | null {
  const src = String(rawSrc || "").trim();
  if (!src) return null;
  if (/^https?:\/\/[^\s]+$/i.test(src)) return src;
  if (src.startsWith("/api/sandboxes/")) return src;
  if (!sandboxName) return null;

  let clean = src;
  if (clean.startsWith("file://")) {
    clean = clean.slice("file://".length);
  }
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(clean)) {
    return null;
  }
  if (!IMAGE_EXT_RE.test(clean)) {
    return null;
  }
  return `/api/sandboxes/${encodeURIComponent(sandboxName)}/image?path=${encodeURIComponent(clean)}`;
}

export function normalizeImagePathForCompare(rawPath: unknown): string {
  let clean = String(rawPath || "").trim();
  if (clean.startsWith("file://")) clean = clean.slice("file://".length);
  clean = clean.split("?")[0].split("#")[0];
  return clean.replace(/^\.\//, "");
}

export function extractMarkdownImagePaths(raw: unknown): Set<string> {
  const found = new Set<string>();
  if (!raw) return found;
  const withoutCode = String(raw)
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]+`/g, "");
  const re = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(withoutCode)) !== null) {
    const norm = normalizeImagePathForCompare(match[1]);
    if (norm) {
      found.add(norm);
      const base = norm.split("/").pop();
      if (base) found.add(base);
    }
  }
  return found;
}

export function resolvePreviewLink(
  rawUrl: unknown,
  sandboxName?: string | null
): PreviewLinkInfo | null {
  if (!sandboxName) return null;
  const trimmed = String(rawUrl || "").trim();
  const match = trimmed.match(LOCALHOST_PREVIEW_URL_RE);
  if (!match) return null;
  const port = Number(match[1]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  const pathPart = match[2] || "/";
  return {
    port,
    href: `/preview/${encodeURIComponent(sandboxName)}/${port}${pathPart}`,
    originalUrl: trimmed,
  };
}

export function renderImageFigure({
  url,
  alt,
  caption,
  compact = false,
}: ImageFigureOptions): string {
  const label = alt || caption || "Image";
  const capText = caption || alt || "";
  const figClass = compact ? "chat-image-figure compact" : "chat-image-figure";
  return `<figure class="${figClass}"><button type="button" class="chat-image-btn" data-lightbox-src="${escapeHtml(
    url
  )}" data-lightbox-alt="${escapeHtml(label)}"><img class="chat-image" src="${escapeHtml(
    url
  )}" alt="${escapeHtml(label)}" loading="lazy" /></button>${
    capText ? `<figcaption class="chat-image-caption">${escapeHtml(capText)}</figcaption>` : ""
  }</figure>`;
}

// Lightweight safe Markdown renderer (fenced code, inline code, images, links, bold/italic, lists, headings)
export function renderMarkdown(
  raw: unknown,
  opts?: { sandboxName?: string | null }
): string {
  if (!raw) return "";
  const sandboxName = opts?.sandboxName ?? null;

  const codeBlocks: Array<{ lang: string; code: string }> = [];
  let text = String(raw).replace(
    /```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g,
    (_, lang: string, code: string) => {
      const idx = codeBlocks.length;
      codeBlocks.push({ lang: lang || "code", code });
      return `\u0000CODEBLOCK_${idx}\u0000`;
    }
  );

  // Protect inline code spans before parsing images/links so backtick examples stay literal
  const inlineCodes: string[] = [];
  text = text.replace(/`([^`\n]+)`/g, (_, code: string) => {
    const idx = inlineCodes.length;
    inlineCodes.push(code);
    return `\u0000INLINECODE_${idx}\u0000`;
  });

  // Extract markdown images ![alt](src) before HTML escaping
  const imageBlocks: ImageFigureOptions[] = [];
  text = text.replace(
    /!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g,
    (full: string, alt: string, rawSrc: string, title?: string) => {
      const resolved = resolveChatImageSrc(rawSrc, sandboxName);
      if (!resolved) return full;
      const idx = imageBlocks.length;
      const fallbackName = rawSrc.split("?")[0].split("/").pop() || "";
      imageBlocks.push({
        url: resolved,
        alt: alt || title || fallbackName,
        caption: alt || title || fallbackName,
      });
      return `\n\u0000IMAGEBLOCK_${idx}\u0000\n`;
    }
  );

  // Extract markdown links [label](https?://...) and bare localhost URLs before escaping
  const linkBlocks: Array<{
    label: string;
    href: string;
    previewPort: number | null;
    isBare: boolean;
  }> = [];

  const pushLink = (
    label: string,
    rawHref: string,
    { isBare = false }: { isBare?: boolean } = {}
  ): string => {
    const preview = resolvePreviewLink(rawHref, sandboxName);
    const idx = linkBlocks.length;
    linkBlocks.push({
      label,
      href: preview ? preview.href : rawHref,
      previewPort: preview ? preview.port : null,
      isBare,
    });
    return `\u0000LINK_${idx}\u0000`;
  };

  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    (_, label: string, rawHref: string) => pushLink(label, rawHref, { isBare: false })
  );

  // Rewrite bare localhost/127.0.0.1/0.0.0.0 preview URLs (e.g. **http://localhost:8080/**)
  text = text.replace(
    /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{1,5}(?:\/[^\s<>()'"`*]*)?/gi,
    (matched: string) => {
      let clean = matched;
      let trailing = "";
      while (/[.,;:!?]$/.test(clean)) {
        trailing = clean.slice(-1) + trailing;
        clean = clean.slice(0, -1);
      }
      if (!resolvePreviewLink(clean, sandboxName)) return matched;
      return `${pushLink(clean, clean, { isBare: true })}${trailing}`;
    }
  );

  text = escapeHtml(text);

  // Headings
  text = text.replace(/^### (.+)$/gm, "<h3>$1</h3>");
  text = text.replace(/^## (.+)$/gm, "<h2>$1</h2>");
  text = text.replace(/^# (.+)$/gm, "<h1>$1</h1>");

  // Bold & italic
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  // Paragraphs & simple bullet lists
  const lines = text.split("\n");
  const out: string[] = [];
  let inList = false;
  let para: string[] = [];

  const flushPara = () => {
    if (para.length) {
      out.push(`<p>${para.join("<br>")}</p>`);
      para = [];
    }
  };
  const closeList = () => {
    if (inList) {
      out.push("</ul>");
      inList = false;
    }
  };

  for (const line of lines) {
    if (/^\u0000(?:CODEBLOCK|IMAGEBLOCK)_\d+\u0000$/.test(line.trim())) {
      flushPara();
      closeList();
      out.push(line.trim());
    } else if (/^<h[1-3]>/.test(line)) {
      flushPara();
      closeList();
      out.push(line);
    } else if (/^\s*[-*]\s+(.+)$/.test(line)) {
      flushPara();
      if (!inList) {
        out.push("<ul>");
        inList = true;
      }
      out.push(`<li>${line.replace(/^\s*[-*]\s+/, "")}</li>`);
    } else if (line.trim() === "") {
      flushPara();
      closeList();
    } else {
      closeList();
      para.push(line);
    }
  }
  flushPara();
  closeList();

  let html = out.join("");
  html = html.replace(/\u0000LINK_(\d+)\u0000/g, (_, idxStr: string) => {
    const lnk = linkBlocks[Number(idxStr)];
    if (!lnk) return "";
    if (lnk.previewPort != null) {
      const pillText = lnk.isBare ? "↗ Preview" : `↗ :${lnk.previewPort}`;
      return `<a class="preview-link" href="${escapeHtml(
        lnk.href
      )}" target="_blank" rel="noopener noreferrer">${escapeHtml(
        lnk.label
      )} <span class="preview-link-pill">${escapeHtml(pillText)}</span></a>`;
    }
    return `<a href="${escapeHtml(lnk.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(
      lnk.label
    )}</a>`;
  });
  html = html.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_, idxStr: string) => {
    const rawCode = inlineCodes[Number(idxStr)] ?? "";
    const preview = resolvePreviewLink(rawCode, sandboxName);
    if (preview) {
      return `<code>${escapeHtml(rawCode)}</code> <a class="preview-link-inline" href="${escapeHtml(
        preview.href
      )}" target="_blank" rel="noopener noreferrer">↗ Preview</a>`;
    }
    return `<code>${escapeHtml(rawCode)}</code>`;
  });
  html = html.replace(/\u0000IMAGEBLOCK_(\d+)\u0000/g, (_, idxStr: string) => {
    const img = imageBlocks[Number(idxStr)];
    return img ? renderImageFigure(img) : "";
  });
  html = html.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idxStr: string) => {
    const blk = codeBlocks[Number(idxStr)];
    if (!blk) return "";
    const safeCode = escapeHtml(blk.code.replace(/\n$/, ""));
    return `<div class="code-block"><div class="code-block-header"><span>${escapeHtml(
      blk.lang
    )}</span><button type="button" class="chip copy-code-btn">Copy</button></div><pre><code>${safeCode}</code></pre></div>`;
  });

  return html;
}
