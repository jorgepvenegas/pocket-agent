import type {
  AgentType,
  ContextUsage,
  DurableViewSnapshot,
  LogEntry,
  ProvidersStatus,
  PublishedPortInfo,
  RepoInfo,
  SandboxPortsOverview,
  SandboxProfile,
  SandboxRecord,
  SandboxSummary,
  SessionSummary,
} from "@shared/types.ts";

export interface HealthResponse {
  ok: boolean;
  time: number;
  runtime: string;
  providers: ProvidersStatus;
}

export interface UnslothModelInfo {
  id: string;
  spec: string;
  displayName: string;
  loaded: boolean;
  status: string;
  vision: boolean;
  reasoning: boolean;
  contextWindow: number;
}

export interface UnslothModelsResponse {
  available: boolean;
  models: UnslothModelInfo[];
  error?: string;
}

export interface MessagesResponse extends DurableViewSnapshot {
  sandbox?: SandboxRecord;
  sessions?: SessionSummary[];
}

export interface PendingImage {
  id: string;
  name: string;
  mimeType: string;
  dataUrl: string;
}

export interface SendMessagePayload {
  prompt: string;
  whenBusy?: "steer" | "followUp";
  requestId?: string;
  sessionId?: number;
  model?: string | null;
  thinkingLevel?: string | null;
  images?: Array<{
    name?: string;
    mimeType?: string;
    data: string;
  }>;
}

export interface SendMessageResponse {
  sessionId: number;
  submissionId: number;
  queued: boolean;
}

export interface WithdrawQueueResponse {
  ok: boolean;
  status: "aborted" | "already_placed" | "settled" | "not_found";
  sessionId: number;
  submissionId: number;
}

export interface SessionMutationResponse {
  ok?: boolean;
  session?: SessionSummary;
  activeSessionId: number | null;
  sessions: SessionSummary[];
}

export interface UpdateSandboxResponse {
  sandbox: SandboxRecord;
  sessionId: number;
  contextUsage: ContextUsage;
  totalCostUsd: number;
}

export interface DiffCommitInfo {
  hash: string;
  subject: string;
  relativeDate: string;
  author: string;
}

export interface DiffResponse {
  isGitRepo: boolean;
  workingDir: string;
  branch: string | null;
  statusShort: string;
  commitsAheadOnly: boolean;
  commits: DiffCommitInfo[];
  diff: string;
  truncated: boolean;
  error?: string;
  canFetch: boolean;
  repoPath: string | null;
  remoteName: string;
}

export interface FetchDiffResponse {
  ok: true;
  remote: string;
  repoPath: string;
  output: string;
}

export interface ExecResponse {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export interface CreateSandboxPayload {
  name?: string;
  profile?: string;
  repoPath?: string | null;
  workspaceMode?: "clone" | "mount" | "readonly";
  cloneMode?: boolean;
  readOnly?: boolean;
  agent?: AgentType;
  model?: string;
}

export type CreateSandboxEvent =
  | {
      type: "started";
      name?: string;
      step?: string;
      stepIndex?: number;
      totalSteps?: number;
    }
  | {
      type: "progress";
      name?: string;
      step?: string;
      stepIndex?: number;
      totalSteps?: number;
      line?: string;
      stream?: "stdout" | "stderr" | "system";
    }
  | {
      type: "done";
      sandbox: SandboxRecord | SandboxSummary | { name: string } | null;
    }
  | {
      type: "error";
      error: string;
    };

function sessionQuery(sessionId?: number | null): string {
  return sessionId != null ? `?session=${encodeURIComponent(String(sessionId))}` : "";
}

function sandboxBase(name: string): string {
  return `/api/sandboxes/${encodeURIComponent(name)}`;
}

export async function api<T = unknown>(path: string, opts: RequestInit = {}): Promise<T> {
  const headers = new Headers(opts.headers);
  if (!headers.has("Content-Type")) {
    headers.set("Content-Type", "application/json");
  }
  const res = await fetch(path, {
    ...opts,
    headers,
  });
  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const msg =
      typeof data.error === "string" && data.error
        ? data.error
        : `Request failed (${res.status})`;
    throw new Error(msg);
  }
  return data as T;
}

export function fetchHealth(): Promise<HealthResponse> {
  return api<HealthResponse>("/api/health");
}

export function fetchProfiles(): Promise<{ profiles: SandboxProfile[] }> {
  return api<{ profiles: SandboxProfile[] }>("/api/profiles");
}

export function fetchRepos(): Promise<{ repos: RepoInfo[] }> {
  return api<{ repos: RepoInfo[] }>("/api/repos");
}

export function fetchUnslothModels(): Promise<UnslothModelsResponse> {
  return api<UnslothModelsResponse>("/api/unsloth/models");
}

export function fetchSandboxes(): Promise<{ sandboxes: SandboxSummary[] }> {
  return api<{ sandboxes: SandboxSummary[] }>("/api/sandboxes");
}

export async function createSandboxStream(
  payload: CreateSandboxPayload,
  onEvent?: (event: CreateSandboxEvent) => void,
  signal?: AbortSignal
): Promise<SandboxSummary | SandboxRecord | { name: string }> {
  const res = await fetch("/api/sandboxes?stream=1", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "text/event-stream",
    },
    body: JSON.stringify(payload),
    signal,
  });

  if (!res.ok) {
    const errData = (await res.json().catch(() => ({}))) as Record<string, unknown>;
    const msg =
      typeof errData.error === "string" && errData.error
        ? errData.error
        : `Request failed (${res.status})`;
    throw new Error(msg);
  }

  const contentType = res.headers.get("content-type") || "";
  let createdSandbox: SandboxSummary | SandboxRecord | { name: string } | null = null;

  if (contentType.includes("text/event-stream") && res.body) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let streamError: string | null = null;

    const handleBlock = (rawBlock: string) => {
      const lines = rawBlock.split(/\r?\n/);
      let eventName = "message";
      const dataParts: string[] = [];
      for (const line of lines) {
        if (!line || line.startsWith(":")) continue;
        if (line.startsWith("event:")) {
          eventName = line.slice(6).trim();
        } else if (line.startsWith("data:")) {
          dataParts.push(line.slice(5).trimStart());
        }
      }
      if (!dataParts.length) return;
      let data: Record<string, unknown>;
      try {
        const parsed = JSON.parse(dataParts.join("\n"));
        if (!parsed || typeof parsed !== "object") return;
        data = parsed as Record<string, unknown>;
      } catch {
        return;
      }

      if (eventName === "started") {
        onEvent?.({
          type: "started",
          name: typeof data.name === "string" ? data.name : undefined,
          step: typeof data.step === "string" ? data.step : undefined,
          stepIndex: typeof data.stepIndex === "number" ? data.stepIndex : undefined,
          totalSteps: typeof data.totalSteps === "number" ? data.totalSteps : undefined,
        });
      } else if (eventName === "progress") {
        const stream =
          data.stream === "stderr" || data.stream === "system" || data.stream === "stdout"
            ? data.stream
            : undefined;
        onEvent?.({
          type: "progress",
          name: typeof data.name === "string" ? data.name : undefined,
          step: typeof data.step === "string" ? data.step : undefined,
          stepIndex: typeof data.stepIndex === "number" ? data.stepIndex : undefined,
          totalSteps: typeof data.totalSteps === "number" ? data.totalSteps : undefined,
          line: typeof data.line === "string" ? data.line : undefined,
          stream,
        });
      } else if (eventName === "done") {
        const sbx =
          data.sandbox && typeof data.sandbox === "object"
            ? (data.sandbox as SandboxSummary | SandboxRecord | { name: string })
            : null;
        createdSandbox = sbx;
        onEvent?.({ type: "done", sandbox: sbx });
      } else if (eventName === "error") {
        const errMsg =
          typeof data.error === "string" && data.error
            ? data.error
            : "Failed to create sandbox";
        streamError = errMsg;
        onEvent?.({ type: "error", error: errMsg });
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
    return createdSandbox;
  }

  const data = (await res.json()) as {
    sandbox?: SandboxSummary | SandboxRecord | { name: string };
  };
  if (!data.sandbox) {
    throw new Error("Server returned an empty sandbox response");
  }
  onEvent?.({ type: "done", sandbox: data.sandbox });
  return data.sandbox;
}

export function patchSandbox(
  name: string,
  body: {
    agent?: AgentType;
    model?: string | null;
    thinkingLevel?: string | null;
    sessionId?: number;
  }
): Promise<UpdateSandboxResponse> {
  return api<UpdateSandboxResponse>(sandboxBase(name), {
    method: "PATCH",
    body: JSON.stringify(body),
  });
}

export function deleteSandbox(name: string): Promise<{ ok: true; name: string }> {
  return api<{ ok: true; name: string }>(sandboxBase(name), {
    method: "DELETE",
  });
}

export function fetchMessages(
  name: string,
  opts?: { sessionId?: number | null; before?: number; limit?: number }
): Promise<MessagesResponse> {
  const qs = new URLSearchParams();
  if (opts?.sessionId != null) qs.set("session", String(opts.sessionId));
  if (opts?.before != null) qs.set("before", String(opts.before));
  if (opts?.limit != null) qs.set("limit", String(opts.limit));
  const query = qs.toString();
  return api<MessagesResponse>(`${sandboxBase(name)}/messages${query ? `?${query}` : ""}`);
}

export function postMessage(
  name: string,
  payload: SendMessagePayload,
  sessionId?: number | null
): Promise<SendMessageResponse> {
  const sid = sessionId !== undefined ? sessionId : payload.sessionId ?? null;
  return api<SendMessageResponse>(`${sandboxBase(name)}/messages${sessionQuery(sid)}`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function deleteQueuedMessage(
  name: string,
  submissionId: number,
  sessionId?: number | null
): Promise<WithdrawQueueResponse> {
  return api<WithdrawQueueResponse>(
    `${sandboxBase(name)}/queue/${encodeURIComponent(String(submissionId))}${sessionQuery(sessionId)}`,
    { method: "DELETE" }
  );
}

export function postCancel(
  name: string,
  sessionId?: number | null,
  opts?: { includeBackground?: boolean }
): Promise<{ ok: true; cancelled: boolean; withdrawn: number; sessionId: number }> {
  return api(`${sandboxBase(name)}/cancel${sessionQuery(sessionId)}`, {
    method: "POST",
    ...(opts ? { body: JSON.stringify(opts) } : {}),
  });
}

export function postContinue(
  name: string,
  sessionId?: number | null
): Promise<{ ok: true; sessionId: number; submissionId: number }> {
  return api(`${sandboxBase(name)}/continue${sessionQuery(sessionId)}`, {
    method: "POST",
  });
}

export function postCompact(
  name: string,
  sessionId?: number | null,
  body?: { instructions?: string }
): Promise<{ ok: true; sessionId: number; taskId: number }> {
  const payload = {
    ...(body ?? {}),
    ...(sessionId != null ? { sessionId } : {}),
  };
  return api(`${sandboxBase(name)}/compact${sessionQuery(sessionId)}`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function postReset(
  name: string,
  body: { handoff?: string; sessionId?: number } = {},
  sessionId?: number | null
): Promise<{ ok: true; sessionId: number }> {
  const sid = sessionId !== undefined ? sessionId : body.sessionId ?? null;
  const payload = {
    ...body,
    ...(sid != null ? { sessionId: sid } : {}),
  };
  return api(`${sandboxBase(name)}/reset${sessionQuery(sid)}`, {
    method: "POST",
    body: JSON.stringify(payload),
  });
}

export function postSession(
  name: string,
  body: {
    title?: string;
    model?: string;
    thinkingLevel?: string;
    forkFromSessionId?: number;
    forkFromEntryId?: number;
  } = {}
): Promise<SessionMutationResponse> {
  return api<SessionMutationResponse>(`${sandboxBase(name)}/sessions`, {
    method: "POST",
    body: JSON.stringify(body),
  });
}

export function patchSession(
  name: string,
  sessionId: number,
  body: {
    title?: string;
    model?: string | null;
    thinkingLevel?: string | null;
    maxTurns?: number | null;
    active?: boolean;
  }
): Promise<SessionMutationResponse> {
  return api<SessionMutationResponse>(
    `${sandboxBase(name)}/sessions/${encodeURIComponent(String(sessionId))}`,
    {
      method: "PATCH",
      body: JSON.stringify(body),
    }
  );
}

export function deleteSession(
  name: string,
  sessionId: number
): Promise<SessionMutationResponse> {
  return api<SessionMutationResponse>(
    `${sandboxBase(name)}/sessions/${encodeURIComponent(String(sessionId))}`,
    { method: "DELETE" }
  );
}

export function fetchPorts(name: string): Promise<SandboxPortsOverview> {
  return api<SandboxPortsOverview>(`${sandboxBase(name)}/ports`);
}

export function postPublishPort(
  name: string,
  port: number
): Promise<{ ok: true; port: PublishedPortInfo; keepaliveActive: boolean }> {
  return api(`${sandboxBase(name)}/ports`, {
    method: "POST",
    body: JSON.stringify({ port }),
  });
}

export function deleteUnpublishPort(
  name: string,
  port: number
): Promise<{ ok: true; sandboxPort: number }> {
  return api(
    `${sandboxBase(name)}/ports/${encodeURIComponent(String(port))}`,
    { method: "DELETE" }
  );
}

export function setSandboxKeepalive(
  name: string,
  enable: boolean
): Promise<{ ok: true; keepaliveActive: boolean; pid?: number }> {
  return api(`${sandboxBase(name)}/keepalive`, {
    method: enable ? "POST" : "DELETE",
  });
}

export function fetchDiff(name: string): Promise<DiffResponse> {
  return api<DiffResponse>(`${sandboxBase(name)}/diff`);
}

export function postFetchDiff(name: string): Promise<FetchDiffResponse> {
  return api<FetchDiffResponse>(`${sandboxBase(name)}/fetch`, {
    method: "POST",
  });
}

export function fetchLogs(
  name: string,
  limit = 300
): Promise<{ logs: LogEntry[] }> {
  return api<{ logs: LogEntry[] }>(
    `${sandboxBase(name)}/logs?limit=${encodeURIComponent(String(limit))}`
  );
}

export function postQuickExec(name: string, command: string): Promise<ExecResponse> {
  return api<ExecResponse>(`${sandboxBase(name)}/exec`, {
    method: "POST",
    body: JSON.stringify({ command }),
  });
}
