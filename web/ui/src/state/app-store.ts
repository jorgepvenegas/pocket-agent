import type {
  ChatItem,
  CompactionStatusInfo,
  ContextUsage,
  DurableViewSnapshot,
  LogEntry,
  QueuedInputItem,
  RepoInfo,
  RetryStatusInfo,
  RunFailureInfo,
  SandboxProfile,
  SandboxRecord,
  SandboxSummary,
  SessionSummary,
} from "@shared/types.ts";
import { batch, createMemo, createRoot, createSignal } from "solid-js";
import { createStore, produce, reconcile } from "solid-js/store";
import { showToast } from "~/components/ui/toast";
import {
  type CreateSandboxPayload,
  createSandboxStream,
  deleteQueuedMessage,
  deleteSandbox,
  deleteSession,
  fetchHealth,
  fetchLogs,
  fetchMessages,
  fetchProfiles,
  fetchRepos,
  fetchSandboxes,
  fetchUnslothModels,
  type HealthResponse,
  patchSandbox,
  patchSession,
  type PendingImage,
  postCancel,
  postCompact,
  postContinue,
  postMessage,
  postReset,
  postSession,
  type SendMessagePayload,
  type UnslothModelInfo,
} from "~/lib/api.ts";
import { generateRequestId } from "~/lib/format.ts";
import { connectSandboxSSE } from "~/lib/sse.ts";

// --- Store State Interfaces ---

export type AppView = "home" | "chat";

export interface AppState {
  view: AppView;
  health: HealthResponse | null;
  providerBannerDismissed: boolean;
  sandboxes: SandboxSummary[];
  sandboxesLoading: boolean;
  sandboxesError: string | null;
  profiles: SandboxProfile[];
  repos: RepoInfo[];
  reposLoading: boolean;
  unslothModels: UnslothModelInfo[];
  currentName: string | null;
  currentSandbox: SandboxRecord | null;
}

export interface ChatState {
  sessionId: number | null;
  sessions: SessionSummary[];
  liveMessages: ChatItem[];
  earlierMessages: ChatItem[];
  hasEarlier: boolean;
  beforeEntryId: number | null;
  loadingMessages: boolean;
  loadingEarlier: boolean;
  contextUsage: ContextUsage | null;
  totalCostUsd: number;
  contextExpanded: boolean;
  busy: boolean;
  queue: QueuedInputItem[];
  retry: RetryStatusInfo | null;
  compacting: boolean;
  compactions: CompactionStatusInfo[];
  compactionFailure: string | null;
  runFailure: RunFailureInfo | null;
  canContinue: boolean;
  statusMessage: string | null;
  logs: LogEntry[];
  scrollVersion: number;
}

export type WhenBusyMode = "followUp" | "steer";

export interface ComposerState {
  draftText: string;
  whenBusy: WhenBusyMode;
  pendingImages: PendingImage[];
  pendingRequestId: string | null;
  submitting: boolean;
}

export type CreateStatus = "idle" | "running" | "done" | "error";
export type CreateWorkspaceMode = "clone" | "mount" | "readonly";

export interface CreateLogLine {
  id: number;
  stream: "stdout" | "stderr" | "system";
  line: string;
}

export interface CreateState {
  profile: string;
  workspaceMode: CreateWorkspaceMode;
  repoPath: string;
  name: string;
  model: string;
  modelTouched: boolean;
  creating: boolean;
  creatingName: string | null;
  step: string;
  stepIndex: number;
  totalSteps: number;
  progressPct: number;
  status: CreateStatus;
  elapsedMs: number;
  logs: CreateLogLine[];
  error: string | null;
}

export type ActiveSheet =
  | "new-sandbox"
  | "ports"
  | "diff"
  | "logs"
  | "menu"
  | "session"
  | null;

export interface ConfirmDialogOptions {
  title: string;
  description?: string;
  confirmLabel?: string;
  cancelLabel?: string;
  destructive?: boolean;
  onConfirm: () => void | Promise<void>;
}

export interface ModalState {
  activeSheet: ActiveSheet;
  lightbox: {
    open: boolean;
    src: string;
    alt: string;
  };
  resetDialogOpen: boolean;
  confirmDialog: {
    open: boolean;
    title: string;
    description: string;
    confirmLabel: string;
    cancelLabel: string;
    destructive: boolean;
    onConfirm: (() => void | Promise<void>) | null;
  };
}

// --- Initial State Factories ---

function initialAppState(): AppState {
  return {
    view: "home",
    health: null,
    providerBannerDismissed: false,
    sandboxes: [],
    sandboxesLoading: false,
    sandboxesError: null,
    profiles: [],
    repos: [],
    reposLoading: false,
    unslothModels: [],
    currentName: null,
    currentSandbox: null,
  };
}

function initialChatState(): ChatState {
  return {
    sessionId: null,
    sessions: [],
    liveMessages: [],
    earlierMessages: [],
    hasEarlier: false,
    beforeEntryId: null,
    loadingMessages: false,
    loadingEarlier: false,
    contextUsage: null,
    totalCostUsd: 0,
    contextExpanded: false,
    busy: false,
    queue: [],
    retry: null,
    compacting: false,
    compactions: [],
    compactionFailure: null,
    runFailure: null,
    canContinue: false,
    statusMessage: null,
    logs: [],
    scrollVersion: 0,
  };
}

function initialComposerState(): ComposerState {
  return {
    draftText: "",
    whenBusy: "followUp",
    pendingImages: [],
    pendingRequestId: null,
    submitting: false,
  };
}

function initialCreateState(): CreateState {
  return {
    profile: "coding",
    workspaceMode: "clone",
    repoPath: "",
    name: "",
    model: "",
    modelTouched: false,
    creating: false,
    creatingName: null,
    step: "Starting sandbox creation…",
    stepIndex: 0,
    totalSteps: 6,
    progressPct: 8,
    status: "idle",
    elapsedMs: 0,
    logs: [],
    error: null,
  };
}

function initialModalState(): ModalState {
  return {
    activeSheet: null,
    lightbox: {
      open: false,
      src: "",
      alt: "",
    },
    resetDialogOpen: false,
    confirmDialog: {
      open: false,
      title: "",
      description: "",
      confirmLabel: "Confirm",
      cancelLabel: "Cancel",
      destructive: false,
      onConfirm: null,
    },
  };
}

// --- Reactive Stores & Signals ---

const [appState, setAppState] = createStore<AppState>(initialAppState());
const [chatState, setChatState] = createStore<ChatState>(initialChatState());
const [composerState, setComposerState] = createStore<ComposerState>(initialComposerState());
const [createState, setCreateState] = createStore<CreateState>(initialCreateState());
const [modalState, setModalState] = createStore<ModalState>(initialModalState());
const [retryTick, setRetryTick] = createSignal(0);

export { appState, chatState, composerState, createState, modalState, retryTick };

// --- Derived Memos & Selectors ---

export const { allMessages, activeSession } = createRoot(() => {
  const allMessages = createMemo<ChatItem[]>(() => {
    if (!chatState.earlierMessages.length) {
      return chatState.liveMessages;
    }
    const liveIds = new Set(chatState.liveMessages.map((m) => m.id));
    const liveEntryIds = new Set(
      chatState.liveMessages
        .filter((m) => typeof m.entryId === "number")
        .map((m) => m.entryId as number)
    );
    const keptEarlier = chatState.earlierMessages.filter((m) => {
      if (liveIds.has(m.id)) return false;
      if (typeof m.entryId === "number" && liveEntryIds.has(m.entryId)) return false;
      return true;
    });
    return [...keptEarlier, ...chatState.liveMessages];
  });

  const activeSession = createMemo<SessionSummary | null>(
    () => chatState.sessions.find((s) => s.id === chatState.sessionId) ?? null
  );

  return { allMessages, activeSession };
});

export function getProfileById(id: string | null | undefined): SandboxProfile | null {
  if (!id) return null;
  return appState.profiles.find((p) => p.id === id) ?? null;
}

// --- Internal Timers & SSE Handle ---

let homeTimer: ReturnType<typeof setInterval> | null = null;
let retryTimer: ReturnType<typeof setInterval> | null = null;
let createElapsedTimer: ReturnType<typeof setInterval> | null = null;
let closeSSE: (() => void) | null = null;
let sseTargetKey: string | null = null;
let createLogSeq = 0;

function clearHomeTimer(): void {
  if (homeTimer != null) {
    clearInterval(homeTimer);
    homeTimer = null;
  }
}

function clearRetryTimer(): void {
  if (retryTimer != null) {
    clearInterval(retryTimer);
    retryTimer = null;
  }
}

function clearCreateElapsedTimer(): void {
  if (createElapsedTimer != null) {
    clearInterval(createElapsedTimer);
    createElapsedTimer = null;
  }
}

function disconnectSSE(): void {
  if (closeSSE) {
    closeSSE();
    closeSSE = null;
  }
  sseTargetKey = null;
}

function syncRetryTimer(): void {
  const hasRetryCountdown =
    appState.view === "chat" &&
    (Boolean(chatState.retry && typeof chatState.retry.at === "number") ||
      chatState.compactions.some((c) => Boolean(c.retry && typeof c.retry.at === "number")));

  if (hasRetryCountdown && retryTimer == null) {
    retryTimer = setInterval(() => {
      if (appState.view !== "chat") {
        clearRetryTimer();
        return;
      }
      setRetryTick((t) => t + 1);
    }, 1000);
  } else if (!hasRetryCountdown && retryTimer != null) {
    clearRetryTimer();
  }
}

function connectChatSSE(name: string, sessionId: number | null): void {
  disconnectSSE();
  if (appState.view !== "chat" || appState.currentName !== name) return;
  const key = `${name}:${sessionId ?? "default"}`;
  sseTargetKey = key;

  closeSSE = connectSandboxSSE(name, sessionId, {
    onSnapshot(snap) {
      if (appState.view !== "chat" || appState.currentName !== name || sseTargetKey !== key) {
        return;
      }
      applyViewSnapshot(snap, false);
    },
    onView(snap) {
      if (appState.view !== "chat" || appState.currentName !== name || sseTargetKey !== key) {
        return;
      }
      applyViewSnapshot(snap, false);
    },
    onStatus(data) {
      if (appState.view !== "chat" || appState.currentName !== name || sseTargetKey !== key) {
        return;
      }
      if (
        data.sessionId != null &&
        chatState.sessionId != null &&
        data.sessionId !== chatState.sessionId
      ) {
        return;
      }
      setChatState("statusMessage", data.statusMessage ?? data.message ?? null);
    },
    onSessions(data) {
      if (appState.view !== "chat" || appState.currentName !== name || sseTargetKey !== key) {
        return;
      }
      if (Array.isArray(data.sessions)) {
        setChatState(
          "sessions",
          reconcile(data.sessions, { key: "id", merge: true })
        );
      }
    },
    onLog(entry) {
      if (appState.view !== "chat" || appState.currentName !== name || sseTargetKey !== key) {
        return;
      }
      setChatState(
        "logs",
        produce((logs) => {
          logs.push(entry);
          if (logs.length > 500) {
            logs.splice(0, logs.length - 500);
          }
        })
      );
    },
  });
}

function resetChatAndComposerState(): void {
  clearRetryTimer();
  batch(() => {
    setChatState(reconcile(initialChatState()));
    setComposerState(reconcile(initialComposerState()));
  });
}

function safeReplaceUrl(path: string): void {
  if (typeof history === "undefined" || typeof history.replaceState !== "function") return;
  try {
    history.replaceState(null, "", path);
  } catch {
    // ignore in restricted environments
  }
}

function getErrorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

// --- Home & Global Data Loaders ---

export async function loadHealth(): Promise<void> {
  try {
    const data = await fetchHealth();
    setAppState("health", data);
  } catch {
    setAppState("health", null);
  }
}

export function dismissProviderBanner(): void {
  setAppState("providerBannerDismissed", true);
}

export async function loadSandboxes(): Promise<void> {
  setAppState("sandboxesLoading", true);
  try {
    const { sandboxes } = await fetchSandboxes();
    batch(() => {
      setAppState(
        "sandboxes",
        reconcile(Array.isArray(sandboxes) ? sandboxes : [], {
          key: "name",
          merge: true,
        })
      );
      setAppState("sandboxesError", null);
    });
  } catch (err) {
    setAppState("sandboxesError", getErrorMessage(err));
  } finally {
    setAppState("sandboxesLoading", false);
  }
}

export async function loadProfiles(): Promise<void> {
  try {
    const { profiles } = await fetchProfiles();
    const list = Array.isArray(profiles) ? profiles : [];
    setAppState("profiles", reconcile(list, { key: "id", merge: true }));
  } catch {
    setAppState("profiles", []);
  }
  if (
    appState.profiles.length &&
    !appState.profiles.some((p) => p.id === createState.profile)
  ) {
    setCreateState("profile", appState.profiles[0].id);
  }
}

export async function loadRepos(): Promise<void> {
  setAppState("reposLoading", true);
  try {
    const { repos } = await fetchRepos();
    setAppState("repos", Array.isArray(repos) ? repos : []);
  } catch {
    setAppState("repos", []);
  } finally {
    setAppState("reposLoading", false);
  }
}

export async function loadUnslothModels(): Promise<void> {
  try {
    const data = await fetchUnslothModels();
    setAppState(
      "unslothModels",
      data.available && Array.isArray(data.models) ? data.models : []
    );
  } catch {
    setAppState("unslothModels", []);
  }
}

// --- Navigation ---

export function showHome(): void {
  disconnectSSE();
  clearHomeTimer();
  batch(() => {
    setAppState({
      view: "home",
      currentName: null,
      currentSandbox: null,
    });
    resetChatAndComposerState();
  });
  if (typeof location !== "undefined" && location.hash) {
    safeReplaceUrl("/");
  }
  void loadHealth();
  void loadSandboxes();
  homeTimer = setInterval(() => {
    if (appState.view !== "home") {
      clearHomeTimer();
      return;
    }
    void loadSandboxes();
  }, 8000);
}

export async function openSandbox(
  name: string,
  sessionId: number | null = null
): Promise<void> {
  clearHomeTimer();
  disconnectSSE();
  batch(() => {
    setAppState({
      view: "chat",
      currentName: name,
      currentSandbox: null,
    });
    resetChatAndComposerState();
    setChatState({
      sessionId,
      loadingMessages: true,
    });
  });

  const targetHash = `#${encodeURIComponent(name)}`;
  if (typeof location !== "undefined" && location.hash !== targetHash) {
    safeReplaceUrl(targetHash);
  }

  await loadMessages(name, true, sessionId);
  if (appState.currentName === name && appState.view === "chat") {
    connectChatSSE(name, chatState.sessionId);
  }
}

// --- Create Sandbox Sheet & Stream ---

function resetCreateProgress(): void {
  batch(() => {
    setCreateState({
      step: "Starting sandbox creation…",
      stepIndex: 0,
      totalSteps: 6,
      progressPct: 8,
      status: "idle",
      elapsedMs: 0,
      logs: [],
      error: null,
    });
  });
}

export async function openNewSandboxSheet(): Promise<void> {
  setModalState("activeSheet", "new-sandbox");
  if (createState.creating) {
    return;
  }
  batch(() => {
    setCreateState({
      name: "",
      modelTouched: false,
      error: null,
    });
    resetCreateProgress();
  });

  void loadUnslothModels();
  if (!appState.profiles.length) {
    await loadProfiles();
  }
  await loadRepos();
  selectProfile(createState.profile || "coding", { resetRepo: true });
}

export function closeNewSandboxSheet(): void {
  if (modalState.activeSheet === "new-sandbox") {
    setModalState("activeSheet", null);
  }
  if (createState.creating && appState.view === "home") {
    void loadSandboxes();
  }
}

export function setWorkspaceMode(mode: CreateWorkspaceMode): void {
  setCreateState("workspaceMode", mode);
}

export function setNewName(name: string): void {
  setCreateState("name", name);
}

export function setNewRepoPath(repoPath: string): void {
  setCreateState("repoPath", repoPath);
}

export function setNewModel(model: string, opts?: { touched?: boolean }): void {
  batch(() => {
    setCreateState("model", model);
    setCreateState("modelTouched", opts?.touched ?? true);
  });
}

export function selectProfile(
  profileId: string,
  opts?: { resetRepo?: boolean }
): void {
  const profile = getProfileById(profileId);
  const hideRepo = profile?.workspaceMode === "none";

  batch(() => {
    setCreateState("profile", profileId);

    if (!createState.modelTouched) {
      setCreateState("model", profile?.defaultModel || "");
    }

    if (hideRepo) {
      setCreateState("repoPath", "");
    } else if (opts?.resetRepo && profile?.defaultWorkspace === "empty") {
      setCreateState("repoPath", "");
    }

    if (profile?.workspaceMode === "readonly") {
      setCreateState("workspaceMode", "readonly");
    } else if (profile?.workspaceMode === "mount") {
      setCreateState("workspaceMode", "mount");
    } else {
      setCreateState("workspaceMode", "clone");
    }
  });
}

export async function submitNewSandbox(): Promise<boolean> {
  if (createState.creating) return false;

  clearCreateElapsedTimer();
  batch(() => {
    resetCreateProgress();
    setCreateState({
      creating: true,
      creatingName: createState.name.trim() || null,
      status: "running",
      error: null,
    });
  });

  const startedAt = Date.now();
  createElapsedTimer = setInterval(() => {
    setCreateState("elapsedMs", Date.now() - startedAt);
  }, 1000);

  try {
    const profile = getProfileById(createState.profile);
    const hideRepo = profile?.workspaceMode === "none";
    const repoPath = hideRepo ? null : createState.repoPath || null;

    const payload: CreateSandboxPayload = {
      name: createState.name.trim() || undefined,
      profile: createState.profile || undefined,
      repoPath,
      workspaceMode: repoPath ? createState.workspaceMode : undefined,
      cloneMode: repoPath ? createState.workspaceMode === "clone" : false,
      readOnly: repoPath ? createState.workspaceMode === "readonly" : false,
      model: createState.model.trim() || undefined,
    };

    const createdSandbox = await createSandboxStream(payload, (evt) => {
      if (evt.type === "started") {
        batch(() => {
          if (evt.name) setCreateState("creatingName", evt.name);
          if (evt.step) setCreateState("step", evt.step);
          if (typeof evt.stepIndex === "number") setCreateState("stepIndex", evt.stepIndex);
          if (typeof evt.totalSteps === "number") setCreateState("totalSteps", evt.totalSteps);
        });
      } else if (evt.type === "progress") {
        batch(() => {
          if (
            typeof evt.stepIndex === "number" &&
            evt.stepIndex > 0 &&
            typeof evt.totalSteps === "number" &&
            evt.totalSteps > 0
          ) {
            setCreateState("stepIndex", evt.stepIndex);
            setCreateState("totalSteps", evt.totalSteps);
            setCreateState(
              "step",
              `[${evt.stepIndex}/${evt.totalSteps}] ${evt.step || ""}`.trim()
            );
            const pct = Math.max(
              10,
              Math.min(95, Math.round((evt.stepIndex / evt.totalSteps) * 95))
            );
            setCreateState("progressPct", pct);
          } else if (evt.step) {
            setCreateState("step", evt.step);
          }

          if (evt.line) {
            const stream =
              evt.stream === "stderr"
                ? "stderr"
                : evt.stream === "system"
                  ? "system"
                  : "stdout";
            const line = evt.line;
            setCreateState(
              "logs",
              produce((logs) => {
                logs.push({ id: ++createLogSeq, stream, line });
                if (logs.length > 160) {
                  logs.splice(0, logs.length - 160);
                }
              })
            );
          }
        });
      } else if (evt.type === "done") {
        batch(() => {
          setCreateState({
            status: "done",
            progressPct: 100,
            step: "Sandbox ready!",
          });
        });
      }
    });

    closeNewSandboxSheet();
    resetCreateProgress();
    showToast(`Created ${createdSandbox.name}`);
    await openSandbox(createdSandbox.name);
    return true;
  } catch (err) {
    const msg = getErrorMessage(err);
    batch(() => {
      setCreateState({
        status: "error",
        step: "Creation failed",
        error: msg,
      });
    });
    return false;
  } finally {
    clearCreateElapsedTimer();
    batch(() => {
      setCreateState("creating", false);
      setCreateState("creatingName", null);
    });
    if (appState.view === "home") {
      void loadSandboxes();
    }
  }
}

// --- Chat & Sessions ---

export function applyViewSnapshot(
  snap: Partial<DurableViewSnapshot> | null | undefined,
  forceScroll = false
): void {
  if (!snap || typeof snap !== "object") return;
  if (typeof snap.sessionId === "number") {
    if (chatState.sessionId !== null && chatState.sessionId !== snap.sessionId) {
      return;
    }
  }

  batch(() => {
    if (typeof snap.sessionId === "number") {
      setChatState("sessionId", snap.sessionId);
    }

    const nextMessages = Array.isArray(snap.messages) ? snap.messages : [];
    setChatState("liveMessages", reconcile(nextMessages, { key: "id", merge: true }));

    // Preserve pagination state if user already loaded earlier pages; otherwise take snapshot's window
    if (!chatState.earlierMessages.length) {
      setChatState("hasEarlier", Boolean(snap.hasEarlier));
      setChatState(
        "beforeEntryId",
        typeof snap.beforeEntryId === "number" ? snap.beforeEntryId : null
      );
    }

    setChatState("contextUsage", snap.contextUsage ?? null);
    setChatState(
      "totalCostUsd",
      Number(snap.totalCostUsd ?? snap.contextUsage?.totalCostUsd ?? 0) || 0
    );
    setChatState("busy", Boolean(snap.busy));
    setChatState(
      "queue",
      reconcile(Array.isArray(snap.queue) ? snap.queue : [], {
        key: "id",
        merge: true,
      })
    );
    setChatState("retry", snap.retry ?? null);
    setChatState("compacting", Boolean(snap.compacting));
    setChatState(
      "compactions",
      Array.isArray(snap.compactions) ? snap.compactions : []
    );
    setChatState("compactionFailure", snap.compactionFailure ?? null);
    setChatState("runFailure", snap.runFailure ?? null);
    setChatState("canContinue", Boolean(snap.canContinue));
    setChatState("statusMessage", snap.statusMessage ?? null);
    setChatState("loadingMessages", false);

    // Keep active session summary synchronized in the tab strip
    const sid = chatState.sessionId;
    if (sid != null && chatState.sessions.length) {
      const idx = chatState.sessions.findIndex((s) => s.id === sid);
      if (idx !== -1) {
        setChatState(
          "sessions",
          idx,
          produce((active) => {
            active.busy = Boolean(snap.busy);
            if (snap.model) active.model = snap.model;
            if (snap.thinkingLevel !== undefined) {
              active.thinkingLevel = snap.thinkingLevel;
            }
          })
        );
      }
    }

    if (forceScroll) {
      setChatState("scrollVersion", (v) => v + 1);
    }
  });

  syncRetryTimer();
}

export async function loadMessages(
  name: string,
  scrollBottom = false,
  requestedSessionId: number | null = chatState.sessionId
): Promise<void> {
  try {
    const data = await fetchMessages(name, { sessionId: requestedSessionId });
    if (appState.currentName !== name) return;

    batch(() => {
      if (data.sandbox) {
        setAppState("currentSandbox", data.sandbox);
      }
      if (Array.isArray(data.sessions)) {
        setChatState(
          "sessions",
          reconcile(data.sessions, { key: "id", merge: true })
        );
      }
      if (typeof data.sessionId === "number") {
        if (chatState.sessionId !== data.sessionId) {
          setChatState("earlierMessages", []);
        }
        setChatState("sessionId", data.sessionId);
      }
    });

    applyViewSnapshot(data, scrollBottom);
  } catch (err) {
    setChatState("loadingMessages", false);
    showToast(getErrorMessage(err));
  }
}

export async function loadEarlierMessages(): Promise<number> {
  const name = appState.currentName;
  if (
    !name ||
    chatState.loadingEarlier ||
    !chatState.hasEarlier ||
    chatState.beforeEntryId == null
  ) {
    return 0;
  }

  const targetSessionId = chatState.sessionId;
  setChatState("loadingEarlier", true);
  let addedCount = 0;

  try {
    const data = await fetchMessages(name, {
      sessionId: targetSessionId,
      before: chatState.beforeEntryId,
      limit: 60,
    });
    if (appState.currentName !== name || chatState.sessionId !== targetSessionId) {
      return 0;
    }

    const pageMsgs = Array.isArray(data.messages) ? data.messages : [];
    batch(() => {
      if (pageMsgs.length) {
        const existingIds = new Set(chatState.earlierMessages.map((m) => m.id));
        const fresh = pageMsgs.filter((m) => !existingIds.has(m.id));
        addedCount = fresh.length;
        if (fresh.length) {
          setChatState("earlierMessages", [...fresh, ...chatState.earlierMessages]);
        }
      }
      setChatState("hasEarlier", Boolean(data.hasEarlier));
      setChatState(
        "beforeEntryId",
        typeof data.beforeEntryId === "number" ? data.beforeEntryId : null
      );
    });
  } catch (err) {
    showToast(getErrorMessage(err));
  } finally {
    setChatState("loadingEarlier", false);
  }
  return addedCount;
}

export async function switchSession(sessionId: number): Promise<void> {
  const name = appState.currentName;
  if (!name) return;

  disconnectSSE();
  batch(() => {
    setChatState({
      sessionId,
      earlierMessages: [],
      hasEarlier: false,
      beforeEntryId: null,
      loadingMessages: true,
    });
    setComposerState("pendingRequestId", null);
  });

  try {
    const res = await patchSession(name, sessionId, { active: true });
    if (appState.currentName !== name) return;
    if (Array.isArray(res.sessions)) {
      setChatState(
        "sessions",
        reconcile(res.sessions, { key: "id", merge: true })
      );
    }
  } catch (err) {
    showToast(getErrorMessage(err));
  }

  await loadMessages(name, true, sessionId);
  if (appState.currentName === name && appState.view === "chat") {
    connectChatSSE(name, chatState.sessionId);
  }
}

export async function createNewSession(): Promise<SessionSummary | null> {
  const name = appState.currentName;
  if (!name) return null;

  try {
    const res = await postSession(name, {});
    if (appState.currentName !== name) return null;

    const newId = res.session?.id ?? res.activeSessionId;
    disconnectSSE();
    batch(() => {
      if (Array.isArray(res.sessions)) {
        setChatState(
          "sessions",
          reconcile(res.sessions, { key: "id", merge: true })
        );
      }
      setChatState({
        sessionId: newId,
        earlierMessages: [],
        hasEarlier: false,
        beforeEntryId: null,
        loadingMessages: true,
      });
      setComposerState("pendingRequestId", null);
    });

    await loadMessages(name, true, newId);
    if (appState.currentName === name && appState.view === "chat") {
      connectChatSSE(name, chatState.sessionId);
    }
    showToast(`Started ${res.session?.title || "new thread"}`);
    return res.session ?? null;
  } catch (err) {
    showToast(getErrorMessage(err));
    return null;
  }
}

export async function renameCurrentSession(rawTitle: string): Promise<boolean> {
  const name = appState.currentName;
  const sessionId = chatState.sessionId;
  if (!name || sessionId == null) return false;

  const title = rawTitle.trim();
  if (!title) {
    showToast("Title cannot be empty");
    return false;
  }

  try {
    const res = await patchSession(name, sessionId, { title });
    if (appState.currentName !== name) return false;
    if (Array.isArray(res.sessions)) {
      setChatState(
        "sessions",
        reconcile(res.sessions, { key: "id", merge: true })
      );
    }
    if (modalState.activeSheet === "session") {
      setModalState("activeSheet", null);
    }
    showToast("Thread renamed");
    return true;
  } catch (err) {
    showToast(getErrorMessage(err));
    return false;
  }
}

export async function archiveCurrentSession(): Promise<boolean> {
  const name = appState.currentName;
  const sessionId = chatState.sessionId;
  if (!name || sessionId == null) return false;

  try {
    const res = await deleteSession(name, sessionId);
    if (appState.currentName !== name) return false;

    if (modalState.activeSheet === "session") {
      setModalState("activeSheet", null);
    }
    disconnectSSE();
    const nextId = typeof res.activeSessionId === "number" ? res.activeSessionId : null;
    batch(() => {
      setChatState({
        earlierMessages: [],
        hasEarlier: false,
        beforeEntryId: null,
        sessionId: nextId,
        sessions: Array.isArray(res.sessions) ? res.sessions : [],
        loadingMessages: true,
      });
      setComposerState("pendingRequestId", null);
    });

    await loadMessages(name, true, nextId);
    if (appState.currentName === name && appState.view === "chat") {
      connectChatSSE(name, chatState.sessionId);
    }
    showToast("Thread archived");
    return true;
  } catch (err) {
    showToast(getErrorMessage(err));
    return false;
  }
}

export function toggleContextDetails(): void {
  setChatState("contextExpanded", (expanded) => !expanded);
}

export async function loadSandboxLogs(limit = 300): Promise<void> {
  const name = appState.currentName;
  if (!name) return;
  const { logs } = await fetchLogs(name, limit);
  if (appState.currentName !== name) return;
  setChatState("logs", Array.isArray(logs) ? logs : []);
}

// --- Messaging & Durable Actions ---

export function setDraftText(text: string): void {
  batch(() => {
    setComposerState("draftText", text);
    setComposerState("pendingRequestId", null);
  });
}

export function setWhenBusy(mode: WhenBusyMode): void {
  setComposerState("whenBusy", mode);
}

function readFileAsDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result || ""));
    reader.onerror = () => reject(new Error(`Failed to read ${file.name || "image"}`));
    reader.readAsDataURL(file);
  });
}

export async function addPendingImageFiles(
  files: FileList | readonly File[] | null | undefined
): Promise<void> {
  const list = Array.from(files || []).filter(
    (f) => f && f.type && f.type.startsWith("image/")
  );
  if (!list.length) return;

  const maxTotal = 6;
  const maxBytes = 15 * 1024 * 1024;

  for (const file of list) {
    if (composerState.pendingImages.length >= maxTotal) {
      showToast(`Up to ${maxTotal} images per message`);
      break;
    }
    if (file.size > maxBytes) {
      showToast(`${file.name || "Image"} exceeds 15MB limit`);
      continue;
    }
    try {
      const dataUrl = await readFileAsDataUrl(file);
      const nextImg: PendingImage = {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        name: file.name || `image-${composerState.pendingImages.length + 1}.png`,
        mimeType: file.type || "image/png",
        dataUrl,
      };
      batch(() => {
        setComposerState(
          "pendingImages",
          produce((imgs) => {
            imgs.push(nextImg);
          })
        );
        setComposerState("pendingRequestId", null);
      });
    } catch (err) {
      showToast(getErrorMessage(err));
    }
  }
}

export function removePendingImage(id: string): void {
  batch(() => {
    setComposerState(
      "pendingImages",
      composerState.pendingImages.filter((img) => img.id !== id)
    );
    setComposerState("pendingRequestId", null);
  });
}

export async function sendPrompt(): Promise<boolean> {
  const name = appState.currentName;
  if (composerState.submitting || !name) return false;

  const prompt = composerState.draftText.trim();
  const attachments = [...composerState.pendingImages];
  if (!prompt && !attachments.length) return false;

  const requestId = composerState.pendingRequestId || generateRequestId();
  batch(() => {
    setComposerState("pendingRequestId", requestId);
    setComposerState("submitting", true);
  });

  const whenBusy: WhenBusyMode = chatState.busy ? composerState.whenBusy : "followUp";
  const currentSessionId = chatState.sessionId;

  try {
    const payload: SendMessagePayload = {
      prompt,
      whenBusy,
      requestId,
      ...(currentSessionId != null ? { sessionId: currentSessionId } : {}),
    };
    if (attachments.length) {
      payload.images = attachments.map((img) => ({
        name: img.name,
        mimeType: img.mimeType,
        data: img.dataUrl,
      }));
    }

    const data = await postMessage(name, payload, currentSessionId);

    // Clear composer only after server accepts the submission (preserves pendingRequestId on retry!)
    batch(() => {
      setComposerState({
        draftText: "",
        pendingImages: [],
        pendingRequestId: null,
      });
      if (typeof data.sessionId === "number" && chatState.sessionId == null) {
        setChatState("sessionId", data.sessionId);
      }
      setChatState("scrollVersion", (v) => v + 1);
    });

    if (data.queued) {
      showToast(whenBusy === "steer" ? "Steer queued" : "Follow-up queued");
    }
    return true;
  } catch (err) {
    showToast(getErrorMessage(err));
    return false;
  } finally {
    setComposerState("submitting", false);
  }
}

export async function withdrawQueuedMessage(submissionId: number): Promise<void> {
  const name = appState.currentName;
  if (!name) return;

  try {
    const res = await deleteQueuedMessage(name, submissionId, chatState.sessionId);
    if (res.ok) {
      setChatState(
        "queue",
        chatState.queue.filter((q) => q.id !== submissionId)
      );
      showToast("Removed from queue");
    } else {
      showToast(
        res.status === "already_placed"
          ? "Message already started"
          : `Unable to withdraw (${res.status})`
      );
    }
  } catch (err) {
    showToast(getErrorMessage(err));
  }
}

export async function cancelActiveTurn(): Promise<void> {
  const name = appState.currentName;
  if (!name) return;
  try {
    await postCancel(name, chatState.sessionId);
    showToast("Stopping turn…");
  } catch (err) {
    showToast(getErrorMessage(err));
  }
}

export async function continueActiveSession(): Promise<void> {
  const name = appState.currentName;
  if (!name) return;
  try {
    await postContinue(name, chatState.sessionId);
    showToast("Continuing turn…");
  } catch (err) {
    showToast(getErrorMessage(err));
  }
}

export async function triggerCompactSession(): Promise<boolean> {
  const name = appState.currentName;
  if (!name || chatState.compacting) return false;
  try {
    await postCompact(name, chatState.sessionId);
    if (modalState.activeSheet === "menu") {
      setModalState("activeSheet", null);
    }
    showToast("Compacting context…");
    return true;
  } catch (err) {
    showToast(getErrorMessage(err));
    return false;
  }
}

export async function triggerResetSession(handoff?: string): Promise<boolean> {
  const name = appState.currentName;
  if (!name) return false;

  const trimmed = typeof handoff === "string" ? handoff.trim() : "";
  try {
    await postReset(
      name,
      {
        ...(trimmed ? { handoff: trimmed } : {}),
        ...(chatState.sessionId != null ? { sessionId: chatState.sessionId } : {}),
      },
      chatState.sessionId
    );
    batch(() => {
      setModalState("resetDialogOpen", false);
      if (modalState.activeSheet === "menu") {
        setModalState("activeSheet", null);
      }
    });
    showToast("Context reset");
    await loadMessages(name, true, chatState.sessionId);
    return true;
  } catch (err) {
    showToast(getErrorMessage(err));
    return false;
  }
}

// --- Settings ---

export async function saveSandboxModel(rawModel: string | null): Promise<boolean> {
  const name = appState.currentName;
  if (!name) return false;

  const modelVal = rawModel && rawModel.trim() ? rawModel.trim() : null;
  try {
    const { sandbox, contextUsage, totalCostUsd } = await patchSandbox(name, {
      model: modelVal,
      ...(chatState.sessionId != null ? { sessionId: chatState.sessionId } : {}),
    });

    if (appState.currentName !== name) return false;

    batch(() => {
      setAppState("currentSandbox", sandbox);
      const sid = chatState.sessionId;
      if (sid != null) {
        const idx = chatState.sessions.findIndex((s) => s.id === sid);
        if (idx !== -1) {
          setChatState("sessions", idx, "model", sandbox.model);
        }
      }
      if (contextUsage !== undefined) {
        setChatState("contextUsage", contextUsage);
      }
      if (typeof totalCostUsd === "number") {
        setChatState("totalCostUsd", totalCostUsd);
      }
      if (modalState.activeSheet === "menu") {
        setModalState("activeSheet", null);
      }
    });

    showToast(
      sandbox.model ? `Model set to ${sandbox.model}` : "Reset to default model"
    );
    return true;
  } catch (err) {
    showToast(getErrorMessage(err));
    return false;
  }
}

export async function deleteCurrentSandbox(): Promise<boolean> {
  const name = appState.currentName;
  if (!name) return false;

  try {
    await deleteSandbox(name);
    setModalState("activeSheet", null);
    showToast(`Deleted ${name}`);
    showHome();
    return true;
  } catch (err) {
    showToast(getErrorMessage(err), 3800);
    return false;
  }
}

// --- Modals, Sheets, Lightbox & Dialogs ---

export function openSheet(sheet: Exclude<ActiveSheet, null>): void {
  if (sheet === "new-sandbox") {
    void openNewSandboxSheet();
    return;
  }
  setModalState("activeSheet", sheet);
  if (sheet === "menu") {
    void loadUnslothModels();
  }
}

export function closeSheet(): void {
  const wasNewSandbox = modalState.activeSheet === "new-sandbox";
  setModalState("activeSheet", null);
  if (wasNewSandbox && createState.creating && appState.view === "home") {
    void loadSandboxes();
  }
}

export function openLightbox(src: string, alt = ""): void {
  setModalState("lightbox", { open: true, src, alt });
}

export function closeLightbox(): void {
  setModalState("lightbox", "open", false);
}

export function openResetDialog(): void {
  setModalState("resetDialogOpen", true);
}

export function closeResetDialog(): void {
  setModalState("resetDialogOpen", false);
}

export function openConfirmDialog(opts: ConfirmDialogOptions): void {
  setModalState("confirmDialog", {
    open: true,
    title: opts.title,
    description: opts.description ?? "",
    confirmLabel: opts.confirmLabel ?? "Confirm",
    cancelLabel: opts.cancelLabel ?? "Cancel",
    destructive: Boolean(opts.destructive),
    onConfirm: opts.onConfirm,
  });
}

export function closeConfirmDialog(): void {
  setModalState("confirmDialog", {
    open: false,
    onConfirm: null,
  });
}

// --- Lifecycle & Test Reset ---

export function initAppLifecycle(): () => void {
  let swReg: ServiceWorkerRegistration | null = null;

  const onVisibilityChange = () => {
    if (typeof document !== "undefined" && document.visibilityState === "visible") {
      swReg?.update().catch(() => {});
      if (appState.view === "chat" && appState.currentName) {
        void loadMessages(appState.currentName, false, chatState.sessionId);
        connectChatSSE(appState.currentName, chatState.sessionId);
      } else if (appState.view === "home") {
        void loadHealth();
        void loadSandboxes();
      }
    }
  };

  if (typeof document !== "undefined") {
    document.addEventListener("visibilitychange", onVisibilityChange);
  }

  let onControllerChange: (() => void) | null = null;
  if (typeof navigator !== "undefined" && "serviceWorker" in navigator) {
    const hadController = Boolean(navigator.serviceWorker.controller);
    let reloadingForSw = false;
    onControllerChange = () => {
      if (hadController && !reloadingForSw) {
        reloadingForSw = true;
        location.reload();
      }
    };
    navigator.serviceWorker.addEventListener("controllerchange", onControllerChange);
    navigator.serviceWorker
      .register("/sw.js")
      .then((reg) => {
        swReg = reg;
        reg.update().catch(() => {});
      })
      .catch(() => {});
  }

  void loadProfiles();

  const rawHash =
    typeof location !== "undefined" ? location.hash.replace(/^#/, "") : "";
  let initialHash = "";
  try {
    initialHash = decodeURIComponent(rawHash).trim();
  } catch {
    initialHash = rawHash.trim();
  }

  if (initialHash) {
    void openSandbox(initialHash);
  } else {
    showHome();
  }

  return () => {
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", onVisibilityChange);
    }
    if (
      onControllerChange &&
      typeof navigator !== "undefined" &&
      "serviceWorker" in navigator
    ) {
      navigator.serviceWorker.removeEventListener(
        "controllerchange",
        onControllerChange
      );
    }
    clearHomeTimer();
    clearRetryTimer();
    clearCreateElapsedTimer();
    disconnectSSE();
  };
}

export function resetAllStateForTests(): void {
  disconnectSSE();
  clearHomeTimer();
  clearRetryTimer();
  clearCreateElapsedTimer();
  createLogSeq = 0;
  batch(() => {
    setAppState(reconcile(initialAppState()));
    setChatState(reconcile(initialChatState()));
    setComposerState(reconcile(initialComposerState()));
    setCreateState(reconcile(initialCreateState()));
    setModalState(reconcile(initialModalState()));
    setRetryTick(0);
  });
}
