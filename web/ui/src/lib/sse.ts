import type {
  DurableViewSnapshot,
  LogEntry,
  SessionSummary,
} from "@shared/types.ts";

export interface SandboxSSEStatusPayload {
  sessionId?: number | null;
  statusMessage?: string | null;
  message?: string | null;
}

export interface SandboxSSESessionsPayload {
  sessions: SessionSummary[];
}

export interface SandboxSSEHandlers {
  onSnapshot?: (snapshot: DurableViewSnapshot) => void;
  onView?: (snapshot: DurableViewSnapshot) => void;
  onStatus?: (data: SandboxSSEStatusPayload) => void;
  onSessions?: (data: SandboxSSESessionsPayload) => void;
  onLog?: (entry: LogEntry) => void;
  onError?: (event: Event) => void;
}

function parseJsonEvent<T>(ev: Event): T | null {
  const msgEv = ev as MessageEvent<unknown>;
  if (typeof msgEv.data !== "string") return null;
  try {
    return JSON.parse(msgEv.data) as T;
  } catch {
    return null;
  }
}

export function connectSandboxSSE(
  sandboxName: string,
  sessionId: number | null,
  handlers: SandboxSSEHandlers
): () => void {
  const qs =
    sessionId != null ? `?session=${encodeURIComponent(String(sessionId))}` : "";
  const url = `/api/sandboxes/${encodeURIComponent(sandboxName)}/stream${qs}`;
  const es = new EventSource(url);
  let closed = false;

  es.addEventListener("snapshot", (ev) => {
    if (closed) return;
    const snap = parseJsonEvent<DurableViewSnapshot>(ev);
    if (snap && typeof snap === "object") {
      handlers.onSnapshot?.(snap);
    }
  });

  es.addEventListener("view", (ev) => {
    if (closed) return;
    const snap = parseJsonEvent<DurableViewSnapshot>(ev);
    if (snap && typeof snap === "object") {
      handlers.onView?.(snap);
    }
  });

  es.addEventListener("status", (ev) => {
    if (closed) return;
    const data = parseJsonEvent<SandboxSSEStatusPayload>(ev);
    if (data && typeof data === "object") {
      handlers.onStatus?.(data);
    }
  });

  es.addEventListener("sessions", (ev) => {
    if (closed) return;
    const data = parseJsonEvent<SandboxSSESessionsPayload>(ev);
    if (data && typeof data === "object" && Array.isArray(data.sessions)) {
      handlers.onSessions?.(data);
    }
  });

  es.addEventListener("log", (ev) => {
    if (closed) return;
    const entry = parseJsonEvent<LogEntry>(ev);
    if (entry && typeof entry === "object") {
      handlers.onLog?.(entry);
    }
  });

  if (handlers.onError) {
    es.addEventListener("error", (ev) => {
      if (closed) return;
      handlers.onError?.(ev);
    });
  }

  return () => {
    if (closed) return;
    closed = true;
    es.close();
  };
}
