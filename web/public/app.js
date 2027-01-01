// Mobile-first PWA frontend for sbx-web

const state = {
  view: "home", // "home" | "chat"
  sandboxes: [],
  profiles: [],
  repos: [],
  unslothModels: [],
  currentName: null,
  currentSandbox: null,
  messages: [],
  contextUsage: null,
  contextExpanded: false,
  busy: false,
  statusMessage: null,
  sse: null,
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
    const str = k >= 100 ? k.toFixed(1) : k >= 10 ? k.toFixed(1) : k.toFixed(1);
    return `${str.replace(/\.0$/, "")}K`;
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

  text = escapeHtml(text);

  // Headings
  text = text.replace(/^### (.+)$/gm, "<h3>$1</h3>");
  text = text.replace(/^## (.+)$/gm, "<h2>$1</h2>");
  text = text.replace(/^# (.+)$/gm, "<h1>$1</h1>");

  // Bold & italic
  text = text.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  text = text.replace(/(^|[^*])\*([^*\n]+)\*/g, "$1<em>$2</em>");

  // Links (only http/https)
  text = text.replace(
    /\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)/g,
    '<a href="$2" target="_blank" rel="noopener noreferrer">$1</a>'
  );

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
  html = html.replace(/\u0000INLINECODE_(\d+)\u0000/g, (_, idxStr) => {
    return `<code>${escapeHtml(inlineCodes[Number(idxStr)])}</code>`;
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
  if (typeof args.command === "string") return args.command;
  if (typeof args.path === "string") return args.path;
  if (typeof args.query === "string") return args.query;
  const keys = Object.keys(args);
  if (!keys.length) return "";
  const first = args[keys[0]];
  return typeof first === "string" ? first : JSON.stringify(args).slice(0, 80);
}

// --- View Routing ---

function showHome() {
  disconnectSSE();
  state.view = "home";
  state.currentName = null;
  state.currentSandbox = null;
  state.contextUsage = null;
  state.contextExpanded = false;
  state.pendingImages = [];
  renderPendingAttachments();
  renderContextBar();
  $("view-chat").classList.remove("active");
  $("view-home").classList.add("active");
  if (location.hash) history.replaceState(null, "", "/");
  loadSandboxes();
  clearInterval(state.homeTimer);
  state.homeTimer = setInterval(loadSandboxes, 8000);
}

async function openSandbox(name) {
  clearInterval(state.homeTimer);
  state.view = "chat";
  state.currentName = name;
  state.contextUsage = null;
  state.contextExpanded = false;
  state.pendingImages = [];
  renderPendingAttachments();
  renderContextBar();
  $("view-home").classList.remove("active");
  $("view-chat").classList.add("active");
  $("chat-title").textContent = name;
  $("chat-subtitle").textContent = "Loading…";
  $("chat-messages").innerHTML = `<div class="empty-state"><p>Loading conversation…</p></div>`;
  if (location.hash !== `#${encodeURIComponent(name)}`) {
    history.replaceState(null, "", `#${encodeURIComponent(name)}`);
  }

  await loadMessages(name, true);
  connectSSE(name);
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

// --- Chat View ---

async function loadMessages(name, scrollBottom = false) {
  try {
    const data = await api(`/api/sandboxes/${encodeURIComponent(name)}/messages`);
    if (state.currentName !== name) return;
    state.currentSandbox = data.sandbox;
    state.messages = data.messages || [];
    state.contextUsage = data.contextUsage || null;
    state.busy = Boolean(data.busy);
    state.statusMessage = data.statusMessage || null;
    renderChatHeader();
    renderContextBar();
    renderMessages(scrollBottom);
    renderComposerState();
  } catch (err) {
    showToast(err.message);
  }
}

function renderChatHeader() {
  const s = state.currentSandbox;
  $("chat-title").textContent = state.currentName || "";
  const dot = $("chat-status-dot");
  dot.className = `status-dot ${state.busy ? "busy" : "running"}`;
  if (!s) return;
  const parts = [s.profile ? profileShortLabel(s.profile) : s.agent];
  if (s.model) parts.push(s.model);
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

  const used = Math.max(0, Number(ctx.usedTokens) || 0);
  const win = typeof ctx.contextWindow === "number" && ctx.contextWindow > 0 ? ctx.contextWindow : null;
  const avail = win !== null ? Math.max(0, win - used) : null;
  const rawPct = win !== null ? (used / win) * 100 : null;
  const clampedPct = rawPct !== null ? Math.min(100, Math.max(0, rawPct)) : 0;

  let level = "ok";
  if (ctx.compacting) {
    level = "compacting";
  } else if (rawPct !== null && rawPct >= 85) {
    level = "danger";
  } else if (rawPct !== null && rawPct >= 65) {
    level = "warn";
  }
  bar.setAttribute("data-level", level);

  const prefix = ctx.estimated && used > 0 ? "~" : "";
  $("context-label").textContent = ctx.compacting ? "Compacting" : "Context";
  $("context-used-text").textContent =
    win !== null
      ? `${prefix}${formatTokensCompact(used)} / ${formatTokensCompact(win)}`
      : `${prefix}${formatTokensCompact(used)} used`;

  $("context-avail-text").textContent =
    avail !== null ? `${formatTokensCompact(avail)} free` : "window unknown";

  const pctLabel =
    ctx.compacting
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

  if (ctx.compacting) {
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

    // Ensure tiny non-zero usage (e.g. 0.5% of 1M) remains subtly visible on the bar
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

  let statusNote = "";
  let noteClass = "context-note";
  if (ctx.compacting) {
    statusNote = "Compacting older turns to free up context space…";
    noteClass += " context-note-warn";
  } else if (rawPct !== null && rawPct >= 85) {
    statusNote = "Near context limit — pi will auto-compact soon.";
    noteClass += " context-note-danger";
  } else if (rawPct !== null && rawPct >= 65) {
    statusNote = "Over 65% used — pi auto-compacts near the limit.";
    noteClass += " context-note-warn";
  } else if (win === null) {
    statusNote = "Context window limit unknown for this model.";
  } else if (ctx.estimated && used > 0) {
    statusNote = "Live estimate while streaming; snaps to exact provider usage each step.";
  } else {
    statusNote = "Exact usage from latest model step.";
  }

  const modelLabel = ctx.model || state.currentSandbox?.model || "default";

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
    <div class="${noteClass}"><span>${escapeHtml(statusNote)}</span></div>
  `;
}

function renderComposerState() {
  $("btn-send").classList.toggle("hidden", state.busy);
  $("btn-stop").classList.toggle("hidden", !state.busy);
  $("chat-input").disabled = state.busy;
  $("btn-attach-image").disabled = state.busy;
  $("chat-status-dot").className = `status-dot ${state.busy ? "busy" : "running"}`;
  const banner = $("chat-banner");
  if (state.statusMessage) {
    banner.textContent = state.statusMessage;
    banner.classList.remove("hidden");
  } else {
    banner.textContent = "";
    banner.classList.add("hidden");
  }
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

  if (!state.messages.length) {
    const profileId = state.currentSandbox?.profile;
    const hint =
      PROFILE_META_FALLBACK[profileId]?.hint ||
      "Send a prompt below — runs continue even if you lock your phone.";
    container.innerHTML = `
      <div class="empty-state">
        <p>Ready in <strong>${escapeHtml(state.currentName)}</strong>.</p>
        <p class="small">${escapeHtml(hint)}</p>
      </div>`;
    return;
  }

  // Remember which <details> elements the user expanded so live re-renders keep them open
  const openDetails = new Set();
  container.querySelectorAll("details[data-detail-key][open]").forEach((el) => {
    openDetails.add(el.getAttribute("data-detail-key"));
  });

  container.innerHTML = state.messages
    .map((m) => {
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
        return `<div class="msg msg-user">${userImgs}${textHtml}</div>`;
      }
      const thinkKey = `think-${m.id}`;
      const thinkingHtml = m.thinking
        ? `<details class="collapsible" data-detail-key="${thinkKey}"${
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
              ? "running…"
              : t.status === "error"
                ? "error"
                : t.durationMs !== undefined
                  ? `${t.durationMs}ms ✓`
                  : "✓";
          const argsPretty =
            t.args && Object.keys(t.args).length ? JSON.stringify(t.args, null, 2) : "";
          const bodyParts = [];
          if (argsPretty) bodyParts.push(`Args:\n${argsPretty}`);
          if (t.output) bodyParts.push(`Output:\n${t.output}`);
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
          return `<details class="collapsible" data-detail-key="${escapeHtml(key)}"${
            openDetails.has(key) ? " open" : ""
          }>
            <summary>
              <span class="tool-summary-left">
                <span class="tool-name">${escapeHtml(t.name)}</span>
                <span class="tool-arg-preview">${escapeHtml(preview)}</span>
              </span>
              <span class="tool-status ${escapeHtml(t.status)}">${escapeHtml(statusLabel)}</span>
            </summary>
            <div class="collapsible-body">${escapeHtml(bodyParts.join("\n\n") || "(no output)")}${toolImgsHtml}</div>
          </details>`;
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

      const streamingTag =
        m.status === "streaming"
          ? `<span class="streaming-indicator">● Streaming…</span>`
          : `<span>${escapeHtml(m.agent || "")}${m.model ? ` · ${escapeHtml(m.model)}` : ""}</span>`;

      const errHtml = m.error
        ? `<div class="msg-error">${escapeHtml(m.error)}</div>`
        : "";

      return `
        <div class="msg msg-assistant" data-msg-id="${m.id}">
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

  container.querySelectorAll(".copy-code-btn").forEach((btn) => {
    btn.addEventListener("click", () => {
      const code = btn.closest(".code-block")?.querySelector("code")?.textContent || "";
      navigator.clipboard?.writeText(code).then(() => showToast("Copied code"));
    });
  });

  if (shouldScroll) {
    container.scrollTop = container.scrollHeight;
  }
}

let renderScheduled = false;
function scheduleRenderMessages() {
  if (renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    renderMessages(false);
  });
}

function findOrAddMessage(msg) {
  const idx = state.messages.findIndex((m) => m.id === msg.id);
  if (idx >= 0) {
    state.messages[idx] = msg;
  } else {
    state.messages.push(msg);
  }
}

function connectSSE(name) {
  disconnectSSE();
  const es = new EventSource(`/api/sandboxes/${encodeURIComponent(name)}/stream`);
  state.sse = es;

  es.addEventListener("snapshot", (ev) => {
    const data = JSON.parse(ev.data);
    state.busy = Boolean(data.busy);
    state.statusMessage = data.statusMessage || null;
    if (data.contextUsage !== undefined) {
      state.contextUsage = data.contextUsage;
      renderContextBar();
    }
    if (data.message) {
      findOrAddMessage(data.message);
      renderMessages(false);
    }
    renderComposerState();
  });

  es.addEventListener("context", (ev) => {
    const data = JSON.parse(ev.data);
    if (data.contextUsage) {
      state.contextUsage = data.contextUsage;
      renderContextBar();
    }
  });

  es.addEventListener("status", (ev) => {
    const data = JSON.parse(ev.data);
    state.statusMessage = data.message || null;
    renderComposerState();
  });

  es.addEventListener("run_start", (ev) => {
    const data = JSON.parse(ev.data);
    state.busy = true;
    if (data.contextUsage) {
      state.contextUsage = data.contextUsage;
      renderContextBar();
    }
    if (data.userMessage) findOrAddMessage(data.userMessage);
    if (data.assistantMessage) findOrAddMessage(data.assistantMessage);
    renderComposerState();
    renderMessages(true);
  });

  es.addEventListener("thinking_delta", (ev) => {
    const data = JSON.parse(ev.data);
    const msg = state.messages.find((m) => m.id === data.messageId);
    if (msg) {
      msg.thinking = (msg.thinking || "") + data.delta;
      scheduleRenderMessages();
    }
  });

  es.addEventListener("text_delta", (ev) => {
    const data = JSON.parse(ev.data);
    const msg = state.messages.find((m) => m.id === data.messageId);
    if (msg) {
      msg.content = (msg.content || "") + data.delta;
      scheduleRenderMessages();
    }
  });

  for (const evtName of ["tool_start", "tool_update", "tool_end"]) {
    es.addEventListener(evtName, (ev) => {
      const data = JSON.parse(ev.data);
      const msg = state.messages.find((m) => m.id === data.messageId);
      if (msg && data.tool) {
        msg.tool_calls = msg.tool_calls || [];
        const idx = msg.tool_calls.findIndex((t) => t.id === data.tool.id);
        if (idx >= 0) msg.tool_calls[idx] = data.tool;
        else msg.tool_calls.push(data.tool);
        if (Array.isArray(data.images)) {
          msg.images = data.images;
        }
        scheduleRenderMessages();
      }
    });
  }

  es.addEventListener("run_end", (ev) => {
    const data = JSON.parse(ev.data);
    state.busy = false;
    state.statusMessage = null;
    if (data.contextUsage) {
      state.contextUsage = data.contextUsage;
      renderContextBar();
    }
    if (data.message) {
      findOrAddMessage(data.message);
    }
    renderComposerState();
    renderMessages(false);
  });

  es.addEventListener("log", (ev) => {
    const entry = JSON.parse(ev.data);
    state.logs.push(entry);
    if (state.logs.length > 500) state.logs.shift();
    if (!$("drawer-logs").classList.contains("hidden")) {
      renderLogs(true);
    }
  });
}

function disconnectSSE() {
  if (state.sse) {
    state.sse.close();
    state.sse = null;
  }
}

async function sendPrompt(e) {
  e.preventDefault();
  if (state.busy || !state.currentName) return;
  const input = $("chat-input");
  const prompt = input.value.trim();
  const attachments = [...state.pendingImages];
  if (!prompt && !attachments.length) return;

  input.value = "";
  autoGrowTextarea(input);
  state.pendingImages = [];
  renderPendingAttachments();
  state.busy = true;
  renderComposerState();

  try {
    const payload = { prompt };
    if (attachments.length) {
      payload.images = attachments.map((img) => ({
        name: img.name,
        mimeType: img.mimeType,
        data: img.dataUrl,
      }));
    }
    const data = await api(`/api/sandboxes/${encodeURIComponent(state.currentName)}/messages`, {
      method: "POST",
      body: JSON.stringify(payload),
    });
    if (data.userMessage) findOrAddMessage(data.userMessage);
    if (data.assistantMessage) findOrAddMessage(data.assistantMessage);
    renderMessages(true);
  } catch (err) {
    state.busy = false;
    state.pendingImages = attachments;
    renderPendingAttachments();
    renderComposerState();
    input.value = prompt;
    showToast(err.message);
  }
}

async function cancelActiveTurn() {
  if (!state.currentName) return;
  try {
    await api(`/api/sandboxes/${encodeURIComponent(state.currentName)}/cancel`, {
      method: "POST",
    });
    showToast("Stopping turn…");
  } catch (err) {
    showToast(err.message);
  }
}

function autoGrowTextarea(el) {
  el.style.height = "auto";
  el.style.height = `${Math.min(el.scrollHeight, 140)}px`;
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
  $("menu-model").value = state.currentSandbox.model || "";
  $("modal-menu").classList.remove("hidden");
  void loadUnslothModels();
}

async function saveSandboxSettings() {
  if (!state.currentName) return;
  const btn = $("btn-save-settings");
  btn.disabled = true;
  try {
    const { sandbox, contextUsage } = await api(
      `/api/sandboxes/${encodeURIComponent(state.currentName)}`,
      {
        method: "PATCH",
        body: JSON.stringify({
          model: $("menu-model").value.trim() || null,
        }),
      }
    );
    state.currentSandbox = sandbox;
    if (contextUsage !== undefined) {
      state.contextUsage = contextUsage;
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
  $("btn-refresh-list").addEventListener("click", loadSandboxes);
  $("btn-new-sandbox").addEventListener("click", openNewSandboxModal);
  $("btn-back").addEventListener("click", showHome);
  $("btn-context-toggle").addEventListener("click", toggleContextDetails);
  $("btn-open-diff").addEventListener("click", openDiffDrawer);
  $("btn-refresh-diff").addEventListener("click", loadDiff);
  $("btn-fetch-mac").addEventListener("click", fetchToMac);
  $("btn-open-logs").addEventListener("click", openLogsDrawer);
  $("btn-refresh-logs").addEventListener("click", loadLogs);
  $("logs-hide-json").addEventListener("change", () => renderLogs(true));
  $("form-quick-exec").addEventListener("submit", runQuickExec);
  $("btn-open-menu").addEventListener("click", openMenuModal);
  $("btn-save-settings").addEventListener("click", saveSandboxSettings);
  $("btn-delete-sandbox").addEventListener("click", deleteCurrentSandbox);
  $("form-new-sandbox").addEventListener("submit", submitNewSandbox);
  $("new-repo").addEventListener("change", updateNewModeVisibility);
  $("chat-form").addEventListener("submit", sendPrompt);
  $("btn-stop").addEventListener("click", cancelActiveTurn);

  const chatInput = $("chat-input");
  chatInput.addEventListener("input", () => autoGrowTextarea(chatInput));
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
    if (e.key === "Escape" && !$("modal-lightbox").classList.contains("hidden")) {
      closeModal("modal-lightbox");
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
        loadMessages(state.currentName, false);
        connectSSE(state.currentName);
      } else if (state.view === "home") {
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
