import { existsSync, readFileSync, rmSync } from "node:fs";
import {
  type IncomingHttpHeaders,
  type IncomingMessage,
  request as httpRequest,
  type OutgoingHttpHeaders,
  type ServerResponse,
} from "node:http";
import { connect as netConnect } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Duplex } from "node:stream";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import {
  assertValidSandboxName,
  execCmd,
  REPO_ROOT,
  SBX_REX_BIN,
  sshBaseArgs,
} from "./sbx.ts";
import type { ListeningPortInfo, PublishedPortInfo } from "./types.ts";

export const DEFAULT_KEEPALIVE_PID_DIR = join(homedir(), ".cache", "sbx-rex");
const MAX_HTML_REWRITE_BYTES = 5 * 1024 * 1024;
const UPSTREAM_CACHE_TTL_MS = 15_000;

const HOP_BY_HOP_HEADERS = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

export function assertValidPort(raw: string | number | null | undefined): number {
  const n = typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    const err = new Error(`Invalid port '${String(raw ?? "")}'. Expected an integer between 1 and 65535.`);
    (err as Error & { status?: number }).status = 400;
    throw err;
  }
  return n;
}

export function buildPreviewPrefix(sandboxName: string, port: number): string {
  return `/preview/${encodeURIComponent(sandboxName)}/${port}`;
}

export function buildPreviewUrl(sandboxName: string, port: number, path = "/"): string {
  const suffix = path.startsWith("/") ? path : `/${path}`;
  return `${buildPreviewPrefix(sandboxName, port)}${suffix}`;
}

export interface ParsedPreviewRoute {
  sandboxName: string;
  port: number;
  hasTrailingSlashOrPath: boolean;
  upstreamPath: string;
  previewPrefix: string;
  search: string;
}

export function parsePreviewRequestUrl(rawUrl: string): ParsedPreviewRoute | null {
  const qIdx = rawUrl.indexOf("?");
  const pathname = qIdx >= 0 ? rawUrl.slice(0, qIdx) : rawUrl;
  const search = qIdx >= 0 ? rawUrl.slice(qIdx) : "";
  const match = pathname.match(/^\/preview\/([^/]+)\/(\d+)(\/.*)?$/);
  if (!match) return null;

  const sandboxName = assertValidSandboxName(decodeURIComponent(match[1]));
  const port = assertValidPort(match[2]);
  const rest = match[3] || "";
  const hasTrailingSlashOrPath = rest.length > 0;
  const upstreamPath = `${rest || "/"}${search}`;
  const previewPrefix = buildPreviewPrefix(sandboxName, port);

  return {
    sandboxName,
    port,
    hasTrailingSlashOrPath,
    upstreamPath,
    previewPrefix,
    search,
  };
}

interface RawSbxPortItem {
  sandbox_port?: unknown;
  host_ip?: unknown;
  host_port?: unknown;
  protocol?: unknown;
  active?: unknown;
  status?: unknown;
}

export function parseSbxPortListJson(stdout: string, sandboxName: string): PublishedPortInfo[] {
  const trimmed = stdout.trim();
  if (!trimmed) return [];
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    return [];
  }
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const byPort = new Map<number, PublishedPortInfo>();

  for (const raw of items) {
    if (!raw || typeof raw !== "object") continue;
    const item = raw as RawSbxPortItem;
    const sandboxPort = Number(item.sandbox_port);
    if (!Number.isInteger(sandboxPort) || sandboxPort < 1 || sandboxPort > 65535) continue;

    const hostIp =
      typeof item.host_ip === "string" && item.host_ip.trim() && item.host_ip !== "-"
        ? item.host_ip.trim()
        : null;
    const rawHostPort = Number(item.host_port);
    const hostPort =
      Number.isInteger(rawHostPort) && rawHostPort > 0 && rawHostPort <= 65535 ? rawHostPort : null;
    const protocol = typeof item.protocol === "string" && item.protocol.trim() ? item.protocol.trim() : "tcp4";
    const statusStr = typeof item.status === "string" ? item.status.toLowerCase() : "";
    const active = Boolean(
      hostIp && hostPort && item.active !== false && statusStr !== "inactive"
    );

    const candidate: PublishedPortInfo = {
      sandboxPort,
      hostIp,
      hostPort,
      protocol,
      active,
      previewUrl: buildPreviewUrl(sandboxName, sandboxPort, "/"),
    };

    const existing = byPort.get(sandboxPort);
    if (!existing) {
      byPort.set(sandboxPort, candidate);
    } else if (
      (!existing.active && candidate.active) ||
      (existing.hostIp !== "127.0.0.1" && candidate.hostIp === "127.0.0.1")
    ) {
      byPort.set(sandboxPort, candidate);
    }
  }

  return Array.from(byPort.values()).sort((a, b) => a.sandboxPort - b.sandboxPort);
}

export function parseSsListeningOutput(stdout: string, sandboxName: string): ListeningPortInfo[] {
  const byPort = new Map<number, ListeningPortInfo>();

  for (const rawLine of stdout.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || !line.startsWith("LISTEN")) continue;
    // Columns: State Recv-Q Send-Q LocalAddress:Port PeerAddress:Port [Process]
    const parts = line.split(/\s+/);
    if (parts.length < 5) continue;
    const localAddr = parts[3];
    const lastColon = localAddr.lastIndexOf(":");
    if (lastColon < 0) continue;

    let bindAddress = localAddr.slice(0, lastColon);
    const portStr = localAddr.slice(lastColon + 1);
    const port = Number(portStr);
    if (!Number.isInteger(port) || port < 1 || port > 65535) continue;

    if (bindAddress.startsWith("[") && bindAddress.endsWith("]")) {
      bindAddress = bindAddress.slice(1, -1);
    }
    if (bindAddress === "*") {
      bindAddress = "0.0.0.0";
    }

    const rest = parts.slice(5).join(" ");
    let processName: string | null = null;
    let pid: number | null = null;
    const procMatch = rest.match(/\("([^"]+)",pid=(\d+)/);
    if (procMatch) {
      processName = procMatch[1];
      const parsedPid = Number(procMatch[2]);
      pid = Number.isInteger(parsedPid) ? parsedPid : null;
    }

    const candidate: ListeningPortInfo = {
      port,
      bindAddress,
      process: processName,
      pid,
      previewUrl: buildPreviewUrl(sandboxName, port, "/"),
    };

    const existing = byPort.get(port);
    if (!existing) {
      byPort.set(port, candidate);
    } else {
      const existingIsWildcard = existing.bindAddress === "0.0.0.0" || existing.bindAddress === "::";
      const candidateIsWildcard =
        candidate.bindAddress === "0.0.0.0" || candidate.bindAddress === "::";
      if ((!existingIsWildcard && candidateIsWildcard) || (!existing.process && candidate.process)) {
        byPort.set(port, candidate);
      }
    }
  }

  return Array.from(byPort.values()).sort((a, b) => a.port - b.port);
}

// --- Keepalive Helpers ---

export function readKeepalivePid(
  sandboxName: string,
  pidDir = DEFAULT_KEEPALIVE_PID_DIR
): number | null {
  const valid = assertValidSandboxName(sandboxName);
  const pidFile = join(pidDir, `${valid}.pid`);
  if (!existsSync(pidFile)) return null;
  try {
    const raw = readFileSync(pidFile, "utf8").trim();
    const pid = Number(raw);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function isSandboxKeepaliveActive(
  sandboxName: string,
  pidDir = DEFAULT_KEEPALIVE_PID_DIR
): boolean {
  const pid = readKeepalivePid(sandboxName, pidDir);
  if (!pid) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException)?.code === "EPERM";
  }
}

export async function startSandboxKeepalive(
  sandboxName: string,
  pidDir = DEFAULT_KEEPALIVE_PID_DIR
): Promise<{ active: boolean; pid: number | null }> {
  const valid = assertValidSandboxName(sandboxName);
  if (isSandboxKeepaliveActive(valid, pidDir)) {
    return { active: true, pid: readKeepalivePid(valid, pidDir) };
  }
  const res = await execCmd([SBX_REX_BIN, "keepalive", valid], {
    cwd: REPO_ROOT,
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) {
    const err = (res.stderr || res.stdout || `Failed to start keepalive for ${valid}`).trim();
    throw new Error(err);
  }
  return {
    active: isSandboxKeepaliveActive(valid, pidDir),
    pid: readKeepalivePid(valid, pidDir),
  };
}

export function stopSandboxKeepalive(
  sandboxName: string,
  pidDir = DEFAULT_KEEPALIVE_PID_DIR
): boolean {
  const valid = assertValidSandboxName(sandboxName);
  const pidFile = join(pidDir, `${valid}.pid`);
  const pid = readKeepalivePid(valid, pidDir);
  let stopped = false;
  if (pid) {
    try {
      process.kill(pid, "SIGTERM");
      stopped = true;
    } catch {
      // already exited
    }
  }
  try {
    rmSync(pidFile, { force: true });
  } catch {
    // ignore
  }
  return stopped;
}

// --- sbx port CLI wrappers ---

export async function listPublishedSandboxPorts(
  sandboxName: string
): Promise<PublishedPortInfo[]> {
  const valid = assertValidSandboxName(sandboxName);
  const res = await execCmd(["sbx", "port", "ls", valid, "--json"], {
    timeoutMs: 10_000,
  });
  if (res.exitCode !== 0) {
    const err = (res.stderr || res.stdout || `Failed to list ports for ${valid}`).trim();
    throw new Error(err);
  }
  return parseSbxPortListJson(res.stdout, valid);
}

export async function publishSandboxPort(
  sandboxName: string,
  sandboxPort: number
): Promise<PublishedPortInfo> {
  const valid = assertValidSandboxName(sandboxName);
  const port = assertValidPort(sandboxPort);
  const res = await execCmd(["sbx", "port", "publish", valid, String(port), "--json"], {
    timeoutMs: 25_000,
  });
  if (res.exitCode !== 0) {
    const err = (res.stderr || res.stdout || `Failed to publish port ${port} for ${valid}`).trim();
    throw new Error(err);
  }
  const parsed = parseSbxPortListJson(res.stdout, valid);
  const direct = parsed.find((p) => p.sandboxPort === port && p.active);
  if (direct) return direct;

  const listed = await listPublishedSandboxPorts(valid);
  const found = listed.find((p) => p.sandboxPort === port && p.active);
  if (found) return found;

  if (parsed[0]) return parsed[0];
  throw new Error(`Published port ${port} for ${valid}, but could not determine host binding.`);
}

export async function unpublishSandboxPort(
  sandboxName: string,
  sandboxPort: number
): Promise<void> {
  const valid = assertValidSandboxName(sandboxName);
  const port = assertValidPort(sandboxPort);
  const res = await execCmd(["sbx", "port", "unpublish", valid, String(port), "--json"], {
    timeoutMs: 15_000,
  });
  if (res.exitCode !== 0) {
    const err = (res.stderr || res.stdout || `Failed to unpublish port ${port} for ${valid}`).trim();
    throw new Error(err);
  }
}

export async function listListeningSandboxPorts(
  sandboxName: string,
  workingDir: string,
  env?: ExecutionEnv
): Promise<ListeningPortInfo[]> {
  const valid = assertValidSandboxName(sandboxName);
  const cmd = "ss -H -ltnp 2>/dev/null || true";

  if (env) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8_000);
    let stdout = "";
    try {
      const res = await env.exec(
        cmd,
        {
          cwd: workingDir,
          timeout: 8_000,
          onOutput: (chunk, _ctx, info) => {
            if (info.stream !== "stderr") stdout += chunk;
          },
        },
        withAbortSignal(controller.signal, BACKGROUND_CONTEXT)
      );
      if (res.ok) {
        return parseSsListeningOutput(stdout, valid);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const res = await execCmd([...sshBaseArgs(valid), cmd], { timeoutMs: 8_000 }).catch(() => ({
    exitCode: 1,
    stdout: "",
    stderr: "",
  }));
  if (res.exitCode !== 0) return [];
  return parseSsListeningOutput(res.stdout, valid);
}

// --- Reverse Proxy Rewriting Helpers ---

export function rewriteRedirectLocation(
  location: string,
  previewPrefix: string,
  sandboxPort: number
): string {
  const trimmed = location.trim();
  if (!trimmed) return location;

  if (trimmed.startsWith("/") && !trimmed.startsWith("//")) {
    if (trimmed === previewPrefix || trimmed.startsWith(`${previewPrefix}/`)) {
      return trimmed;
    }
    return `${previewPrefix}${trimmed}`;
  }

  const localhostRe = new RegExp(
    `^https?:\\/\\/(?:localhost|127\\.0\\.0\\.1|0\\.0\\.0\\.0|\\[::1\\]):${sandboxPort}(\\/.*)?$`,
    "i"
  );
  const m = trimmed.match(localhostRe);
  if (m) {
    return `${previewPrefix}${m[1] || "/"}`;
  }

  return location;
}

export function rewriteSetCookieHeader(cookie: string, previewPrefix: string): string {
  return cookie.replace(/(;\s*path=)\/(?=\s*(?:;|$))/i, `$1${previewPrefix}/`);
}

export function rewriteHtmlForPreview(html: string, previewPrefix: string): string {
  const escapedPrefix = previewPrefix.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const alreadyPrefixedRe = new RegExp(`^${escapedPrefix}(?:/|$)`);

  // Rewrite root-relative href/src/action/poster/data-src attributes (excluding //protocol-relative)
  let out = html.replace(
    /(\b(?:href|src|action|poster|data-src)\s*=\s*)(["'])(\/(?!\/)[^"']*)\2/gi,
    (full, prefix, quote, pathVal) => {
      if (alreadyPrefixedRe.test(pathVal)) return full;
      return `${prefix}${quote}${previewPrefix}${pathVal}${quote}`;
    }
  );

  // Rewrite root-relative CSS url(/...) references
  out = out.replace(
    /(url\(\s*)(["']?)(\/(?!\/)[^)"']*)\2(\s*\))/gi,
    (full, open, quote, pathVal, close) => {
      if (alreadyPrefixedRe.test(pathVal)) return full;
      return `${open}${quote}${previewPrefix}${pathVal}${quote}${close}`;
    }
  );

  return out;
}

function escapeHtml(str: string): string {
  return str
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

export function renderPreviewErrorPage(opts: {
  sandboxName: string;
  port: number;
  title: string;
  message: string;
  hint?: string;
}): string {
  const chatUrl = `/#${encodeURIComponent(opts.sandboxName)}`;
  const hintHtml = opts.hint ? `<p class="hint">${escapeHtml(opts.hint)}</p>` : "";
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover" />
  <meta name="theme-color" content="#0b0f17" />
  <title>${escapeHtml(opts.title)} — ${escapeHtml(opts.sandboxName)}:${opts.port}</title>
  <style>
    :root { color-scheme: dark; }
    * { box-sizing: border-box; }
    body {
      margin: 0; min-height: 100dvh; display: flex; align-items: center; justify-content: center;
      padding: 20px; background: #0b0f17; color: #eef2ff;
      font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Segoe UI", Roboto, sans-serif;
    }
    .card {
      width: 100%; max-width: 460px; background: #121826; border: 1px solid #263147;
      border-radius: 16px; padding: 22px; box-shadow: 0 12px 32px rgba(0,0,0,0.45);
    }
    .badge {
      display: inline-block; font-family: ui-monospace, Menlo, monospace; font-size: 12px;
      padding: 3px 9px; border-radius: 999px; background: rgba(248,113,113,0.14);
      border: 1px solid rgba(248,113,113,0.35); color: #fecaca; margin-bottom: 12px;
    }
    h1 { margin: 0 0 8px; font-size: 19px; line-height: 1.3; }
    p { margin: 0 0 12px; font-size: 14px; line-height: 1.5; color: #cbd5e1; }
    .hint {
      font-size: 13px; color: #94a3b8; background: #0b0f17; border: 1px solid #263147;
      border-radius: 10px; padding: 10px 12px;
    }
    .actions { display: flex; gap: 10px; margin-top: 16px; flex-wrap: wrap; }
    .btn {
      display: inline-flex; align-items: center; justify-content: center; padding: 10px 14px;
      border-radius: 10px; font-size: 14px; font-weight: 600; text-decoration: none;
      cursor: pointer; border: 1px solid transparent; flex: 1; min-width: 130px;
    }
    .btn-primary { background: #0284c7; color: #fff; }
    .btn-ghost { background: #192235; color: #eef2ff; border-color: #263147; }
  </style>
</head>
<body>
  <div class="card">
    <div class="badge">${escapeHtml(opts.sandboxName)} · :${opts.port}</div>
    <h1>${escapeHtml(opts.title)}</h1>
    <p>${escapeHtml(opts.message)}</p>
    ${hintHtml}
    <div class="actions">
      <button class="btn btn-primary" onclick="location.reload()">Retry</button>
      <a class="btn btn-ghost" href="${escapeHtml(chatUrl)}">Back to Chat</a>
    </div>
  </div>
</body>
</html>`;
}

// --- Reverse Proxy Class ---

export interface PreviewTarget {
  hostIp: string;
  hostPort: number;
}

export interface SandboxPreviewProxyOptions {
  publishPortFn?: (sandboxName: string, port: number) => Promise<PublishedPortInfo>;
  listPublishedPortsFn?: (sandboxName: string) => Promise<PublishedPortInfo[]>;
  unpublishPortFn?: (sandboxName: string, port: number) => Promise<void>;
  ensureKeepaliveFn?: (sandboxName: string) => Promise<{ active: boolean; pid: number | null }>;
  isKeepaliveActiveFn?: (sandboxName: string) => boolean;
  stopKeepaliveFn?: (sandboxName: string) => boolean;
  cacheTtlMs?: number;
}

function buildProxyRequestHeaders(
  req: IncomingMessage,
  sandboxPort: number,
  previewPrefix: string,
  wantsHtmlRewrite: boolean
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  const connectionTokens = new Set<string>();
  const connHeader = req.headers.connection;
  if (typeof connHeader === "string") {
    for (const tok of connHeader.split(",")) {
      const clean = tok.trim().toLowerCase();
      if (clean) connectionTokens.add(clean);
    }
  }

  for (const [rawKey, value] of Object.entries(req.headers)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key) || connectionTokens.has(key)) continue;
    if (key === "host") continue;
    if (key === "accept-encoding" && wantsHtmlRewrite) continue;
    out[key] = value;
  }

  out.host = `localhost:${sandboxPort}`;
  if (req.headers.host) {
    out["x-forwarded-host"] = req.headers.host;
  }
  out["x-forwarded-proto"] =
    (typeof req.headers["x-forwarded-proto"] === "string" && req.headers["x-forwarded-proto"]) ||
    "http";
  out["x-forwarded-prefix"] = previewPrefix;
  if (wantsHtmlRewrite) {
    out["accept-encoding"] = "identity";
  }
  return out;
}

function copyUpstreamResponseHeaders(
  upstreamHeaders: IncomingHttpHeaders,
  previewPrefix: string,
  sandboxPort: number,
  dropContentLength = false
): OutgoingHttpHeaders {
  const out: OutgoingHttpHeaders = {};
  for (const [rawKey, value] of Object.entries(upstreamHeaders)) {
    if (value === undefined) continue;
    const key = rawKey.toLowerCase();
    if (HOP_BY_HOP_HEADERS.has(key)) continue;
    if (dropContentLength && key === "content-length") continue;

    if (key === "location") {
      const loc = Array.isArray(value) ? value[0] : value;
      out[key] = rewriteRedirectLocation(loc, previewPrefix, sandboxPort);
      continue;
    }

    if (key === "set-cookie") {
      const cookies = Array.isArray(value) ? value : [value];
      out[key] = cookies.map((c) => rewriteSetCookieHeader(c, previewPrefix));
      continue;
    }

    out[key] = value;
  }
  return out;
}

function isRetryableUpstreamError(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException)?.code;
  return code === "ECONNREFUSED" || code === "ECONNRESET" || code === "EHOSTUNREACH";
}

function acceptsHtml(req: IncomingMessage): boolean {
  const accept = String(req.headers.accept || "");
  return accept.includes("text/html") || accept.includes("*/*") || accept === "";
}

export class SandboxPreviewProxy {
  private readonly publishPortImpl: (name: string, port: number) => Promise<PublishedPortInfo>;
  private readonly listPublishedPortsImpl: (name: string) => Promise<PublishedPortInfo[]>;
  private readonly unpublishPortImpl: (name: string, port: number) => Promise<void>;
  private readonly ensureKeepaliveImpl: (
    name: string
  ) => Promise<{ active: boolean; pid: number | null }>;
  private readonly isKeepaliveActiveImpl: (name: string) => boolean;
  private readonly stopKeepaliveImpl: (name: string) => boolean;
  private readonly cacheTtlMs: number;

  private readonly cache = new Map<string, PreviewTarget & { updatedAt: number }>();
  private readonly inFlight = new Map<string, Promise<PreviewTarget>>();

  constructor(opts?: SandboxPreviewProxyOptions) {
    this.publishPortImpl = opts?.publishPortFn ?? publishSandboxPort;
    this.listPublishedPortsImpl = opts?.listPublishedPortsFn ?? listPublishedSandboxPorts;
    this.unpublishPortImpl = opts?.unpublishPortFn ?? unpublishSandboxPort;
    this.ensureKeepaliveImpl = opts?.ensureKeepaliveFn ?? startSandboxKeepalive;
    this.isKeepaliveActiveImpl = opts?.isKeepaliveActiveFn ?? isSandboxKeepaliveActive;
    this.stopKeepaliveImpl = opts?.stopKeepaliveFn ?? stopSandboxKeepalive;
    this.cacheTtlMs = opts?.cacheTtlMs ?? UPSTREAM_CACHE_TTL_MS;
  }

  private key(sandboxName: string, port: number): string {
    return `${sandboxName}:${port}`;
  }

  isKeepaliveActive(sandboxName: string): boolean {
    return this.isKeepaliveActiveImpl(sandboxName);
  }

  async ensureKeepalive(sandboxName: string): Promise<{ active: boolean; pid: number | null }> {
    return this.ensureKeepaliveImpl(sandboxName);
  }

  stopKeepalive(sandboxName: string): boolean {
    return this.stopKeepaliveImpl(sandboxName);
  }

  async listPublished(sandboxName: string): Promise<PublishedPortInfo[]> {
    const list = await this.listPublishedPortsImpl(sandboxName);
    const now = Date.now();
    for (const item of list) {
      if (item.active && item.hostIp && item.hostPort) {
        this.cache.set(this.key(sandboxName, item.sandboxPort), {
          hostIp: item.hostIp,
          hostPort: item.hostPort,
          updatedAt: now,
        });
      }
    }
    return list;
  }

  async publish(sandboxName: string, port: number): Promise<PublishedPortInfo> {
    await this.ensureKeepaliveImpl(sandboxName).catch(() => {});
    const info = await this.publishPortImpl(sandboxName, port);
    if (info.active && info.hostIp && info.hostPort) {
      this.cache.set(this.key(sandboxName, port), {
        hostIp: info.hostIp,
        hostPort: info.hostPort,
        updatedAt: Date.now(),
      });
    }
    return info;
  }

  async unpublish(sandboxName: string, port: number): Promise<void> {
    this.invalidate(sandboxName, port);
    await this.unpublishPortImpl(sandboxName, port);
  }

  invalidate(sandboxName: string, port?: number): void {
    if (port !== undefined) {
      this.cache.delete(this.key(sandboxName, port));
      return;
    }
    const prefix = `${sandboxName}:`;
    for (const k of this.cache.keys()) {
      if (k.startsWith(prefix)) {
        this.cache.delete(k);
      }
    }
  }

  async resolveUpstream(
    sandboxName: string,
    port: number,
    opts?: { forceRefresh?: boolean }
  ): Promise<{ target: PreviewTarget; fromCache: boolean }> {
    const k = this.key(sandboxName, port);
    const cached = this.cache.get(k);
    if (!opts?.forceRefresh && cached && Date.now() - cached.updatedAt < this.cacheTtlMs) {
      return {
        target: { hostIp: cached.hostIp, hostPort: cached.hostPort },
        fromCache: true,
      };
    }

    let pending = this.inFlight.get(k);
    if (!pending) {
      pending = (async () => {
        // First check if port is already actively published (avoids redundant sbx port publish)
        if (!opts?.forceRefresh) {
          const existing = await this.listPublishedPortsImpl(sandboxName).catch(() => []);
          const match = existing.find(
            (p) => p.sandboxPort === port && p.active && p.hostIp && p.hostPort
          );
          if (match && match.hostIp && match.hostPort) {
            if (!this.isKeepaliveActiveImpl(sandboxName)) {
              void this.ensureKeepaliveImpl(sandboxName).catch(() => {});
            }
            const resolved = { hostIp: match.hostIp, hostPort: match.hostPort };
            this.cache.set(k, { ...resolved, updatedAt: Date.now() });
            return resolved;
          }
        }

        // Otherwise ensure keepalive and publish port on demand
        await this.ensureKeepaliveImpl(sandboxName).catch(() => {});
        const published = await this.publishPortImpl(sandboxName, port);
        if (!published.active || !published.hostIp || !published.hostPort) {
          throw new Error(
            `Port ${port} on sandbox '${sandboxName}' could not be bound on the host.`
          );
        }
        const resolved = { hostIp: published.hostIp, hostPort: published.hostPort };
        this.cache.set(k, { ...resolved, updatedAt: Date.now() });
        return resolved;
      })().finally(() => {
        this.inFlight.delete(k);
      });
      this.inFlight.set(k, pending);
    }

    const target = await pending;
    return { target, fromCache: false };
  }

  async handleHttp(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    let route: ParsedPreviewRoute | null;
    try {
      route = parsePreviewRequestUrl(req.url || "/");
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      res.writeHead(400, { "Content-Type": "application/json; charset=utf-8" });
      res.end(JSON.stringify({ error: msg }));
      return true;
    }
    if (!route) return false;

    // Ensure trailing slash on /preview/:sandbox/:port so relative assets resolve inside the prefix
    if (!route.hasTrailingSlashOrPath) {
      res.writeHead(302, {
        Location: `${route.previewPrefix}/${route.search}`,
        "Cache-Control": "no-store",
      });
      res.end();
      return true;
    }

    const method = (req.method || "GET").toUpperCase();
    const canRetryBodyless = method === "GET" || method === "HEAD";
    const wantsHtmlRewrite = method !== "HEAD" && acceptsHtml(req);

    const attemptProxy = async (target: PreviewTarget): Promise<void> => {
      const headers = buildProxyRequestHeaders(
        req,
        route.port,
        route.previewPrefix,
        wantsHtmlRewrite
      );

      await new Promise<void>((resolveProxy, rejectProxy) => {
        let settled = false;
        const done = (err?: unknown) => {
          if (settled) return;
          settled = true;
          if (err) rejectProxy(err);
          else resolveProxy();
        };

        const upstreamReq = httpRequest(
          {
            hostname: target.hostIp,
            port: target.hostPort,
            path: route.upstreamPath,
            method,
            headers,
          },
          (upstreamRes) => {
            const status = upstreamRes.statusCode || 502;
            const contentType = String(upstreamRes.headers["content-type"] || "").toLowerCase();
            const contentEncoding = String(
              upstreamRes.headers["content-encoding"] || ""
            ).toLowerCase();
            const shouldRewriteHtml =
              method !== "HEAD" &&
              contentType.includes("text/html") &&
              (!contentEncoding || contentEncoding === "identity");

            if (!shouldRewriteHtml) {
              const respHeaders = copyUpstreamResponseHeaders(
                upstreamRes.headers,
                route.previewPrefix,
                route.port,
                false
              );
              res.writeHead(status, upstreamRes.statusMessage, respHeaders);
              upstreamRes.pipe(res);
              upstreamRes.on("end", () => done());
              upstreamRes.on("error", (err) => {
                if (!res.writableEnded) res.end();
                done(err);
              });
              return;
            }

            const chunks: Buffer[] = [];
            let totalBytes = 0;
            let overflowed = false;

            upstreamRes.on("data", (chunk: Buffer) => {
              if (overflowed) {
                res.write(chunk);
                return;
              }
              totalBytes += chunk.byteLength;
              if (totalBytes > MAX_HTML_REWRITE_BYTES) {
                overflowed = true;
                const respHeaders = copyUpstreamResponseHeaders(
                  upstreamRes.headers,
                  route.previewPrefix,
                  route.port,
                  true
                );
                res.writeHead(status, upstreamRes.statusMessage, respHeaders);
                for (const c of chunks) res.write(c);
                chunks.length = 0;
                res.write(chunk);
                return;
              }
              chunks.push(chunk);
            });

            upstreamRes.on("end", () => {
              if (overflowed) {
                if (!res.writableEnded) res.end();
                done();
                return;
              }
              const rawHtml = Buffer.concat(chunks).toString("utf8");
              const rewritten = rewriteHtmlForPreview(rawHtml, route.previewPrefix);
              const bodyBuf = Buffer.from(rewritten, "utf8");
              const respHeaders = copyUpstreamResponseHeaders(
                upstreamRes.headers,
                route.previewPrefix,
                route.port,
                true
              );
              respHeaders["content-length"] = String(bodyBuf.byteLength);
              res.writeHead(status, upstreamRes.statusMessage, respHeaders);
              res.end(bodyBuf);
              done();
            });

            upstreamRes.on("error", (err) => {
              if (!res.headersSent) {
                done(err);
              } else {
                if (!res.writableEnded) res.end();
                done();
              }
            });
          }
        );

        upstreamReq.setTimeout(30_000, () => {
          upstreamReq.destroy(new Error("Upstream preview server timed out"));
        });

        upstreamReq.on("error", (err) => {
          done(err);
        });

        res.once("close", () => {
          if (!res.writableEnded) {
            upstreamReq.destroy();
          }
        });

        if (canRetryBodyless) {
          upstreamReq.end();
        } else {
          req.pipe(upstreamReq);
        }
      });
    };

    try {
      const resolved = await this.resolveUpstream(route.sandboxName, route.port);
      try {
        await attemptProxy(resolved.target);
        return true;
      } catch (err) {
        if (resolved.fromCache && canRetryBodyless && isRetryableUpstreamError(err) && !res.headersSent) {
          this.invalidate(route.sandboxName, route.port);
          const refreshed = await this.resolveUpstream(route.sandboxName, route.port, {
            forceRefresh: true,
          });
          await attemptProxy(refreshed.target);
          return true;
        }
        throw err;
      }
    } catch (err) {
      if (res.headersSent) {
        if (!res.writableEnded) res.end();
        return true;
      }
      const rawMsg = err instanceof Error ? err.message : String(err);
      const isConnRefused = isRetryableUpstreamError(err);
      const title = isConnRefused
        ? `No server listening on port ${route.port}`
        : `Preview unavailable on port ${route.port}`;
      const message = isConnRefused
        ? `Could not connect to port ${route.port} inside sandbox "${route.sandboxName}". The server may have stopped when the sandbox slept, or it is listening on a different port.`
        : rawMsg;
      const hint = isConnRefused
        ? `Ask the agent in "${route.sandboxName}" to start the web server on port ${route.port} (bound to 0.0.0.0), or check active ports in the Preview drawer.`
        : `Make sure sandbox "${route.sandboxName}" exists and is running, then tap Retry.`;

      if (acceptsHtml(req)) {
        const html = renderPreviewErrorPage({
          sandboxName: route.sandboxName,
          port: route.port,
          title,
          message,
          hint,
        });
        res.writeHead(502, {
          "Content-Type": "text/html; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(html);
      } else {
        res.writeHead(502, {
          "Content-Type": "application/json; charset=utf-8",
          "Cache-Control": "no-store",
        });
        res.end(JSON.stringify({ error: message, sandbox: route.sandboxName, port: route.port }));
      }
      return true;
    }
  }

  async handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer): Promise<boolean> {
    let route: ParsedPreviewRoute | null;
    try {
      route = parsePreviewRequestUrl(req.url || "/");
    } catch {
      socket.write("HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return true;
    }
    if (!route) return false;

    try {
      const { target } = await this.resolveUpstream(route.sandboxName, route.port);
      const upstream = netConnect(target.hostPort, target.hostIp);

      const headerLines: string[] = [
        `${req.method || "GET"} ${route.upstreamPath} HTTP/1.1`,
        `Host: localhost:${route.port}`,
      ];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        const key = req.rawHeaders[i];
        const val = req.rawHeaders[i + 1];
        if (key.toLowerCase() === "host") continue;
        headerLines.push(`${key}: ${val}`);
      }
      if (req.headers.host) {
        headerLines.push(`X-Forwarded-Host: ${req.headers.host}`);
      }
      headerLines.push(`X-Forwarded-Prefix: ${route.previewPrefix}`);

      const cleanup = () => {
        if (!socket.destroyed) socket.destroy();
        if (!upstream.destroyed) upstream.destroy();
      };

      upstream.once("connect", () => {
        upstream.write(`${headerLines.join("\r\n")}\r\n\r\n`);
        if (head && head.byteLength > 0) {
          upstream.write(head);
        }
        upstream.pipe(socket);
        socket.pipe(upstream);
      });

      upstream.on("error", () => {
        this.invalidate(route.sandboxName, route.port);
        if (!socket.destroyed && socket.writable) {
          socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
        }
        cleanup();
      });
      socket.on("error", cleanup);
      upstream.on("end", () => {
        if (!socket.destroyed) socket.end();
      });
      socket.on("end", () => {
        if (!upstream.destroyed) upstream.end();
      });
      upstream.on("close", cleanup);
      socket.on("close", cleanup);
    } catch {
      if (!socket.destroyed && socket.writable) {
        socket.write("HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n");
      }
      socket.destroy();
    }
    return true;
  }
}
