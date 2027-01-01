import { describe, expect, it } from "vitest";
import {
  escapeHtml,
  extractMarkdownImagePaths,
  normalizeImagePathForCompare,
  renderImageFigure,
  renderMarkdown,
  resolveChatImageSrc,
  resolvePreviewLink,
} from "~/lib/markdown";

describe("escapeHtml", () => {
  it("escapes HTML metacharacters", () => {
    expect(escapeHtml(`<script>alert("x&y")</script>`)).toBe(
      "&lt;script&gt;alert(&quot;x&amp;y&quot;)&lt;/script&gt;",
    );
  });

  it("handles nullish and numeric values", () => {
    expect(escapeHtml(null)).toBe("");
    expect(escapeHtml(undefined)).toBe("");
    expect(escapeHtml(42)).toBe("42");
  });
});

describe("resolveChatImageSrc", () => {
  it("returns null for empty input", () => {
    expect(resolveChatImageSrc("", "box")).toBeNull();
    expect(resolveChatImageSrc("   ", "box")).toBeNull();
    expect(resolveChatImageSrc(null, "box")).toBeNull();
  });

  it("passes through http(s) and sandbox API URLs unchanged", () => {
    expect(resolveChatImageSrc("https://example.com/chart.png", null)).toBe(
      "https://example.com/chart.png",
    );
    expect(resolveChatImageSrc("http://cdn.test/img.webp", "box")).toBe(
      "http://cdn.test/img.webp",
    );
    expect(
      resolveChatImageSrc("/api/sandboxes/my-box/image?path=a.png", null),
    ).toBe("/api/sandboxes/my-box/image?path=a.png");
  });

  it("resolves sandbox-local image paths and strips file:// prefix", () => {
    expect(resolveChatImageSrc("charts/plot.png", "dev box")).toBe(
      "/api/sandboxes/dev%20box/image?path=charts%2Fplot.png",
    );
    expect(
      resolveChatImageSrc("file:///workspace/out/screen.jpeg?v=1", "box1"),
    ).toBe(
      "/api/sandboxes/box1/image?path=%2Fworkspace%2Fout%2Fscreen.jpeg%3Fv%3D1",
    );
    expect(resolveChatImageSrc("./diagram.svg", "box1")).toBe(
      "/api/sandboxes/box1/image?path=.%2Fdiagram.svg",
    );
  });

  it("rejects missing sandboxName, non-image extensions, and unsafe protocols", () => {
    expect(resolveChatImageSrc("charts/plot.png", null)).toBeNull();
    expect(resolveChatImageSrc("notes/readme.md", "box1")).toBeNull();
    expect(resolveChatImageSrc("javascript:alert(1).png", "box1")).toBeNull();
    expect(resolveChatImageSrc("data:image/png;base64,abc", "box1")).toBeNull();
  });
});

describe("extractMarkdownImagePaths", () => {
  it("normalizes image paths and adds basenames while ignoring code spans/blocks", () => {
    const md = [
      "Here is a chart: ![Sales](./output/sales.png?cache=1#top)",
      'And another: ![Photo](file:///tmp/photo.jpg "Title")',
      "Inline example `![Ignored](inline.png)` should not match.",
      "```md",
      "![Also Ignored](fenced/block.png)",
      "```",
    ].join("\n");

    const paths = extractMarkdownImagePaths(md);
    expect(paths.has("output/sales.png")).toBe(true);
    expect(paths.has("sales.png")).toBe(true);
    expect(paths.has("/tmp/photo.jpg")).toBe(true);
    expect(paths.has("photo.jpg")).toBe(true);
    expect(paths.has("inline.png")).toBe(false);
    expect(paths.has("fenced/block.png")).toBe(false);
    expect(paths.has("block.png")).toBe(false);
  });

  it("returns empty set for empty input and normalizes paths consistently", () => {
    expect(extractMarkdownImagePaths("").size).toBe(0);
    expect(normalizeImagePathForCompare("file://./dir/a.png?x=1#y")).toBe(
      "dir/a.png",
    );
  });
});

describe("resolvePreviewLink", () => {
  it("rewrites localhost, 127.0.0.1, 0.0.0.0, and [::1] URLs for a sandbox", () => {
    expect(resolvePreviewLink("http://localhost:8080", "my-box")).toEqual({
      port: 8080,
      href: "/preview/my-box/8080/",
      originalUrl: "http://localhost:8080",
    });

    expect(
      resolvePreviewLink("http://127.0.0.1:3000/api/health?ok=1", "dev box"),
    ).toEqual({
      port: 3000,
      href: "/preview/dev%20box/3000/api/health?ok=1",
      originalUrl: "http://127.0.0.1:3000/api/health?ok=1",
    });

    expect(resolvePreviewLink("https://0.0.0.0:5173/app", "box")).toEqual({
      port: 5173,
      href: "/preview/box/5173/app",
      originalUrl: "https://0.0.0.0:5173/app",
    });

    expect(resolvePreviewLink("http://[::1]:4321/", "box")).toEqual({
      port: 4321,
      href: "/preview/box/4321/",
      originalUrl: "http://[::1]:4321/",
    });
  });

  it("returns null without sandboxName, on non-localhost hosts, or invalid ports", () => {
    expect(resolvePreviewLink("http://localhost:3000", null)).toBeNull();
    expect(resolvePreviewLink("https://example.com:3000", "box")).toBeNull();
    expect(resolvePreviewLink("http://localhost:0", "box")).toBeNull();
    expect(resolvePreviewLink("http://localhost:70000", "box")).toBeNull();
  });
});

describe("renderMarkdown", () => {
  it("returns empty string for empty input", () => {
    expect(renderMarkdown("")).toBe("");
    expect(renderMarkdown(null)).toBe("");
  });

  it("renders fenced code blocks with language header and Copy button", () => {
    const html = renderMarkdown("```ts\nconst x = 1 < 2;\n```");
    expect(html).toContain('<div class="code-block">');
    expect(html).toContain("<span>ts</span>");
    expect(html).toContain('<button type="button" class="chip copy-code-btn">Copy</button>');
    expect(html).toContain("<pre><code>const x = 1 &lt; 2;</code></pre>");
  });

  it("renders inline code and appends preview link for localhost URLs", () => {
    const html = renderMarkdown(
      "Run `npm test` and open `http://localhost:5173/dashboard`.",
      { sandboxName: "dev-box" },
    );
    expect(html).toContain("<code>npm test</code>");
    expect(html).toContain(
      '<code>http://localhost:5173/dashboard</code> <a class="preview-link-inline" href="/preview/dev-box/5173/dashboard" target="_blank" rel="noopener noreferrer">↗ Preview</a>',
    );
  });

  it("rewrites bare localhost URLs and markdown localhost links", () => {
    const html = renderMarkdown(
      "Server ready at **http://localhost:8080/app.** or [Open App](http://127.0.0.1:3000/home) and [Docs](https://example.com).",
      { sandboxName: "box-1" },
    );

    expect(html).toContain(
      '<strong><a class="preview-link" href="/preview/box-1/8080/app" target="_blank" rel="noopener noreferrer">http://localhost:8080/app <span class="preview-link-pill">↗ Preview</span></a>.</strong>',
    );
    expect(html).toContain(
      '<a class="preview-link" href="/preview/box-1/3000/home" target="_blank" rel="noopener noreferrer">Open App <span class="preview-link-pill">↗ :3000</span></a>',
    );
    expect(html).toContain(
      '<a href="https://example.com" target="_blank" rel="noopener noreferrer">Docs</a>',
    );
  });

  it("renders markdown images into lightbox figures and keeps unresolved paths literal", () => {
    const html = renderMarkdown(
      "![Chart](plots/trend.png)\n![Unresolved](notes.txt)",
      { sandboxName: "research-1" },
    );
    expect(html).toContain('class="chat-image-figure"');
    expect(html).toContain(
      'data-lightbox-src="/api/sandboxes/research-1/image?path=plots%2Ftrend.png"',
    );
    expect(html).toContain('alt="Chart"');
    expect(html).toContain('<figcaption class="chat-image-caption">Chart</figcaption>');
    expect(html).toContain("![Unresolved](notes.txt)");
  });

  it("renders headings, bold, italic, and bullet lists", () => {
    const md = [
      "# Title",
      "## Section",
      "### Sub",
      "This is **bold** and *italic*.",
      "",
      "- first item",
      "* second item",
    ].join("\n");
    const html = renderMarkdown(md);
    expect(html).toContain("<h1>Title</h1>");
    expect(html).toContain("<h2>Section</h2>");
    expect(html).toContain("<h3>Sub</h3>");
    expect(html).toContain("<p>This is <strong>bold</strong> and <em>italic</em>.</p>");
    expect(html).toContain("<ul><li>first item</li><li>second item</li></ul>");
  });

  it("escapes XSS payloads in text, links, and image attributes", () => {
    const html = renderMarkdown(
      `<script>alert(1)</script> [click](javascript:alert(1)) !["><img src=x onerror=alert(1)>](https://example.com/a.png)`,
      { sandboxName: "box" },
    );
    expect(html).not.toContain("<script>");
    expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain("onerror=alert(1)>");
    expect(html).toContain("&quot;&gt;&lt;img src=x onerror=alert(1)&gt;");
  });

  it("supports compact image figures via renderImageFigure", () => {
    const fig = renderImageFigure({
      url: "/api/sandboxes/b/image?path=a.png",
      alt: "Preview",
      compact: true,
    });
    expect(fig).toContain('class="chat-image-figure compact"');
  });
});
