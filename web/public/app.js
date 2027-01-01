// Mobile-first PWA frontend for sbx-web (powered by @earendil-works/pi-durable)

const state = {
  view: "home", // "home" | "chat"
  health: null,
  providerBannerDismissed: false,
  sandboxes: [],
  profiles: [],
  repos: [],
  unslothModels: [],
  currentName: null,
  currentSandbox: null,
  sessionId: null,
  sessions: [],
  liveMessages: [],
  earlierMessages: [],
  hasEarlier: false,
  beforeEntryId: null,
  loadingEarlier: false,
  contextUsage: null,
  totalCostUsd: 0,
  contextExpanded: false,
  busy: false,
  whenBusy: "followUp", // "followUp" | "steer"
  queue: [],
  retry: null,
  compacting: false,
  compactions: [],
  compactionFailure: null,
  runFailure: null,
  canContinue: false,
  statusMessage: null,
  pendingRequestId: null,
  submitting: false,
  retryTimer: null,
  sse: null,
  sseSessionId: null,
  logs: [],
  pendingImages: [],
  homeTimer: null,
  newForm: {
    profile: "coding",
    workspaceMode: "clone", // "clone" | "mount" | "readonly"
    modelTouched: false,
    creating: false,
  },
};

const PROFILE_META_FALLBACK = {
  coding: { shortLabel: "Coding", hint: "Send a prompt below — runs continue even if you lock your phone." },
  research: { shortLabel: "Research", hint: "Ask a question to investigate, compare sources, analyze data, or generate charts." },
  family: { shortLabel: "Family", hint: "Ask about meal plans, grocery lists, trips, shopping comparisons, school help, or attach a photo." },
};

function getProfileById(id) {
  if (!id) return null;
  return state.profiles.find((p) => p.id === id) || null;
}

function profileShortLabel(id) {
  const p = getProfileById(id);
  if (p) return p.shortLabel || p.label;
  return PROFILE_META_FALLBACK[id]?.shortLabel || id;
}

function profileBadgeClass(id) {
  if (id === "coding" || id === "research" || id === "family") {
    return `badge badge-profile-${id}`;
  }
  return "badge badge-agent";
}

const $ = (id) => document.getElementById(id);

// --- Utilities ---

function escapeHtml(str) {
  return String(str ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function generateRequestId() {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `req-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

function relativeTime(ts) {
  if (!ts) return "";
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 10) return "now";
  if (diff < 60) return `${diff}s`;
  if (diff < 3600) return `${Math.floor(diff / 60)}m`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h`;
  return `${Math.floor(diff / 86400)}d`;
}

function formatTokensCompact(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num <= 0) return "0";
  if (num < 1000) return String(Math.round(num));
  if (num < 999_500) {
    const k = num / 1000;
    return `${k.toFixed(1).replace(/\.0$/, "")}K`;
  }
  const m = num / 1_000_000;
  const str = m >= 10 ? m.toFixed(1) : m.toFixed(2);
  return `${str.replace(/\.?0+$/, "")}M`;
}

function formatTokensFull(n) {
  const num = Number(n);
  if (!Number.isFinite(num) || num < 0) return "0";
  return Math.round(num).toLocaleString();
}

function formatCostUsd(cost) {
  const num = Number(cost);
  if (!Number.isFinite(num) || num <= 0) return "";
  if (num < 0.0001) return "<$0.0001";
  if (num < 0.01) return `$${num.toFixed(4)}`;
  if (num < 1) return `$${num.toFixed(3)}`;
  return `$${num.toFixed(2)}`;
}

let toastTimer = null;
function showToast(msg, ms = 2600) {
  const el = $("toast");
  el.textContent = msg;
  el.classList.remove("hidden");
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.add("hidden"), ms);
}

async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { "Content-Type": "application/json", ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function sessionQuery(sessionId = state.sessionId) {
  return sessionId != null ? `?session=${encodeURIComponent(String(sessionId))}` : "";
}

function getAllMessages() {
  if (!state.earlierMessages.length) {
    return state.liveMessages;
  }
  const liveIds = new Set(state.liveMessages.map((m) => m.id));
  const liveEntryIds = new Set(
    state.liveMessages.filter((m) => typeof m.entryId === "number").map((m) => m.entryId)
  );
  const keptEarlier = state.earlierMessages.filter((m) => {
    if (liveIds.has(m.id)) return false;
    if (typeof m.entryId === "number" && liveEntryIds.has(m.entryId)) return false;
    return true;
  });
  return [...keptEarlier, ...state.liveMessages];
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|gif|svg|avif)(?:[?#].*)?$/i;

function resolveChatImageSrc(rawSrc, sandboxName) {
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

function normalizeImagePathForCompare(rawPath) {
  let clean = String(rawPath || "").trim();
  if (clean.startsWith("file://")) clean = clean.slice("file://".length);
  clean = clean.split("?")[0].split("#")[0];
  return clean.replace(/^\.\//, "");
}

function extractMarkdownImagePaths(raw) {
  const found = new Set();
  if (!raw) return found;
  const withoutCode = String(raw)
    .replace(/```[\s\S]*?```/g, "")
    .replace(/`[^`\n]+`/g, "");
  const re = /!\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let match;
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

function renderImageFigure({ url, alt, caption, compact = false }) {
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

const LOCALHOST_PREVIEW_URL_RE =
  /^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):(\d{1,5})(\/[^\s<>()'"`]*)?$/i;

function resolvePreviewLink(rawUrl, sandboxName) {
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

// Lightweight safe Markdown renderer (fenced code, inline code, images, links, bold/italic, lists, headings)
function renderMarkdown(raw, opts = {}) {
  if (!raw) return "";
  const sandboxName = opts.sandboxName ?? state.currentName;
  const codeBlocks = [];
  let text = String(raw).replace(/```([a-zA-Z0-9_-]*)\n([\s\S]*?)```/g, (_, lang, code) => {
    const idx = codeBlocks.length;
    codeBlocks.push({ lang: lang || "code", code });
    return `\u0000CODEBLOCK_${idx}\u0000`;
  });

  // Protect inline code spans before parsing images/links so backtick examples stay literal
  const inlineCodes = [];
  text = text.replace(/`([^`\n]+)`/g, (_, code) => {
    const idx = inlineCodes.length;
    inlineCodes.push(code);
    return `\u0000INLINECODE_${idx}\u0000`;
  });

  // Extract markdown images ![alt](src) before HTML escaping
  const imageBlocks = [];
  text = text.replace(/!\[([^\]]*)\]\(([^)\s]+)(?:\s+"([^"]*)")?\)/g, (full, alt, rawSrc, title) => {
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
  });

  // Extract markdown links [label](https?://...) and bare localhost URLs before escaping
  const linkBlocks = [];
  const pushLink = (label, rawHref, { isBare = false } = {}) => {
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

  text = text.replace(/\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g, (_, label, rawHref) =>
    pushLink(label, rawHref, { isBare: false })
  );

  // Rewrite bare localhost/127.0.0.1/0.0.0.0 preview URLs (e.g. **http://localhost:8080/**)
  text = text.replace(
    /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]):\d{1,5}(?:\/[^\s<>()'"`*]*)?/gi,
    (matched) => {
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
  const out = [];
  let inList = false;
  let para = [];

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
  html = html.replace(/\u0000LINK_(\d+)\u0000/g, (_, idxStr) => {
    const lnk = linkBlocks[Number(idxStr)];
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
  html = html.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_, idxStr) => {
    const rawCode = inlineCodes[Number(idxStr)];
    const preview = resolvePreviewLink(rawCode, sandboxName);
    if (preview) {
      return `<code>${escapeHtml(rawCode)}</code> <a class="preview-link-inline" href="${escapeHtml(
        preview.href
      )}" target="_blank" rel="noopener noreferrer">↗ Preview</a>`;
    }
    return `<code>${escapeHtml(rawCode)}</code>`;
  });
  html = html.replace(/\u0000IMAGEBLOCK_(\d+)\u0000/g, (_, idxStr) => {
    return renderImageFigure(imageBlocks[Number(idxStr)]);
  });
  html = html.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_, idxStr) => {
    const blk = codeBlocks[Number(idxStr)];
    const safeCode = escapeHtml(blk.code.replace(/\n$/, ""));
    return `<div class="code-block"><div class="code-block-header"><span>${escapeHtml(
      blk.lang
    )}</span><button type="button" class="chip copy-code-btn">Copy</button></div><pre><code>${safeCode}</code></pre></div>`;
  });

  return html;
}

function summarizeToolArgs(name, args) {
  if (!args || typeof args !== "object") return "";
  if (name === "subagent") {
    return args.title || args.task || "";
  }
  if (name === "thread") {
    const parts = [];
    if (typeof args.action === "string") parts.push(args.action);
    if (typeof args.name === "string" && args.name) parts.push(args.name);
    else if (Array.isArray(args.names) && args.names.length) parts.push(args.names.join(", "));
    else if (typeof args.conversationId === "number") parts.push(`#${args.conversationId}`);
    if (typeof args.title === "string" && args.title) parts.push(args.title);
    else if (typeof args.task === "string" && args.task) parts.push(args.task);
    else if (typeof args.message === "string" && args.message) parts.push(args.message);
    return parts.join(" · ");
  }
  if (typeof args.command === "string") return args.command;
  if (typeof args.path === "string") return args.path;
  if (typeof args.query === "string") return args.query;
  if (typeof args.url === "string") return args.url;
  const keys = Object.keys(args);
  if (!keys.length) return "";
  const first = args[keys[0]];
  return typeof first === "string" ? first : JSON.stringify(args).slice(0, 80);
}

// --- Health & Provider Notice ---

async function loadHealth() {
  try {
    state.health = await api("/api/health");
  } catch {
    state.health = null;
  }
  renderProviderBanner();
}

function renderProviderBanner() {
  const el = $("home-provider-banner");
  if (!el) return;
  const providers = state.health?.providers;
  if (state.providerBannerDismissed || !providers || providers.deepseek) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }

  const msg = providers.unsloth
    ? "Host <code>DEEPSEEK_API_KEY</code> is not configured (Unsloth Studio is available). Run <code>./sbx-web setup-keys</code> on your Mac to enable DeepSeek."
    : "No host LLM credentials found. Run <code>./sbx-web setup-keys</code> on your Mac to store your <code>DEEPSEEK_API_KEY</code> in Keychain.";

  el.classList.remove("hidden");
  el.innerHTML = `
    <div class="home-notice-top">
      <div class="home-notice-text">${msg}</div>
      <button type="button" id="btn-dismiss-provider-notice" class="home-notice-dismiss" aria-label="Dismiss">✕</button>
    </div>
    <div class="home-notice-actions">
      <button type="button" id="btn-copy-setup-keys" class="btn btn-ghost btn-xs">Copy ./sbx-web setup-keys</button>
    </div>
  `;

  $("btn-dismiss-provider-notice")?.addEventListener("click", () => {
    state.providerBannerDismissed = true;
    renderProviderBanner();
  });
  $("btn-copy-setup-keys")?.addEventListener("click", () => {
    navigator.clipboard?.writeText("./sbx-web setup-keys").then(
      () => showToast("Copied command"),
      () => showToast("Run ./sbx-web setup-keys in terminal")
    );
  });
}

// --- View Routing ---

function resetChatState() {
  clearInterval(state.retryTimer);
  state.retryTimer = null;
  state.sessionId = null;
  state.sessions = [];
  state.liveMessages = [];
  state.earlierMessages = [];
  state.hasEarlier = false;
  state.beforeEntryId = null;
  state.loadingEarlier = false;
  state.contextUsage = null;
  state.totalCostUsd = 0;
  state.contextExpanded = false;
  state.busy = false;
  state.whenBusy = "followUp";
  state.queue = [];
  state.retry = null;
  state.compacting = false;
  state.compactions = [];
  state.compactionFailure = null;
  state.runFailure = null;
  state.canContinue = false;
  state.statusMessage = null;
  state.pendingRequestId = null;
  state.submitting = false;
  state.pendingImages = [];
}

function showHome() {
  disconnectSSE();
  state.view = "home";
  state.currentName = null;
  state.currentSandbox = null;
  resetChatState();
  renderPendingAttachments();
  renderSessionBar();
  renderContextBar();
  renderQueueStrip();
  renderComposerState();
  $("view-chat").classList.remove("active");
  $("view-home").classList.add("active");
  if (location.hash) history.replaceState(null, "", "/");
  void loadHealth();
  loadSandboxes();
  clearInterval(state.homeTimer);
  state.homeTimer = setInterval(loadSandboxes, 8000);
}

async function openSandbox(name, sessionId = null) {
  clearInterval(state.homeTimer);
  disconnectSSE();
  state.view = "chat";
  state.currentName = name;
  state.currentSandbox = null;
  resetChatState();
  state.sessionId = sessionId;
  renderPendingAttachments();
  renderSessionBar();
  renderContextBar();
  renderQueueStrip();
  renderComposerState();
  $("view-home").classList.remove("active");
  $("view-chat").classList.add("active");
  $("chat-title").textContent = name;
  $("chat-subtitle").textContent = "Loading…";
  $("chat-messages").innerHTML = `<div class="empty-state"><p>Loading conversation…</p></div>`;
  if (location.hash !== `#${encodeURIComponent(name)}`) {
    history.replaceState(null, "", `#${encodeURIComponent(name)}`);
  }

  await loadMessages(name, true, sessionId);
  if (state.currentName === name && state.view === "chat") {
    connectSSE(name, state.sessionId);
  }
}

// --- Home: Sandboxes List ---

async function loadSandboxes() {
  try {
    const { sandboxes } = await api("/api/sandboxes");
    state.sandboxes = sandboxes || [];
    renderSandboxList();
  } catch (err) {
    $("sandbox-list").innerHTML = `<div class="empty-state"><p>Failed to load sandboxes: ${escapeHtml(
      err.message
    )}</p></div>`;
  }
}

function renderSandboxList() {
  const list = $("sandbox-list");
  if (!state.sandboxes.length) {
    list.innerHTML = `
      <div class="empty-state">
        <p>No active sandboxes yet.</p>
        <button id="btn-empty-new" class="btn btn-primary">+ New Sandbox</button>
      </div>`;
    $("btn-empty-new")?.addEventListener("click", openNewSandboxModal);
    return;
  }

  list.innerHTML = state.sandboxes
    .map((s) => {
      const dotClass =
        s.runStatus === "busy"
          ? "busy"
          : s.runStatus === "creating"
            ? "creating"
            : s.vmStatus === "running"
              ? "running"
              : "stopped";
      const repoLabel = s.repoName
        ? `${s.repoName}${s.cloneMode ? " · clone" : " · mount"}`
        : s.profile === "family"
          ? "household workspace"
          : s.profile === "research"
            ? "research workspace"
            : "empty workspace";
      const profileBadge = s.profile
        ? `<span class="${profileBadgeClass(s.profile)}">${escapeHtml(profileShortLabel(s.profile))}</span>`
        : `<span class="badge badge-agent">${escapeHtml(s.agent)}</span>`;
      const threadBadge =
        typeof s.sessionCount === "number" && s.sessionCount > 1
          ? `<span class="badge">${s.sessionCount} threads</span>`
          : "";
      return `
        <button class="sandbox-card" data-open-sandbox="${escapeHtml(s.name)}">
          <div class="card-top">
            <div class="card-name truncate">
              <span class="status-dot ${dotClass}"></span>
              <span class="truncate">${escapeHtml(s.name)}</span>
            </div>
            <span class="card-time">${relativeTime(s.lastActivityAt)}</span>
          </div>
          <div class="card-badges">
            ${profileBadge}
            <span class="badge">${escapeHtml(repoLabel)}</span>
            ${threadBadge}
            ${
              s.runStatus === "busy"
                ? `<span class="badge badge-busy">running turn</span>`
                : s.runStatus === "creating"
                  ? `<span class="badge badge-busy">starting VM</span>`
                  : `<span class="badge">${escapeHtml(s.vmStatus)}</span>`
            }
          </div>
          ${
            s.lastPreview
              ? `<div class="card-preview">${escapeHtml(s.lastPreview)}</div>`
              : ""
          }
        </button>`;
    })
    .join("");

  list.querySelectorAll("[data-open-sandbox]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const name = btn.getAttribute("data-open-sandbox");
      const item = state.sandboxes.find((s) => s.name === name);
      if (item?.runStatus === "creating") {
        if (state.newForm.creating) {
          $("modal-new").classList.remove("hidden");
        } else {
          showToast(item.lastPreview || `Creating ${name}…`);
        }
        return;
      }
      openSandbox(name);
    });
  });
}

// --- New Sandbox Modal ---

function formatElapsed(ms) {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const mins = Math.floor(totalSec / 60);
  const secs = totalSec % 60;
  return `${mins}:${String(secs).padStart(2, "0")}`;
}

function setNewFormDisabled(disabled) {
  const form = $("form-new-sandbox");
  form
    .querySelectorAll("input, select, button.seg-btn, button.chip, button.profile-card")
    .forEach((el) => {
      el.disabled = disabled;
    });
}

function resetCreateProgress() {
  $("new-progress").classList.add("hidden");
  $("new-progress-step").textContent = "Starting sandbox creation…";
  $("new-progress-meta").textContent = "0:00";
  $("new-progress-log").innerHTML = "";
  const fill = $("new-progress-fill");
  fill.className = "create-progress-fill";
  fill.style.width = "8%";
  $("new-progress-spinner").classList.remove("stopped");
}

function appendCreateProgressLog(line, stream = "stdout") {
  const logEl = $("new-progress-log");
  const div = document.createElement("div");
  div.className = `log-line log-${stream === "stderr" ? "stderr" : stream === "system" ? "system" : "stdout"}`;
  div.textContent = line;
  logEl.appendChild(div);
  while (logEl.childElementCount > 160) {
    logEl.removeChild(logEl.firstElementChild);
  }
  logEl.scrollTop = logEl.scrollHeight;
}

async function loadProfiles() {
  try {
    const { profiles } = await api("/api/profiles");
    state.profiles = Array.isArray(profiles) ? profiles : [];
  } catch {
    state.profiles = [];
  }
  if (state.profiles.length && !state.profiles.some((p) => p.id === state.newForm.profile)) {
    state.newForm.profile = state.profiles[0].id;
  }
  renderProfilePicker();
}

function setWorkspaceMode(mode) {
  state.newForm.workspaceMode = mode;
  document.querySelectorAll("#new-mode-wrap .seg-btn").forEach((b) => {
    b.classList.toggle("active", b.getAttribute("data-ws-mode") === mode);
  });
}

function selectProfile(profileId, { resetRepo = false } = {}) {
  state.newForm.profile = profileId;
  const profile = getProfileById(profileId);
  renderProfilePicker();

  const descEl = $("new-profile-desc");
  if (descEl) {
    descEl.textContent = profile?.description || "";
  }

  const modelInput = $("new-model");
  if (modelInput) {
    modelInput.placeholder = profile?.defaultModel || "deepseek/deepseek-flash";
    if (!state.newForm.modelTouched) {
      modelInput.value = profile?.defaultModel || "";
    }
  }

  const repoWrap = $("new-repo-wrap");
  const repoOpt = $("new-repo-opt");
  const repoSelect = $("new-repo");
  const hideRepo = profile?.workspaceMode === "none";

  if (repoWrap) repoWrap.classList.toggle("hidden", hideRepo);
  if (repoOpt) repoOpt.classList.toggle("hidden", profile?.defaultWorkspace === "repo");

  if (hideRepo && repoSelect) {
    repoSelect.value = "";
  } else if (resetRepo && repoSelect && profile?.defaultWorkspace === "empty") {
    repoSelect.value = "";
  }

  if (profile?.workspaceMode === "readonly") {
    setWorkspaceMode("readonly");
  } else if (profile?.workspaceMode === "mount") {
    setWorkspaceMode("mount");
  } else {
    setWorkspaceMode("clone");
  }

  updateNewModeVisibility();
}

function renderProfilePicker() {
  const grid = $("new-profile-grid");
  if (!grid) return;
  if (!state.profiles.length) {
    grid.innerHTML = "";
    return;
  }
  const subtitles = {
    coding: "Code, tests & PRs",
    research: "Web, data & charts",
    family: "Meals, trips & lists",
  };
  grid.innerHTML = state.profiles
    .map((p) => {
      const active = p.id === state.newForm.profile ? " active" : "";
      const sub = subtitles[p.id] || p.shortLabel || "";
      return `<button type="button" class="profile-card${active}" data-profile-id="${escapeHtml(
        p.id
      )}" role="radio" aria-checked="${active ? "true" : "false"}">
        <span class="profile-card-title">${escapeHtml(p.shortLabel || p.label)}</span>
        <span class="profile-card-sub">${escapeHtml(sub)}</span>
      </button>`;
    })
    .join("");

  grid.querySelectorAll("[data-profile-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      selectProfile(btn.getAttribute("data-profile-id"), { resetRepo: true });
    });
  });
}

async function openNewSandboxModal() {
  $("modal-new").classList.remove("hidden");
  if (state.newForm.creating) {
    return;
  }
  $("new-error").classList.add("hidden");
  resetCreateProgress();
  $("new-name").value = "";
  state.newForm.modelTouched = false;

  void loadUnslothModels();
  if (!state.profiles.length) {
    await loadProfiles();
  }

  const select = $("new-repo");
  select.innerHTML = `<option value="">Loading ~/code…</option>`;
  try {
    const { repos } = await api("/api/repos");
    state.repos = repos || [];
    select.innerHTML = [
      `<option value="">No repo (empty workspace)</option>`,
      ...state.repos.map(
        (r) =>
          `<option value="${escapeHtml(r.path)}">${escapeHtml(r.name)}${
            r.branch ? ` (${escapeHtml(r.branch)})` : ""
          }</option>`
      ),
    ].join("");
  } catch {
    select.innerHTML = `<option value="">No repo (empty workspace)</option>`;
  }
  selectProfile(state.newForm.profile || "coding", { resetRepo: true });
}

async function loadUnslothModels() {
  try {
    const data = await api("/api/unsloth/models");
    state.unslothModels = data.available && Array.isArray(data.models) ? data.models : [];
  } catch {
    state.unslothModels = [];
  }
  renderUnslothChips("new-unsloth-chips", "new-model");
  renderUnslothChips("menu-unsloth-chips", "menu-model");
}

function renderUnslothChips(containerId, targetInputId) {
  const el = $(containerId);
  if (!el) return;
  if (!state.unslothModels.length) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }

  el.classList.remove("hidden");
  el.innerHTML = [
    `<span class="chip-group-label">Unsloth</span>`,
    ...state.unslothModels.map((m) => {
      const dotClass = m.loaded ? "unsloth-dot loaded" : "unsloth-dot";
      const title = m.loaded
        ? `${m.id} (loaded)`
        : `${m.id} (auto-loads on first prompt)`;
      return `<button type="button" class="chip chip-unsloth" title="${escapeHtml(
        title
      )}" data-unsloth-target="${escapeHtml(targetInputId)}" data-unsloth-val="${escapeHtml(
        m.spec
      )}"><span class="${dotClass}"></span>${escapeHtml(m.displayName)}</button>`;
    }),
  ].join("");

  el.querySelectorAll("[data-unsloth-target]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetId = btn.getAttribute("data-unsloth-target");
      const target = $(targetId);
      if (target) {
        target.value = btn.getAttribute("data-unsloth-val") || "";
        if (targetId === "new-model") state.newForm.modelTouched = true;
      }
    });
  });
}

function updateNewModeVisibility() {
  const profile = getProfileById(state.newForm.profile);
  const hideRepo = profile?.workspaceMode === "none";
  const hasRepo = !hideRepo && Boolean($("new-repo").value);
  $("new-mode-wrap").classList.toggle("hidden", !hasRepo);
}

async function submitNewSandbox(e) {
  e.preventDefault();
  if (state.newForm.creating) return;
  const btn = $("btn-create-submit");
  const errEl = $("new-error");
  const progressEl = $("new-progress");
  const stepEl = $("new-progress-step");
  const metaEl = $("new-progress-meta");
  const fillEl = $("new-progress-fill");
  const spinnerEl = $("new-progress-spinner");

  errEl.classList.add("hidden");
  resetCreateProgress();
  progressEl.classList.remove("hidden");
  state.newForm.creating = true;
  setNewFormDisabled(true);
  btn.disabled = true;
  btn.textContent = "Creating sandbox VM…";

  const startedAt = Date.now();
  const elapsedTimer = setInterval(() => {
    metaEl.textContent = formatElapsed(Date.now() - startedAt);
  }, 1000);

  progressEl.scrollIntoView({ behavior: "smooth", block: "nearest" });

  try {
    const profile = getProfileById(state.newForm.profile);
    const hideRepo = profile?.workspaceMode === "none";
    const repoPath = hideRepo ? null : $("new-repo").value || null;
    const payload = {
      name: $("new-name").value.trim() || undefined,
      profile: state.newForm.profile || undefined,
      repoPath,
      workspaceMode: repoPath ? state.newForm.workspaceMode : undefined,
      cloneMode: repoPath ? state.newForm.workspaceMode === "clone" : false,
      readOnly: repoPath ? state.newForm.workspaceMode === "readonly" : false,
      model: $("new-model").value.trim() || undefined,
    };

    const res = await fetch("/api/sandboxes?stream=1", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "text/event-stream",
      },
      body: JSON.stringify(payload),
    });

    const contentType = res.headers.get("content-type") || "";
    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || `Request failed (${res.status})`);
    }

    let createdSandbox = null;

    if (contentType.includes("text/event-stream") && res.body) {
      const reader = res.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      let streamError = null;

      const handleBlock = (rawBlock) => {
        const lines = rawBlock.split(/\r?\n/);
        let eventName = "message";
        const dataParts = [];
        for (const line of lines) {
          if (!line || line.startsWith(":")) continue;
          if (line.startsWith("event:")) {
            eventName = line.slice(6).trim();
          } else if (line.startsWith("data:")) {
            dataParts.push(line.slice(5).trimStart());
          }
        }
        if (!dataParts.length) return;
        let data;
        try {
          data = JSON.parse(dataParts.join("\n"));
        } catch {
          return;
        }

        if (eventName === "started") {
          if (data.name) btn.textContent = `Creating ${data.name}…`;
          if (data.step) stepEl.textContent = data.step;
        } else if (eventName === "progress") {
          if (data.stepIndex > 0 && data.totalSteps > 0) {
            stepEl.textContent = `[${data.stepIndex}/${data.totalSteps}] ${data.step}`;
            const pct = Math.max(10, Math.min(95, Math.round((data.stepIndex / data.totalSteps) * 95)));
            fillEl.style.width = `${pct}%`;
          } else if (data.step) {
            stepEl.textContent = data.step;
          }
          if (data.line) {
            appendCreateProgressLog(data.line, data.stream);
          }
        } else if (eventName === "done") {
          createdSandbox = data.sandbox || null;
          fillEl.classList.add("done");
          stepEl.textContent = "Sandbox ready!";
        } else if (eventName === "error") {
          streamError = data.error || "Failed to create sandbox";
        }
      };

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sepIdx = buffer.indexOf("\n\n");
        while (sepIdx !== -1) {
          const block = buffer.slice(0, sepIdx);
          buffer = buffer.slice(sepIdx + 2);
          if (block.trim()) handleBlock(block);
          sepIdx = buffer.indexOf("\n\n");
        }
      }
      buffer += decoder.decode();
      if (buffer.trim()) handleBlock(buffer);

      if (streamError) {
        throw new Error(streamError);
      }
      if (!createdSandbox) {
        throw new Error("Connection closed before sandbox finished creating");
      }
    } else {
      const data = await res.json();
      createdSandbox = data.sandbox;
    }

    closeModal("modal-new");
    resetCreateProgress();
    showToast(`Created ${createdSandbox.name}`);
    await openSandbox(createdSandbox.name);
  } catch (err) {
    fillEl.classList.add("error");
    spinnerEl.classList.add("stopped");
    stepEl.textContent = "Creation failed";
    errEl.textContent = err.message;
    errEl.classList.remove("hidden");
  } finally {
    clearInterval(elapsedTimer);
    state.newForm.creating = false;
    setNewFormDisabled(false);
    btn.disabled = false;
    btn.textContent = "Create Sandbox";
    if (state.view === "home") {
      void loadSandboxes();
    }
  }
}

// --- Chat View & Sessions ---

function applyViewSnapshot(snap, forceScroll = false) {
  if (!snap || typeof snap !== "object") return;
  if (typeof snap.sessionId === "number") {
    if (state.sessionId !== null && state.sessionId !== snap.sessionId) {
      return;
    }
    state.sessionId = snap.sessionId;
  }

  state.liveMessages = Array.isArray(snap.messages) ? snap.messages : [];
  // Preserve pagination state if user already loaded earlier pages; otherwise take snapshot's window
  if (!state.earlierMessages.length) {
    state.hasEarlier = Boolean(snap.hasEarlier);
    state.beforeEntryId = typeof snap.beforeEntryId === "number" ? snap.beforeEntryId : null;
  }
  state.contextUsage = snap.contextUsage || null;
  state.totalCostUsd = Number(snap.totalCostUsd ?? snap.contextUsage?.totalCostUsd ?? 0) || 0;
  state.busy = Boolean(snap.busy);
  state.queue = Array.isArray(snap.queue) ? snap.queue : [];
  state.retry = snap.retry || null;
  state.compacting = Boolean(snap.compacting);
  state.compactions = Array.isArray(snap.compactions) ? snap.compactions : [];
  state.compactionFailure = snap.compactionFailure || null;
  state.runFailure = snap.runFailure || null;
  state.canContinue = Boolean(snap.canContinue);
  state.statusMessage = snap.statusMessage || null;

  // Keep active session summary synchronized in the tab strip
  if (state.sessionId != null && state.sessions.length) {
    const active = state.sessions.find((s) => s.id === state.sessionId);
    if (active) {
      active.busy = state.busy;
      if (snap.model) active.model = snap.model;
      if (snap.thinkingLevel !== undefined) active.thinkingLevel = snap.thinkingLevel;
    }
  }

  syncRetryTimer();
  renderChatHeader();
  renderSessionBar();
  renderContextBar();
  renderQueueStrip();
  renderComposerState();
  renderMessages(forceScroll);
}

function syncRetryTimer() {
  const hasRetryCountdown =
    Boolean(state.retry && typeof state.retry.at === "number") ||
    state.compactions.some((c) => c.retry && typeof c.retry.at === "number");

  if (hasRetryCountdown && !state.retryTimer) {
    state.retryTimer = setInterval(() => {
      if (state.view !== "chat") {
        clearInterval(state.retryTimer);
        state.retryTimer = null;
        return;
      }
      renderBanner();
    }, 1000);
  } else if (!hasRetryCountdown && state.retryTimer) {
    clearInterval(state.retryTimer);
    state.retryTimer = null;
  }
}

async function loadMessages(name, scrollBottom = false, requestedSessionId = state.sessionId) {
  try {
    const data = await api(
      `/api/sandboxes/${encodeURIComponent(name)}/messages${sessionQuery(requestedSessionId)}`
    );
    if (state.currentName !== name) return;
    if (data.sandbox) {
      state.currentSandbox = data.sandbox;
    }
    if (Array.isArray(data.sessions)) {
      state.sessions = data.sessions;
    }
    if (typeof data.sessionId === "number") {
      if (state.sessionId !== data.sessionId) {
        state.earlierMessages = [];
      }
      state.sessionId = data.sessionId;
    }
    applyViewSnapshot(data, scrollBottom);
  } catch (err) {
    showToast(err.message);
  }
}

async function loadEarlierMessages() {
  if (!state.currentName || state.loadingEarlier || !state.hasEarlier || state.beforeEntryId == null) {
    return;
  }
  const container = $("chat-messages");
  const prevHeight = container.scrollHeight;
  const prevTop = container.scrollTop;
  state.loadingEarlier = true;
  renderMessages(false);

  try {
    const qs = new URLSearchParams();
    if (state.sessionId != null) qs.set("session", String(state.sessionId));
    qs.set("before", String(state.beforeEntryId));
    qs.set("limit", "60");
    const data = await api(
      `/api/sandboxes/${encodeURIComponent(state.currentName)}/messages?${qs.toString()}`
    );
    const pageMsgs = Array.isArray(data.messages) ? data.messages : [];
    if (pageMsgs.length) {
      const existingIds = new Set(state.earlierMessages.map((m) => m.id));
      const fresh = pageMsgs.filter((m) => !existingIds.has(m.id));
      state.earlierMessages = [...fresh, ...state.earlierMessages];
    }
    state.hasEarlier = Boolean(data.hasEarlier);
    state.beforeEntryId = typeof data.beforeEntryId === "number" ? data.beforeEntryId : null;
  } catch (err) {
    showToast(err.message);
  } finally {
    state.loadingEarlier = false;
    renderMessages(false);
    // Maintain user's scroll position after prepending older messages
    const newHeight = container.scrollHeight;
    container.scrollTop = prevTop + Math.max(0, newHeight - prevHeight);
  }
}

function getActiveSession() {
  return state.sessions.find((s) => s.id === state.sessionId) || null;
}

function renderSessionBar() {
  const bar = $("session-bar");
  const tabs = $("session-tabs");
  if (!bar || !tabs) return;
  if (state.view !== "chat" || !state.sessions.length) {
    bar.classList.add("hidden");
    tabs.innerHTML = "";
    return;
  }

  bar.classList.remove("hidden");
  tabs.innerHTML = state.sessions
    .map((s) => {
      const isActive = s.id === state.sessionId;
      const isWorker = s.kind === "worker";
      const isSubagent = s.kind === "subagent";
      const kindClass = isWorker
        ? " session-pill-worker"
        : isSubagent
          ? " session-pill-subagent"
          : "";
      const kindPrefix = isWorker
        ? `<span class="session-pill-kind" title="Background worker thread">⚡</span>`
        : isSubagent
          ? `<span class="session-pill-kind" title="Subagent thread">↳</span>`
          : "";
      const tooltip = s.parentConversationId
        ? `${s.title} (${s.kind || "thread"} ← #${s.parentConversationId})`
        : s.title;
      return `<button
        type="button"
        class="session-pill${kindClass}${isActive ? " active" : ""}"
        role="tab"
        aria-selected="${isActive ? "true" : "false"}"
        data-session-id="${s.id}"
        title="${escapeHtml(tooltip)}"
      >${s.busy ? `<span class="session-pill-dot" aria-label="Running"></span>` : ""}${kindPrefix}<span class="truncate">${escapeHtml(
        s.title
      )}</span></button>`;
    })
    .join("");

  tabs.querySelectorAll("[data-session-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = Number(btn.getAttribute("data-session-id"));
      if (Number.isFinite(id) && id !== state.sessionId) {
        void switchSession(id);
      }
    });
  });
}

async function switchSession(sessionId) {
  if (!state.currentName) return;
  const name = state.currentName;
  disconnectSSE();
  state.sessionId = sessionId;
  state.earlierMessages = [];
  state.hasEarlier = false;
  state.beforeEntryId = null;
  state.pendingRequestId = null;
  renderSessionBar();

  try {
    const res = await api(
      `/api/sandboxes/${encodeURIComponent(name)}/sessions/${encodeURIComponent(String(sessionId))}`,
      {
        method: "PATCH",
        body: JSON.stringify({ active: true }),
      }
    );
    if (state.currentName !== name) return;
    if (Array.isArray(res.sessions)) {
      state.sessions = res.sessions;
    }
  } catch (err) {
    showToast(err.message);
  }

  await loadMessages(name, true, sessionId);
  if (state.currentName === name && state.view === "chat") {
    connectSSE(name, state.sessionId);
  }
}

async function createNewSession() {
  if (!state.currentName) return;
  const name = state.currentName;
  const btn = $("btn-new-session");
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/sandboxes/${encodeURIComponent(name)}/sessions`, {
      method: "POST",
      body: JSON.stringify({}),
    });
    if (state.currentName !== name) return;
    if (Array.isArray(res.sessions)) {
      state.sessions = res.sessions;
    }
    const newId = res.session?.id ?? res.activeSessionId;
    disconnectSSE();
    state.sessionId = newId;
    state.earlierMessages = [];
    state.hasEarlier = false;
    state.beforeEntryId = null;
    state.pendingRequestId = null;
    await loadMessages(name, true, newId);
    if (state.currentName === name && state.view === "chat") {
      connectSSE(name, state.sessionId);
    }
    showToast(`Started ${res.session?.title || "new thread"}`);
  } catch (err) {
    showToast(err.message);
  } finally {
    if (btn) btn.disabled = false;
  }
}

function openSessionModal() {
  const active = getActiveSession();
  if (!active) return;
  $("session-title-input").value = active.title || "";
  $("modal-session").classList.remove("hidden");
  $("session-title-input").focus();
}

async function saveSessionTitle(e) {
  e.preventDefault();
  if (!state.currentName || state.sessionId == null) return;
  const title = $("session-title-input").value.trim();
  if (!title) {
    showToast("Title cannot be empty");
    return;
  }
  const btn = $("btn-save-session-title");
  btn.disabled = true;
  try {
    const res = await api(
      `/api/sandboxes/${encodeURIComponent(state.currentName)}/sessions/${encodeURIComponent(
        String(state.sessionId)
      )}`,
      {
        method: "PATCH",
        body: JSON.stringify({ title }),
      }
    );
    if (Array.isArray(res.sessions)) {
      state.sessions = res.sessions;
    }
    renderSessionBar();
    closeModal("modal-session");
    showToast("Thread renamed");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

async function archiveCurrentSession() {
  if (!state.currentName || state.sessionId == null) return;
  const active = getActiveSession();
  const label = active?.title || `Thread ${state.sessionId}`;
  if (!confirm(`Archive thread "${label}"?`)) return;

  const btn = $("btn-archive-session");
  btn.disabled = true;
  try {
    const name = state.currentName;
    const res = await api(
      `/api/sandboxes/${encodeURIComponent(name)}/sessions/${encodeURIComponent(
        String(state.sessionId)
      )}`,
      { method: "DELETE" }
    );
    closeModal("modal-session");
    disconnectSSE();
    state.earlierMessages = [];
    state.hasEarlier = false;
    state.beforeEntryId = null;
    state.pendingRequestId = null;
    state.sessions = Array.isArray(res.sessions) ? res.sessions : [];
    const nextId = typeof res.activeSessionId === "number" ? res.activeSessionId : null;
    state.sessionId = nextId;
    await loadMessages(name, true, nextId);
    if (state.currentName === name && state.view === "chat") {
      connectSSE(name, state.sessionId);
    }
    showToast("Thread archived");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

function renderChatHeader() {
  const s = state.currentSandbox;
  const activeSession = getActiveSession();
  $("chat-title").textContent = state.currentName || "";
  const dot = $("chat-status-dot");
  dot.className = `status-dot ${state.busy ? "busy" : "running"}`;
  if (!s) return;
  const effectiveModel = activeSession?.model || state.contextUsage?.model || s.model;
  const parts = [s.profile ? profileShortLabel(s.profile) : s.agent];
  if (effectiveModel) parts.push(effectiveModel);
  if (s.repo_name) parts.push(s.repo_name);
  $("chat-subtitle").textContent = parts.join(" · ");
}

function toggleContextDetails() {
  state.contextExpanded = !state.contextExpanded;
  renderContextBar();
}

function renderContextBar() {
  const bar = $("context-bar");
  if (!bar) return;
  const ctx = state.contextUsage;
  if (!ctx || state.view !== "chat") {
    bar.classList.add("hidden");
    return;
  }

  bar.classList.remove("hidden");
  bar.classList.toggle("expanded", state.contextExpanded);
  $("btn-context-toggle").setAttribute("aria-expanded", state.contextExpanded ? "true" : "false");

  const compacting = Boolean(state.compacting || ctx.compacting);
  const used = Math.max(0, Number(ctx.usedTokens) || 0);
  const win = typeof ctx.contextWindow === "number" && ctx.contextWindow > 0 ? ctx.contextWindow : null;
  const avail = win !== null ? Math.max(0, win - used) : null;
  const rawPct = win !== null ? (used / win) * 100 : null;
  const clampedPct = rawPct !== null ? Math.min(100, Math.max(0, rawPct)) : 0;

  let level = "ok";
  if (compacting) {
    level = "compacting";
  } else if (rawPct !== null && rawPct >= 85) {
    level = "danger";
  } else if (rawPct !== null && rawPct >= 65) {
    level = "warn";
  }
  bar.setAttribute("data-level", level);

  const prefix = ctx.estimated && used > 0 ? "~" : "";
  $("context-label").textContent = compacting ? "Compacting" : "Context";
  $("context-used-text").textContent =
    win !== null
      ? `${prefix}${formatTokensCompact(used)} / ${formatTokensCompact(win)}`
      : `${prefix}${formatTokensCompact(used)} used`;

  $("context-avail-text").textContent =
    avail !== null ? `${formatTokensCompact(avail)} free` : "window unknown";

  const pctLabel =
    compacting
      ? "…"
      : rawPct === null
        ? "—"
        : rawPct > 0 && rawPct < 1
          ? "<1%"
          : `${Math.round(rawPct)}%`;
  $("context-pct-text").textContent = pctLabel;

  const progressEl = $("context-progressbar");
  progressEl.setAttribute("aria-valuenow", String(Math.round(clampedPct)));

  const segCache = $("context-seg-cache");
  const segInput = $("context-seg-input");
  const segOutput = $("context-seg-output");
  const segStream = $("context-seg-stream");

  if (compacting) {
    segCache.style.width = "0%";
    segInput.style.width = "100%";
    segOutput.style.width = "0%";
    segStream.style.width = "0%";
  } else if (win !== null && used > 0) {
    const cache = Math.max(0, Number(ctx.cacheReadTokens) || 0);
    const freshInput =
      Math.max(0, Number(ctx.inputTokens) || 0) + Math.max(0, Number(ctx.cacheWriteTokens) || 0);
    const output = Math.max(0, Number(ctx.outputTokens) || 0);
    const streaming = Math.max(0, Number(ctx.streamingTokens) || 0);
    const knownSum = cache + freshInput + output + streaming;

    const visualPct = Math.max(clampedPct, 0.8);
    if (knownSum > 0) {
      segCache.style.width = `${((cache / knownSum) * visualPct).toFixed(2)}%`;
      segInput.style.width = `${((freshInput / knownSum) * visualPct).toFixed(2)}%`;
      segOutput.style.width = `${((output / knownSum) * visualPct).toFixed(2)}%`;
      segStream.style.width = `${((streaming / knownSum) * visualPct).toFixed(2)}%`;
    } else {
      segCache.style.width = "0%";
      segInput.style.width = `${visualPct.toFixed(2)}%`;
      segOutput.style.width = "0%";
      segStream.style.width = "0%";
    }
  } else {
    segCache.style.width = "0%";
    segInput.style.width = "0%";
    segOutput.style.width = "0%";
    segStream.style.width = "0%";
  }

  // Keep menu compact button synced too
  const menuCompactBtn = $("btn-menu-compact");
  if (menuCompactBtn) {
    menuCompactBtn.disabled = compacting;
    menuCompactBtn.textContent = compacting ? "Compacting…" : "Compact Context";
  }

  const detailsEl = $("context-details");
  if (!state.contextExpanded) {
    detailsEl.classList.add("hidden");
    return;
  }

  detailsEl.classList.remove("hidden");
  const freePct = rawPct !== null ? Math.max(0, 100 - rawPct).toFixed(1) : null;
  const usedPctStr = rawPct !== null ? `${rawPct.toFixed(1)}%` : "—";
  const cacheTok = Math.max(0, Number(ctx.cacheReadTokens) || 0);
  const inputTok =
    Math.max(0, Number(ctx.inputTokens) || 0) + Math.max(0, Number(ctx.cacheWriteTokens) || 0);
  const outputTok = Math.max(0, Number(ctx.outputTokens) || 0);
  const reasonTok = Math.max(0, Number(ctx.reasoningTokens) || 0);
  const streamTok = Math.max(0, Number(ctx.streamingTokens) || 0);
  const costLabel = formatCostUsd(state.totalCostUsd || ctx.totalCostUsd);

  const legendItems = [];
  if (cacheTok > 0) {
    legendItems.push(
      `<span class="context-legend-item"><span class="context-dot context-dot-cache"></span>Cached ${formatTokensFull(cacheTok)}</span>`
    );
  }
  if (inputTok > 0 || (cacheTok === 0 && outputTok === 0 && streamTok === 0)) {
    legendItems.push(
      `<span class="context-legend-item"><span class="context-dot context-dot-input"></span>Input ${formatTokensFull(inputTok)}</span>`
    );
  }
  if (outputTok > 0) {
    const rSuffix = reasonTok > 0 ? ` (${formatTokensFull(reasonTok)} thinking)` : "";
    legendItems.push(
      `<span class="context-legend-item"><span class="context-dot context-dot-output"></span>Output ${formatTokensFull(outputTok)}${escapeHtml(rSuffix)}</span>`
    );
  }
  if (streamTok > 0) {
    legendItems.push(
      `<span class="context-legend-item"><span class="context-dot context-dot-stream"></span>Live +~${formatTokensFull(streamTok)}</span>`
    );
  }
  if (costLabel) {
    legendItems.push(`<span class="context-cost-pill" title="Cumulative thread cost">${escapeHtml(costLabel)}</span>`);
  }

  let statusNote = "";
  let noteClass = "context-note";
  if (compacting) {
    statusNote = "Compacting older turns to free up context space…";
    noteClass += " context-note-warn";
  } else if (rawPct !== null && rawPct >= 85) {
    statusNote = "Near context limit — pi-durable will auto-compact soon.";
    noteClass += " context-note-danger";
  } else if (rawPct !== null && rawPct >= 65) {
    statusNote = "Over 65% used — you can compact anytime or let pi-durable auto-compact.";
    noteClass += " context-note-warn";
  } else if (win === null) {
    statusNote = "Context window limit unknown for this model.";
  } else if (ctx.estimated && used > 0) {
    statusNote = "Live estimate while streaming; snaps to exact provider usage each step.";
  } else {
    statusNote = "Exact usage from latest model step.";
  }

  const modelLabel = ctx.model || getActiveSession()?.model || state.currentSandbox?.model || "default";

  detailsEl.innerHTML = `
    <div class="context-stat-grid">
      <div class="context-stat-card">
        <span class="context-stat-label">Used</span>
        <span class="context-stat-value">${prefix}${formatTokensFull(used)}</span>
        <span class="context-stat-sub">${escapeHtml(usedPctStr)}${ctx.estimated && used > 0 ? " · live" : ""}</span>
      </div>
      <div class="context-stat-card avail">
        <span class="context-stat-label">Available</span>
        <span class="context-stat-value">${avail !== null ? formatTokensFull(avail) : "—"}</span>
        <span class="context-stat-sub">${freePct !== null ? `${freePct}% free` : "unknown"}</span>
      </div>
      <div class="context-stat-card">
        <span class="context-stat-label">Window</span>
        <span class="context-stat-value">${win !== null ? formatTokensCompact(win) : "—"}</span>
        <span class="context-stat-sub truncate" title="${escapeHtml(modelLabel)}">${escapeHtml(modelLabel.split("/").pop() || modelLabel)}</span>
      </div>
    </div>
    <div class="context-legend">${legendItems.join("")}</div>
    <div class="context-actions">
      <button type="button" class="btn btn-ghost btn-xs" data-context-action="compact"${compacting ? " disabled" : ""}>${compacting ? "Compacting…" : "Compact Context"}</button>
      <button type="button" class="btn btn-ghost btn-xs" data-context-action="reset">Reset Context</button>
    </div>
    <div class="${noteClass}"><span>${escapeHtml(statusNote)}</span></div>
  `;

  detailsEl.querySelector('[data-context-action="compact"]')?.addEventListener("click", () => {
    void triggerCompactSession();
  });
  detailsEl.querySelector('[data-context-action="reset"]')?.addEventListener("click", () => {
    void triggerResetSession();
  });
}

function renderBanner() {
  const banner = $("chat-banner");
  if (!banner) return;

  banner.className = "banner hidden";
  banner.innerHTML = "";

  if (state.view !== "chat") return;

  if (state.runFailure) {
    const detail = state.runFailure.detail
      ? `${state.runFailure.reason}: ${state.runFailure.detail}`
      : `Turn ended (${state.runFailure.reason})`;
    banner.className = "banner banner-error";
    banner.innerHTML = `
      <span class="banner-text">${escapeHtml(detail)}</span>
      ${
        state.canContinue
          ? `<div class="banner-actions"><button type="button" id="btn-banner-continue" class="btn btn-primary btn-xs">Continue</button></div>`
          : ""
      }
    `;
    $("btn-banner-continue")?.addEventListener("click", () => {
      void continueActiveSession();
    });
    return;
  }

  if (state.retry) {
    const secLeft = Math.max(0, Math.ceil((state.retry.at - Date.now()) / 1000));
    const countdown = secLeft > 0 ? `in ${secLeft}s ` : "now ";
    const errText = state.retry.error ? `: ${state.retry.error}` : "";
    banner.className = "banner";
    banner.innerHTML = `<span class="banner-text">Retrying ${countdown}(attempt ${state.retry.attempt})${escapeHtml(errText)}</span>`;
    return;
  }

  if (state.compacting) {
    const activeComp = state.compactions[0];
    let text = "Compacting conversation context…";
    if (activeComp?.retry) {
      const secLeft = Math.max(0, Math.ceil((activeComp.retry.at - Date.now()) / 1000));
      text = `Compaction retrying in ${secLeft}s (attempt ${activeComp.attempt})${
        activeComp.retry.error ? `: ${activeComp.retry.error}` : ""
      }`;
    }
    banner.className = "banner banner-info";
    banner.innerHTML = `<span class="banner-text">${escapeHtml(text)}</span>`;
    return;
  }

  if (state.statusMessage) {
    banner.className = "banner banner-info";
    banner.innerHTML = `<span class="banner-text">${escapeHtml(state.statusMessage)}</span>`;
    return;
  }

  if (state.compactionFailure) {
    banner.className = "banner banner-error";
    banner.innerHTML = `<span class="banner-text">Compaction failed: ${escapeHtml(state.compactionFailure)}</span>`;
  }
}

function renderQueueStrip() {
  const el = $("chat-queue");
  if (!el) return;
  if (state.view !== "chat" || !state.queue.length) {
    el.classList.add("hidden");
    el.innerHTML = "";
    return;
  }

  el.classList.remove("hidden");
  el.innerHTML = state.queue
    .map((item) => {
      const isSteer = item.mode === "steer";
      return `
        <div class="queue-item">
          <span class="queue-pill ${isSteer ? "queue-pill-steer" : "queue-pill-followup"}">${
            isSteer ? "Steer" : "Queued"
          }</span>
          <span class="queue-preview truncate">${escapeHtml(item.preview || "(attached image)")}</span>
          <button
            type="button"
            class="queue-withdraw-btn"
            data-withdraw-id="${escapeHtml(String(item.id))}"
            title="Withdraw queued message"
            aria-label="Withdraw queued message"
          >×</button>
        </div>`;
    })
    .join("");

  el.querySelectorAll("[data-withdraw-id]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const subId = Number(btn.getAttribute("data-withdraw-id"));
      if (Number.isFinite(subId)) {
        void withdrawQueuedMessage(subId);
      }
    });
  });
}

function renderComposerState() {
  const busy = state.busy;
  const sendBtn = $("btn-send");
  const stopBtn = $("btn-stop");
  const input = $("chat-input");
  const busyBar = $("composer-busy-bar");

  // Keep input and attach button enabled while busy so user can queue follow-ups or steer
  input.disabled = false;
  $("btn-attach-image").disabled = false;
  sendBtn.classList.remove("hidden");
  sendBtn.disabled = state.submitting;
  stopBtn.classList.toggle("hidden", !busy);
  busyBar.classList.toggle("hidden", !busy);

  const isSteer = busy && state.whenBusy === "steer";
  sendBtn.classList.toggle("steer-mode", isSteer);
  sendBtn.setAttribute(
    "aria-label",
    !busy ? "Send" : isSteer ? "Steer now" : "Queue follow-up"
  );
  sendBtn.title = !busy ? "Send" : isSteer ? "Steer agent mid-turn" : "Queue follow-up";
  input.placeholder = !busy
    ? "Message agent…"
    : isSteer
      ? "Steer agent after current step…"
      : "Queue follow-up message…";

  document.querySelectorAll("#composer-busy-bar .busy-mode-btn").forEach((btn) => {
    const active = btn.getAttribute("data-when-busy") === state.whenBusy;
    btn.classList.toggle("active", active);
    btn.setAttribute("aria-checked", active ? "true" : "false");
  });

  $("chat-status-dot").className = `status-dot ${busy ? "busy" : "running"}`;
  renderBanner();
}

function renderPendingAttachments() {
  const wrap = $("composer-attachments");
  if (!wrap) return;
  if (!state.pendingImages.length) {
    wrap.classList.add("hidden");
    wrap.innerHTML = "";
    return;
  }
  wrap.classList.remove("hidden");
  wrap.innerHTML = state.pendingImages
    .map(
      (img) => `
      <div class="attach-thumb">
        <img src="${escapeHtml(img.dataUrl)}" alt="${escapeHtml(img.name)}" />
        <button type="button" class="attach-remove" data-remove-img="${escapeHtml(
          img.id
        )}" aria-label="Remove image">✕</button>
      </div>`
    )
    .join("");
  wrap.querySelectorAll("[data-remove-img]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const id = btn.getAttribute("data-remove-img");
      state.pendingImages = state.pendingImages.filter((i) => i.id !== id);
      state.pendingRequestId = null;
      renderPendingAttachments();
    });
  });
}

function readFileAsDataUrl(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name || "image"}`));
    reader.readAsDataURL(file);
  });
}

async function addPendingImageFiles(files) {
  const list = Array.from(files || []).filter((f) => f && f.type && f.type.startsWith("image/"));
  if (!list.length) return;
  const maxTotal = 6;
  const maxBytes = 15 * 1024 * 1024;
  for (const file of list) {
    if (state.pendingImages.length >= maxTotal) {
      showToast(`Up to ${maxTotal} images per message`);
      break;
    }
    if (file.size > maxBytes) {
      showToast(`${file.name || "Image"} exceeds 15MB limit`);
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      state.pendingImages.push({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name || `image-${state.pendingImages.length + 1}.png`,
        mimeType: file.type || "image/png",
        dataUrl,
      });
      state.pendingRequestId = null;
    } catch (err) {
      showToast(err.message);
    }
  }
  renderPendingAttachments();
}

function openLightbox(src, alt) {
  $("lightbox-img").src = src;
  $("lightbox-img").alt = alt || "";
  $("lightbox-caption").textContent = alt || "";
  $("lightbox-open").href = src;
  $("modal-lightbox").classList.remove("hidden");
}

function isNearBottom(el) {
  return el.scrollHeight - el.scrollTop - el.clientHeight < 120;
}

function renderMessages(forceScroll = false) {
  const container = $("chat-messages");
  const shouldScroll = forceScroll || isNearBottom(container);
  const messages = getAllMessages();

  if (!messages.length) {
    const profileId = state.currentSandbox?.profile;
    const hint =
      PROFILE_META_FALLBACK[profileId]?.hint ||
      "Send a prompt below — runs continue even if you lock your phone.";
    container.innerHTML = `
      <div class="empty-state">
        <p>Ready in <strong>${escapeHtml(state.currentName || "")}</strong>.</p>
        <p class="small">${escapeHtml(hint)}</p>
      </div>`;
    return;
  }

  // Remember which <details> elements the user expanded so live re-renders keep them open
  const openDetails = new Set();
  container.querySelectorAll("details[data-detail-key][open]").forEach((el) => {
    openDetails.add(el.getAttribute("data-detail-key"));
  });

  const earlierBtnHtml = state.hasEarlier
    ? `<div class="load-earlier-wrap">
        <button type="button" id="btn-load-earlier" class="btn btn-ghost btn-sm"${
          state.loadingEarlier ? " disabled" : ""
        }>${state.loadingEarlier ? "Loading earlier…" : "Load earlier messages"}</button>
      </div>`
    : "";

  const renderedItems = messages
    .map((m) => {
      if (m.role === "compaction") {
        const key = `compact-${m.id}`;
        const label = m.compactionReason
          ? `Context compacted · ${m.compactionReason}`
          : "Context compacted — summary";
        const body = m.content
          ? renderMarkdown(m.content, { sandboxName: state.currentName })
          : "<p>Earlier turns were summarized to free context window.</p>";
        return `
          <div class="chat-divider chat-divider-compaction" data-msg-id="${escapeHtml(String(m.id))}">
            <details class="compaction-details" data-detail-key="${escapeHtml(key)}"${
              openDetails.has(key) ? " open" : ""
            }>
              <summary class="compaction-summary">
                <span class="divider-line"></span>
                <span class="divider-pill">${escapeHtml(label)}</span>
                <span class="divider-line"></span>
              </summary>
              <div class="compaction-body">${body}</div>
            </details>
          </div>`;
      }

      if (m.role === "reset") {
        if (m.content && m.content.trim()) {
          const key = `reset-${m.id}`;
          return `
            <div class="chat-divider chat-divider-compaction chat-divider-reset" data-msg-id="${escapeHtml(String(m.id))}">
              <details class="compaction-details" data-detail-key="${escapeHtml(key)}"${
                openDetails.has(key) ? " open" : ""
              }>
                <summary class="compaction-summary">
                  <span class="divider-line"></span>
                  <span class="divider-pill">New context · handoff</span>
                  <span class="divider-line"></span>
                </summary>
                <div class="compaction-body">${renderMarkdown(m.content, { sandboxName: state.currentName })}</div>
              </details>
            </div>`;
        }
        return `
          <div class="chat-divider chat-divider-reset" data-msg-id="${escapeHtml(String(m.id))}">
            <span class="divider-line"></span>
            <span class="divider-pill">New context</span>
            <span class="divider-line"></span>
          </div>`;
      }

      if (m.role === "system") {
        return `<div class="msg-system" data-msg-id="${escapeHtml(String(m.id))}">${escapeHtml(m.content)}</div>`;
      }

      if (m.role === "user") {
        const userImgs = (m.images || []).length
          ? `<div class="msg-images user-images">${m.images
              .map((img) =>
                renderImageFigure({
                  url: img.url,
                  alt: img.alt || "Attached image",
                  caption: img.alt || "",
                  compact: true,
                })
              )
              .join("")}</div>`
          : "";
        const textHtml = m.content ? `<div class="msg-user-text">${escapeHtml(m.content)}</div>` : "";
        return `<div class="msg msg-user" data-msg-id="${escapeHtml(String(m.id))}">${userImgs}${textHtml}</div>`;
      }

      const thinkKey = `think-${m.id}`;
      const thinkingHtml = m.thinking
        ? `<details class="collapsible" data-detail-key="${escapeHtml(thinkKey)}"${
            openDetails.has(thinkKey) ? " open" : ""
          }>
            <summary><span>Thinking</span><span class="muted">${m.thinking.length} chars</span></summary>
            <div class="collapsible-body thinking-body">${escapeHtml(m.thinking)}</div>
          </details>`
        : "";

      const toolsHtml = (m.tool_calls || [])
        .map((t) => {
          const key = `tool-${m.id}-${t.id}`;
          const preview = summarizeToolArgs(t.name, t.args);
          const statusLabel =
            t.status === "running"
              ? t.slotStatus && t.slotStatus !== "running"
                ? `${t.slotStatus}…`
                : "running…"
              : t.status === "error"
                ? "error"
                : t.durationMs !== undefined
                  ? `${t.durationMs}ms ✓`
                  : "✓";
          const argsPretty =
            t.args && typeof t.args === "object" && Object.keys(t.args).length
              ? JSON.stringify(t.args, null, 2)
              : "";
          const bodyParts = [];
          if (argsPretty) bodyParts.push(`Args:\n${argsPretty}`);
          if (t.output) bodyParts.push(`Output:\n${t.output}`);
          const diagHtml = (t.diagnostics || []).length
            ? `<div class="tool-diagnostics">${t.diagnostics
                .map(
                  (d) =>
                    `<div class="tool-diag-item tool-diag-${escapeHtml(d.severity || "info")}">${escapeHtml(
                      d.code ? `[${d.code}] ${d.message}` : d.message
                    )}</div>`
                )
                .join("")}</div>`
            : "";
          const toolImgsHtml = (t.images || []).length
            ? `<div class="tool-images">${t.images
                .map((img) =>
                  renderImageFigure({
                    url: img.url,
                    alt: img.alt || t.name,
                    caption: img.path || img.alt || "",
                    compact: true,
                  })
                )
                .join("")}</div>`
            : "";
          const threadLinks = [];
          if (t.details && typeof t.details === "object") {
            if (typeof t.details.conversationId === "number") {
              threadLinks.push({
                conversationId: t.details.conversationId,
                sandboxName: typeof t.details.sandboxName === "string" && t.details.sandboxName
                  ? t.details.sandboxName
                  : state.currentName,
                label:
                  t.details.workerName ||
                  t.details.title ||
                  `Thread #${t.details.conversationId}`,
                busy: t.status === "running",
              });
            } else if (Array.isArray(t.details.workers)) {
              for (const w of t.details.workers) {
                if (w && typeof w.conversationId === "number") {
                  threadLinks.push({
                    conversationId: w.conversationId,
                    sandboxName:
                      typeof w.sandboxName === "string" && w.sandboxName
                        ? w.sandboxName
                        : state.currentName,
                    label: w.name || w.title || `Thread #${w.conversationId}`,
                    busy: Boolean(w.busy),
                  });
                }
              }
            }
          }
          const threadBarHtml = threadLinks.length
            ? `<div class="tool-thread-links">${threadLinks
                .map(
                  (lnk) =>
                    `<button type="button" class="tool-thread-link" data-jump-session="${escapeHtml(
                      String(lnk.conversationId)
                    )}" data-jump-sandbox="${escapeHtml(lnk.sandboxName || "")}">${
                      lnk.busy ? `<span class="session-pill-dot"></span>` : ""
                    }<span class="truncate">Open ${escapeHtml(lnk.label)} (#${escapeHtml(
                      String(lnk.conversationId)
                    )}) →</span></button>`
                )
                .join("")}</div>`
            : "";
          return `<div class="tool-card"><details class="collapsible" data-detail-key="${escapeHtml(key)}"${
            openDetails.has(key) ? " open" : ""
          }>
            <summary>
              <span class="tool-summary-left">
                <span class="tool-name">${escapeHtml(t.name)}</span>
                <span class="tool-arg-preview">${escapeHtml(preview)}</span>
              </span>
              <span class="tool-status ${escapeHtml(t.status)}">${escapeHtml(statusLabel)}</span>
            </summary>
            <div class="collapsible-body">${escapeHtml(bodyParts.join("\n\n") || "(no output)")}${diagHtml}${toolImgsHtml}</div>
          </details>${threadBarHtml}</div>`;
        })
        .join("");

      const embeddedPaths = extractMarkdownImagePaths(m.content);
      const extraAssistantImages = (m.images || []).filter((img) => {
        if (!img.path) return true;
        const norm = normalizeImagePathForCompare(img.path);
        const base = norm.split("/").pop();
        return !embeddedPaths.has(norm) && !(base && embeddedPaths.has(base));
      });
      const extraImgsHtml = extraAssistantImages.length
        ? `<div class="msg-images">${extraAssistantImages
            .map((img) =>
              renderImageFigure({
                url: img.url,
                alt: img.alt || "Image",
                caption: img.path || img.alt || "",
              })
            )
            .join("")}</div>`
        : "";

      const statusBadge =
        m.status === "cancelled"
          ? `<span class="msg-status-pill msg-status-cancelled">stopped</span>`
          : m.status === "error"
            ? `<span class="msg-status-pill msg-status-error">error</span>`
            : "";

      const streamingTag =
        m.status === "streaming"
          ? `<span class="streaming-indicator">● Streaming…</span>`
          : `<span>pi${m.model ? ` · ${escapeHtml(m.model)}` : ""}${statusBadge}</span>`;

      const errHtml = m.error
        ? `<div class="msg-error">${escapeHtml(m.error)}</div>`
        : "";

      return `
        <div class="msg msg-assistant" data-msg-id="${escapeHtml(String(m.id))}">
          <div class="msg-meta">
            ${streamingTag}
            <span>${relativeTime(m.updated_at || m.created_at)}</span>
          </div>
          ${thinkingHtml}
          ${toolsHtml}
          ${extraImgsHtml}
          ${m.content ? `<div class="msg-content">${renderMarkdown(m.content, { sandboxName: state.currentName })}</div>` : ""}
          ${errHtml}
        </div>`;
    })
    .join("");

  container.innerHTML = earlierBtnHtml + renderedItems;

  $("btn-load-earlier")?.addEventListener("click", () => {
    void loadEarlierMessages();
  });

  container.querySelectorAll(".copy-code-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const code = btn.closest(".code-block")?.querySelector("code")?.textContent || "";
      navigator.clipboard?.writeText(code).then(() => showToast("Copied code"));
    });
  });

  container.querySelectorAll("[data-jump-session]").forEach((btn) => {
    btn.addEventListener("click", (ev) => {
      ev.preventDefault();
      ev.stopPropagation();
      const targetId = Number(btn.getAttribute("data-jump-session"));
      const targetSandbox = btn.getAttribute("data-jump-sandbox") || state.currentName;
      if (!Number.isFinite(targetId) || !targetSandbox) return;
      if (targetSandbox === state.currentName) {
        void switchSession(targetId);
      } else {
        void openSandbox(targetSandbox, targetId);
      }
    });
  });

  if (shouldScroll) {
    container.scrollTop = container.scrollHeight;
  }
}

// --- SSE Streaming (pi-durable ConversationView snapshots) ---

function connectSSE(name, sessionId = state.sessionId) {
  disconnectSSE();
  const url = `/api/sandboxes/${encodeURIComponent(name)}/stream${sessionQuery(sessionId)}`;
  const es = new EventSource(url);
  state.sse = es;
  state.sseSessionId = sessionId;

  es.addEventListener("snapshot", (ev) => {
    if (state.currentName !== name) return;
    try {
      const snap = JSON.parse(ev.data);
      applyViewSnapshot(snap, false);
    } catch {
      // ignore malformed event
    }
  });

  es.addEventListener("view", (ev) => {
    if (state.currentName !== name) return;
    try {
      const snap = JSON.parse(ev.data);
      applyViewSnapshot(snap, false);
    } catch {
      // ignore malformed event
    }
  });

  es.addEventListener("status", (ev) => {
    if (state.currentName !== name) return;
    try {
      const data = JSON.parse(ev.data);
      if (data.sessionId != null && state.sessionId != null && data.sessionId !== state.sessionId) {
        return;
      }
      state.statusMessage = data.statusMessage ?? data.message ?? null;
      renderBanner();
    } catch {
      // ignore
    }
  });

  es.addEventListener("sessions", (ev) => {
    if (state.currentName !== name) return;
    try {
      const data = JSON.parse(ev.data);
      if (Array.isArray(data.sessions)) {
        state.sessions = data.sessions;
        renderSessionBar();
        renderChatHeader();
      }
    } catch {
      // ignore
    }
  });

  es.addEventListener("log", (ev) => {
    if (state.currentName !== name) return;
    try {
      const entry = JSON.parse(ev.data);
      state.logs.push(entry);
      if (state.logs.length > 500) state.logs.shift();
      if (!$("drawer-logs").classList.contains("hidden")) {
        renderLogs(true);
      }
    } catch {
      // ignore
    }
  });
}

function disconnectSSE() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
    state.sseSessionId = null;
  }
}

// --- Messaging & Durable Actions ---

async function sendPrompt(e) {
  e.preventDefault();
  if (state.submitting || !state.currentName) return;
  const input = $("chat-input");
  const prompt = input.value.trim();
  const attachments = [...state.pendingImages];
  if (!prompt && !attachments.length) return;

  const requestId = state.pendingRequestId || generateRequestId();
  state.pendingRequestId = requestId;
  state.submitting = true;
  renderComposerState();

  const whenBusy = state.busy ? state.whenBusy : "followUp";

  try {
    const payload = {
      prompt,
      whenBusy,
      requestId,
      ...(state.sessionId != null ? { sessionId: state.sessionId } : {}),
    };
    if (attachments.length) {
      payload.images = attachments.map((img) => ({
        name: img.name,
        mimeType: img.mimeType,
        data: img.dataUrl,
      }));
    }

    const data = await api(
      `/api/sandboxes/${encodeURIComponent(state.currentName)}/messages${sessionQuery()}`,
      {
        method: "POST",
        body: JSON.stringify(payload),
      }
    );

    // Clear composer only after server accepted the submission (preserves requestId on retry!)
    input.value = "";
    autoGrowTextarea(input);
    state.pendingImages = [];
    state.pendingRequestId = null;
    renderPendingAttachments();

    if (data.queued) {
      showToast(whenBusy === "steer" ? "Steer queued" : "Follow-up queued");
    }
    if (typeof data.sessionId === "number" && state.sessionId == null) {
      state.sessionId = data.sessionId;
    }
    const container = $("chat-messages");
    container.scrollTop = container.scrollHeight;
  } catch (err) {
    showToast(err.message);
  } finally {
    state.submitting = false;
    renderComposerState();
  }
}

async function withdrawQueuedMessage(submissionId) {
  if (!state.currentName) return;
  try {
    const res = await api(
      `/api/sandboxes/${encodeURIComponent(state.currentName)}/queue/${encodeURIComponent(
        String(submissionId)
      )}${sessionQuery()}`,
      { method: "DELETE" }
    );
    if (res.ok) {
      state.queue = state.queue.filter((q) => q.id !== submissionId);
      renderQueueStrip();
      showToast("Removed from queue");
    } else {
      showToast(
        res.status === "already_placed"
          ? "Message already started"
          : `Unable to withdraw (${res.status})`
      );
    }
  } catch (err) {
    showToast(err.message);
  }
}

async function cancelActiveTurn() {
  if (!state.currentName) return;
  try {
    await api(`/api/sandboxes/${encodeURIComponent(state.currentName)}/cancel${sessionQuery()}`, {
      method: "POST",
    });
    showToast("Stopping turn…");
  } catch (err) {
    showToast(err.message);
  }
}

async function continueActiveSession() {
  if (!state.currentName) return;
  try {
    await api(`/api/sandboxes/${encodeURIComponent(state.currentName)}/continue${sessionQuery()}`, {
      method: "POST",
    });
    showToast("Continuing turn…");
  } catch (err) {
    showToast(err.message);
  }
}

async function triggerCompactSession() {
  if (!state.currentName || state.compacting) return;
  try {
    await api(`/api/sandboxes/${encodeURIComponent(state.currentName)}/compact${sessionQuery()}`, {
      method: "POST",
      body: JSON.stringify({
        ...(state.sessionId != null ? { sessionId: state.sessionId } : {}),
      }),
    });
    closeModal("modal-menu");
    showToast("Compacting context…");
  } catch (err) {
    showToast(err.message);
  }
}

async function triggerResetSession() {
  if (!state.currentName) return;
  const handoff = prompt(
    "Start a fresh context window? Optional handoff note (leave blank for none):",
    ""
  );
  if (handoff === null) return;
  try {
    await api(`/api/sandboxes/${encodeURIComponent(state.currentName)}/reset${sessionQuery()}`, {
      method: "POST",
      body: JSON.stringify({
        ...(handoff.trim() ? { handoff: handoff.trim() } : {}),
        ...(state.sessionId != null ? { sessionId: state.sessionId } : {}),
      }),
    });
    closeModal("modal-menu");
    showToast("Context reset");
    await loadMessages(state.currentName, true, state.sessionId);
  } catch (err) {
    showToast(err.message);
  }
}

function autoGrowTextarea(el) {
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
}

// --- Web Previews / Ports Drawer ---

async function openPortsDrawer() {
  if (!state.currentName) return;
  $("drawer-ports").classList.remove("hidden");
  await loadPorts();
}

async function loadPorts() {
  const name = state.currentName;
  if (!name) return;
  const body = $("ports-body");
  body.innerHTML = `<div class="empty-state"><p>Checking sandbox ports…</p></div>`;
  try {
    const data = await api(`/api/sandboxes/${encodeURIComponent(name)}/ports`);
    renderPortsDrawer(data);
  } catch (err) {
    body.innerHTML = `<div class="form-error">${escapeHtml(err.message)}</div>`;
  }
}

function renderPortsDrawer(data) {
  const body = $("ports-body");
  const vmRunning = data.vmStatus === "running";
  const keepaliveActive = Boolean(data.keepaliveActive);
  const listening = Array.isArray(data.listening) ? data.listening : [];
  const published = Array.isArray(data.published) ? data.published : [];
  const publishedMap = new Map(published.map((p) => [p.sandboxPort, p]));

  $("ports-meta").textContent = [
    vmRunning ? "VM running" : `VM ${data.vmStatus || "stopped"}`,
    keepaliveActive ? "keepalive on" : "auto-stops after 30s idle",
  ].join(" · ");

  const sections = [];

  sections.push(`
    <div class="ports-status-card">
      <div class="ports-status-info min-w-0">
        <div class="ports-status-title">
          <span class="status-dot ${vmRunning ? "running" : "stopped"}"></span>
          <span>${vmRunning ? "Sandbox Running" : `Sandbox ${escapeHtml(data.vmStatus || "Stopped")}`}</span>
        </div>
        <p class="muted small">${
          keepaliveActive
            ? "Keepalive is active — web servers stay running while you browse."
            : "Sandbox auto-stops 30s after idle. Enable keepalive or open a preview to keep web servers alive."
        }</p>
      </div>
      <button type="button" id="btn-toggle-keepalive" class="btn ${
        keepaliveActive ? "btn-ghost" : "btn-primary"
      } btn-sm" data-enable="${keepaliveActive ? "0" : "1"}">${
        keepaliveActive ? "Stop Keepalive" : vmRunning ? "Keep Alive" : "Wake VM"
      }</button>
    </div>`);

  if (listening.length) {
    sections.push(`
      <div class="diff-section">
        <h4>Listening Inside Sandbox</h4>
        <div class="port-list">
          ${listening
            .map((item) => {
              const pub = publishedMap.get(item.port);
              const fullUrl = `${location.origin}${item.previewUrl}`;
              const procLabel = item.process ? `${item.process}` : "tcp server";
              return `
                <div class="port-row">
                  <div class="port-row-main min-w-0">
                    <div class="port-row-title">
                      <span class="port-badge">:${escapeHtml(String(item.port))}</span>
                      <span class="truncate">${escapeHtml(procLabel)}</span>
                      ${pub?.active ? `<span class="badge badge-live">live</span>` : ""}
                    </div>
                    <div class="port-row-sub truncate">${escapeHtml(item.bindAddress)} · ${escapeHtml(
                      item.previewUrl
                    )}</div>
                  </div>
                  <div class="port-row-actions">
                    <button type="button" class="btn btn-ghost btn-xs" data-copy-preview="${escapeHtml(
                      fullUrl
                    )}">Copy</button>
                    <a class="btn btn-primary btn-xs" href="${escapeHtml(
                      item.previewUrl
                    )}" target="_blank" rel="noopener noreferrer">Open ↗</a>
                  </div>
                </div>`;
            })
            .join("")}
        </div>
      </div>`);
  } else {
    sections.push(`
      <div class="diff-section">
        <h4>Listening Inside Sandbox</h4>
        <div class="ports-empty-note">${
          vmRunning
            ? "No web servers are currently listening inside this sandbox. Ask the agent to start a server (bound to <code>0.0.0.0</code>), then tap refresh."
            : "The sandbox VM is stopped, so any background web servers stopped with it. Wake the VM or ask the agent to serve the app again."
        }</div>
      </div>`);
  }

  if (published.length) {
    sections.push(`
      <div class="diff-section">
        <h4>Published Ports</h4>
        <div class="port-list">
          ${published
            .map((p) => {
              const fullUrl = `${location.origin}${p.previewUrl}`;
              const hostInfo =
                p.active && p.hostPort
                  ? `${p.hostIp || "127.0.0.1"}:${p.hostPort}`
                  : "inactive (starts on open)";
              return `
                <div class="port-row">
                  <div class="port-row-main min-w-0">
                    <div class="port-row-title">
                      <span class="port-badge">:${escapeHtml(String(p.sandboxPort))}</span>
                      <span class="badge ${p.active ? "badge-live" : ""}">${
                        p.active ? "published" : "inactive"
                      }</span>
                    </div>
                    <div class="port-row-sub truncate">${escapeHtml(hostInfo)}</div>
                  </div>
                  <div class="port-row-actions">
                    <button type="button" class="btn btn-ghost btn-xs" data-copy-preview="${escapeHtml(
                      fullUrl
                    )}">Copy</button>
                    <a class="btn btn-primary btn-xs" href="${escapeHtml(
                      p.previewUrl
                    )}" target="_blank" rel="noopener noreferrer">Open ↗</a>
                    <button type="button" class="btn btn-danger btn-xs" data-unpublish-port="${escapeHtml(
                      String(p.sandboxPort)
                    )}" aria-label="Unpublish port ${escapeHtml(String(p.sandboxPort))}">✕</button>
                  </div>
                </div>`;
            })
            .join("")}
        </div>
      </div>`);
  }

  body.innerHTML = sections.join("");

  $("btn-toggle-keepalive")?.addEventListener("click", (ev) => {
    const enable = ev.currentTarget.getAttribute("data-enable") === "1";
    void toggleSandboxKeepalive(enable);
  });

  body.querySelectorAll("[data-copy-preview]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const url = btn.getAttribute("data-copy-preview") || "";
      navigator.clipboard?.writeText(url).then(
        () => showToast("Copied preview URL"),
        () => showToast(url)
      );
    });
  });

  body.querySelectorAll("[data-unpublish-port]").forEach((btn) => {
    btn.addEventListener("click", () => {
      const port = Number(btn.getAttribute("data-unpublish-port"));
      if (Number.isInteger(port)) {
        void unpublishSandboxPortUi(port);
      }
    });
  });
}

async function toggleSandboxKeepalive(enable) {
  const name = state.currentName;
  if (!name) return;
  const btn = $("btn-toggle-keepalive");
  if (btn) {
    btn.disabled = true;
    btn.textContent = enable ? "Starting…" : "Stopping…";
  }
  try {
    await api(`/api/sandboxes/${encodeURIComponent(name)}/keepalive`, {
      method: enable ? "POST" : "DELETE",
    });
    showToast(enable ? "Keepalive active" : "Keepalive stopped");
    await loadPorts();
  } catch (err) {
    showToast(err.message, 3500);
    if (btn) btn.disabled = false;
  }
}

async function submitPublishPort(e) {
  e.preventDefault();
  const name = state.currentName;
  if (!name) return;
  const input = $("port-input");
  const port = Number(input.value.trim());
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    showToast("Enter a valid port (1–65535)");
    return;
  }
  const btn = $("btn-publish-port");
  btn.disabled = true;
  btn.textContent = "Publishing…";
  try {
    await api(`/api/sandboxes/${encodeURIComponent(name)}/ports`, {
      method: "POST",
      body: JSON.stringify({ port }),
    });
    input.value = "";
    showToast(`Published port ${port}`);
    await loadPorts();
  } catch (err) {
    showToast(err.message, 3800);
  } finally {
    btn.disabled = false;
    btn.textContent = "Publish";
  }
}

async function unpublishSandboxPortUi(port) {
  const name = state.currentName;
  if (!name) return;
  try {
    await api(`/api/sandboxes/${encodeURIComponent(name)}/ports/${encodeURIComponent(String(port))}`, {
      method: "DELETE",
    });
    showToast(`Unpublished port ${port}`);
    await loadPorts();
  } catch (err) {
    showToast(err.message, 3500);
  }
}

// --- Diff Drawer ---

async function openDiffDrawer() {
  if (!state.currentName) return;
  $("drawer-diff").classList.remove("hidden");
  await loadDiff();
}

async function loadDiff() {
  const name = state.currentName;
  if (!name) return;
  const body = $("diff-body");
  const fetchBtn = $("btn-fetch-mac");
  body.innerHTML = `<div class="empty-state"><p>Loading git diff…</p></div>`;
  fetchBtn.classList.add("hidden");

  try {
    const data = await api(`/api/sandboxes/${encodeURIComponent(name)}/diff`);
    $("diff-meta").textContent = [data.branch, data.workingDir].filter(Boolean).join(" · ");
    fetchBtn.classList.toggle("hidden", !data.canFetch);

    if (!data.isGitRepo) {
      body.innerHTML = `<div class="empty-state"><p>Working directory is not a git repository.</p><p class="small">${escapeHtml(
        data.workingDir
      )}</p></div>`;
      return;
    }

    const sections = [];

    if (data.statusShort) {
      sections.push(`
        <div class="diff-section">
          <h4>Working Tree Status</h4>
          <pre class="diff-pre">${escapeHtml(data.statusShort.trim())}</pre>
        </div>`);
    }

    if (data.commits && data.commits.length) {
      const heading = data.commitsAheadOnly ? "Commits Ahead" : "Recent Commits";
      sections.push(`
        <div class="diff-section">
          <h4>${heading}</h4>
          <div class="commit-list">
            ${data.commits
              .map(
                (c) => `
              <div class="commit-row">
                <span class="commit-hash">${escapeHtml(c.hash)}</span>
                <span class="min-w-0 truncate" style="flex:1">${escapeHtml(c.subject)}</span>
                <span class="muted small">${escapeHtml(c.relativeDate)}</span>
              </div>`
              )
              .join("")}
          </div>
        </div>`);
    }

    if (data.diff) {
      const formatted = data.diff
        .split("\n")
        .map((line) => {
          let cls = "diff-line";
          if (line.startsWith("diff --git") || line.startsWith("+++") || line.startsWith("---")) {
            cls += " diff-file";
          } else if (line.startsWith("@@")) {
            cls += " diff-hunk";
          } else if (line.startsWith("+")) {
            cls += " diff-add";
          } else if (line.startsWith("-")) {
            cls += " diff-del";
          }
          return `<span class="${cls}">${escapeHtml(line)}</span>`;
        })
        .join("");
      sections.push(`
        <div class="diff-section">
          <h4>Uncommitted Diff${data.truncated ? " (truncated)" : ""}</h4>
          <pre class="diff-pre">${formatted}</pre>
        </div>`);
    } else if (!data.statusShort) {
      sections.push(`<div class="empty-state"><p>Working tree is clean.</p></div>`);
    }

    body.innerHTML = sections.join("");
  } catch (err) {
    body.innerHTML = `<div class="form-error">${escapeHtml(err.message)}</div>`;
  }
}

async function fetchToMac() {
  const name = state.currentName;
  if (!name) return;
  const btn = $("btn-fetch-mac");
  btn.disabled = true;
  btn.textContent = "Fetching…";
  try {
    const res = await api(`/api/sandboxes/${encodeURIComponent(name)}/fetch`, {
      method: "POST",
    });
    showToast(`Fetched ${res.remote}`);
  } catch (err) {
    showToast(err.message, 3800);
  } finally {
    btn.disabled = false;
    btn.textContent = "Fetch to Mac";
  }
}

// --- Logs Drawer ---

async function openLogsDrawer() {
  if (!state.currentName) return;
  $("drawer-logs").classList.remove("hidden");
  await loadLogs();
}

async function loadLogs() {
  if (!state.currentName) return;
  try {
    const { logs } = await api(
      `/api/sandboxes/${encodeURIComponent(state.currentName)}/logs?limit=300`
    );
    state.logs = logs || [];
    renderLogs(true);
  } catch (err) {
    $("logs-body").innerHTML = `<div class="form-error">${escapeHtml(err.message)}</div>`;
  }
}

function renderLogs(scrollBottom = false) {
  const body = $("logs-body");
  const compact = $("logs-hide-json").checked;
  const filtered = compact
    ? state.logs.filter((l) => !(l.stream === "stdout" && l.line.trim().startsWith("{")))
    : state.logs;

  if (!filtered.length) {
    body.innerHTML = `<div class="empty-state"><p>No logs yet.</p></div>`;
    return;
  }

  body.innerHTML = filtered
    .map(
      (l) =>
        `<div class="log-line log-${escapeHtml(l.stream)}">${escapeHtml(l.line)}</div>`
    )
    .join("");

  if (scrollBottom) {
    body.scrollTop = body.scrollHeight;
  }
}

async function runQuickExec(e) {
  e.preventDefault();
  if (!state.currentName) return;
  const input = $("exec-input");
  const cmd = input.value.trim();
  if (!cmd) return;
  const btn = $("btn-exec-run");
  btn.disabled = true;
  input.value = "";
  try {
    await api(`/api/sandboxes/${encodeURIComponent(state.currentName)}/exec`, {
      method: "POST",
      body: JSON.stringify({ command: cmd }),
    });
    await loadLogs();
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

// --- Settings / Menu Modal ---

function openMenuModal() {
  if (!state.currentSandbox) return;
  const activeModel = getActiveSession()?.model || state.currentSandbox.model || "";
  $("menu-model").value = activeModel;
  const compactBtn = $("btn-menu-compact");
  if (compactBtn) {
    compactBtn.disabled = state.compacting;
    compactBtn.textContent = state.compacting ? "Compacting…" : "Compact Context";
  }
  $("modal-menu").classList.remove("hidden");
  void loadUnslothModels();
}

async function saveSandboxSettings() {
  if (!state.currentName) return;
  const btn = $("btn-save-settings");
  btn.disabled = true;
  try {
    const modelVal = $("menu-model").value.trim() || null;
    const { sandbox, contextUsage, totalCostUsd } = await api(
      `/api/sandboxes/${encodeURIComponent(state.currentName)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          model: modelVal,
          ...(state.sessionId != null ? { sessionId: state.sessionId } : {}),
        }),
      }
    );
    state.currentSandbox = sandbox;
    const active = getActiveSession();
    if (active) {
      active.model = sandbox.model;
    }
    if (contextUsage !== undefined) {
      state.contextUsage = contextUsage;
    }
    if (typeof totalCostUsd === "number") {
      state.totalCostUsd = totalCostUsd;
    }
    renderChatHeader();
    renderContextBar();
    closeModal("modal-menu");
    showToast(sandbox.model ? `Model set to ${sandbox.model}` : "Reset to default model");
  } catch (err) {
    showToast(err.message);
  } finally {
    btn.disabled = false;
  }
}

async function deleteCurrentSandbox() {
  const name = state.currentName;
  if (!name) return;
  if (!confirm(`Delete sandbox "${name}"? This stops and removes the microVM.`)) {
    return;
  }
  const btn = $("btn-delete-sandbox");
  btn.disabled = true;
  btn.textContent = "Deleting…";
  try {
    await api(`/api/sandboxes/${encodeURIComponent(name)}`, { method: "DELETE" });
    closeModal("modal-menu");
    showToast(`Deleted ${name}`);
    showHome();
  } catch (err) {
    showToast(err.message, 3800);
  } finally {
    btn.disabled = false;
    btn.textContent = "Delete Sandbox";
  }
}

function closeModal(id) {
  $(id)?.classList.add("hidden");
  if (id === "modal-new" && state.newForm.creating && state.view === "home") {
    void loadSandboxes();
  }
}

// --- Event Wiring ---

function init() {
  $("btn-refresh-list").addEventListener("click", () => {
    void loadHealth();
    loadSandboxes();
  });
  $("btn-new-sandbox").addEventListener("click", openNewSandboxModal);
  $("btn-back").addEventListener("click", showHome);
  $("btn-new-session").addEventListener("click", createNewSession);
  $("btn-manage-session").addEventListener("click", openSessionModal);
  $("form-session-edit").addEventListener("submit", saveSessionTitle);
  $("btn-archive-session").addEventListener("click", archiveCurrentSession);
  $("btn-context-toggle").addEventListener("click", toggleContextDetails);
  $("btn-open-ports").addEventListener("click", openPortsDrawer);
  $("btn-refresh-ports").addEventListener("click", loadPorts);
  $("form-publish-port").addEventListener("submit", submitPublishPort);
  document.querySelectorAll("[data-port-preset]").forEach((chip) => {
    chip.addEventListener("click", () => {
      const input = $("port-input");
      if (input) {
        input.value = chip.getAttribute("data-port-preset") || "";
        input.focus();
      }
    });
  });
  $("btn-open-diff").addEventListener("click", openDiffDrawer);
  $("btn-refresh-diff").addEventListener("click", loadDiff);
  $("btn-fetch-mac").addEventListener("click", fetchToMac);
  $("btn-open-logs").addEventListener("click", openLogsDrawer);
  $("btn-refresh-logs").addEventListener("click", loadLogs);
  $("logs-hide-json").addEventListener("change", () => renderLogs(true));
  $("form-quick-exec").addEventListener("submit", runQuickExec);
  $("btn-open-menu").addEventListener("click", openMenuModal);
  $("btn-save-settings").addEventListener("click", saveSandboxSettings);
  $("btn-menu-compact").addEventListener("click", triggerCompactSession);
  $("btn-menu-reset").addEventListener("click", triggerResetSession);
  $("btn-delete-sandbox").addEventListener("click", deleteCurrentSandbox);
  $("form-new-sandbox").addEventListener("submit", submitNewSandbox);
  $("new-repo").addEventListener("change", updateNewModeVisibility);
  $("chat-form").addEventListener("submit", sendPrompt);
  $("btn-stop").addEventListener("click", cancelActiveTurn);

  // Busy composer Steer / Queue toggle
  document.querySelectorAll("#composer-busy-bar .busy-mode-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const mode = btn.getAttribute("data-when-busy");
      if (mode === "steer" || mode === "followUp") {
        state.whenBusy = mode;
        renderComposerState();
      }
    });
  });

  const chatInput = $("chat-input");
  chatInput.addEventListener("input", () => {
    state.pendingRequestId = null;
    autoGrowTextarea(chatInput);
  });
  chatInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing && window.innerWidth >= 640) {
      e.preventDefault();
      $("chat-form").requestSubmit();
    }
  });
  chatInput.addEventListener("paste", (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const files = [];
    for (const item of items) {
      if (item.kind === "file" && item.type.startsWith("image/")) {
        const f = item.getAsFile();
        if (f) files.push(f);
      }
    }
    if (files.length) {
      e.preventDefault();
      void addPendingImageFiles(files);
    }
  });

  $("btn-attach-image").addEventListener("click", () => {
    $("chat-file-input").click();
  });
  $("chat-file-input").addEventListener("change", (e) => {
    const input = e.target;
    if (input.files && input.files.length) {
      void addPendingImageFiles(input.files);
      input.value = "";
    }
  });

  // Delegated lightbox trigger and broken-image fallback inside chat messages
  $("chat-messages").addEventListener("click", (e) => {
    const btn = e.target.closest?.("[data-lightbox-src]");
    if (!btn) return;
    openLightbox(
      btn.getAttribute("data-lightbox-src") || "",
      btn.getAttribute("data-lightbox-alt") || ""
    );
  });
  $("chat-messages").addEventListener(
    "error",
    (e) => {
      const target = e.target;
      if (target && target.classList?.contains("chat-image")) {
        target.closest(".chat-image-figure")?.classList.add("broken");
      }
    },
    true
  );
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      for (const modalId of [
        "modal-lightbox",
        "modal-session",
        "modal-menu",
        "drawer-ports",
        "drawer-diff",
        "drawer-logs",
      ]) {
        if (!$(modalId)?.classList.contains("hidden")) {
          closeModal(modalId);
          break;
        }
      }
    }
  });

  // Segmented controls
  document.querySelectorAll("#new-mode-wrap .seg-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      setWorkspaceMode(btn.getAttribute("data-ws-mode") || "clone");
    });
  });

  $("new-model").addEventListener("input", () => {
    state.newForm.modelTouched = true;
  });

  // Model preset chips
  document.querySelectorAll("[data-model-target]").forEach((chip) => {
    chip.addEventListener("click", () => {
      const targetId = chip.getAttribute("data-model-target");
      const target = $(targetId);
      if (target) {
        target.value = chip.getAttribute("data-model-val") || "";
        if (targetId === "new-model") state.newForm.modelTouched = true;
      }
    });
  });

  void loadProfiles();

  // Modal close triggers
  document.querySelectorAll("[data-close]").forEach((el) => {
    el.addEventListener("click", () => closeModal(el.getAttribute("data-close")));
  });

  // Re-sync cleanly when unlocking iPhone or returning to PWA
  let swReg = null;
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      swReg?.update().catch(() => {});
      if (state.view === "chat" && state.currentName) {
        loadMessages(state.currentName, false, state.sessionId);
        connectSSE(state.currentName, state.sessionId);
      } else if (state.view === "home") {
        void loadHealth();
        loadSandboxes();
      }
    }
  });

  if ("serviceWorker" in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloadingForSw = false;
    navigator.serviceWorker.addEventListener("controllerchange", () => {
      if (hadController && !reloadingForSw) {
        reloadingForSw = true;
        location.reload();
      }
    });
    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        swReg = reg;
        reg.update().catch(() => {});
      })
      .catch(() => {});
  }

  // Deep link via URL hash (#sandbox-name)
  const initialHash = decodeURIComponent(location.hash.replace(/^#/, "")).trim();
  if (initialHash) {
    openSandbox(initialHash);
  } else {
    showHome();
  }
}

init();
