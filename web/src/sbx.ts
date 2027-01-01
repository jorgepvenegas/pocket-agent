import { spawn } from "node:child_process";
import { existsSync, readdirSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, resolve } from "node:path";
import { BACKGROUND_CONTEXT, withAbortSignal } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { MAX_IMAGE_BYTES, mimeForImagePath } from "./media.ts";
import type { RepoInfo, SbxLiveInfo } from "./types.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const SBX_REX_BIN = join(REPO_ROOT, "sbx-rex");
export const CODE_DIR = process.env.SBX_WEB_CODE_DIR || join(homedir(), "code");

const SANDBOX_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,48}$/i;

export function shellQuote(value: string): string {
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

export function assertValidSandboxName(name: string): string {
  const trimmed = name.trim();
  if (!SANDBOX_NAME_RE.test(trimmed)) {
    throw new Error(
      "Invalid sandbox name. Use 1-49 letters, digits, hyphens, or underscores."
    );
  }
  return trimmed;
}

export function generateSandboxName(repoName?: string | null, prefix?: string | null): string {
  const rand = crypto.randomUUID().slice(0, 4);
  if (repoName) {
    const clean = repoName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 20);
    if (clean) return `${clean}-${rand}`;
  }
  const cleanPrefix = (prefix || "sbx")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 16);
  return `${cleanPrefix || "sbx"}-${rand}`;
}

export async function execCmd(
  cmd: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    stdinText?: string;
    stdinBytes?: Uint8Array;
    signal?: AbortSignal;
  } = {}
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const res = await execCmdBytes(cmd, opts);
  return {
    exitCode: res.exitCode,
    stdout: Buffer.from(res.stdout).toString("utf8"),
    stderr: Buffer.from(res.stderr).toString("utf8"),
  };
}

export async function execCmdBytes(
  cmd: string[],
  opts: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    timeoutMs?: number;
    stdinText?: string;
    stdinBytes?: Uint8Array;
    signal?: AbortSignal;
  } = {}
): Promise<{ exitCode: number; stdout: Uint8Array; stderr: Uint8Array }> {
  return new Promise((resolvePromise, rejectPromise) => {
    const [bin, ...args] = cmd;
    const hasStdin = opts.stdinText !== undefined || opts.stdinBytes !== undefined;
    const proc = spawn(bin, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
    });

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let settled = false;

    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      if (opts.signal && onAbort) {
        opts.signal.removeEventListener("abort", onAbort);
      }
      fn();
    };

    const killProc = () => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    };

    let timer: ReturnType<typeof setTimeout> | undefined;
    if (opts.timeoutMs) {
      timer = setTimeout(killProc, opts.timeoutMs);
    }

    let onAbort: (() => void) | undefined;
    if (opts.signal) {
      if (opts.signal.aborted) {
        killProc();
      } else {
        onAbort = killProc;
        opts.signal.addEventListener("abort", onAbort, { once: true });
      }
    }

    proc.stdout?.on("data", (chunk: Buffer) => stdoutChunks.push(chunk));
    proc.stderr?.on("data", (chunk: Buffer) => stderrChunks.push(chunk));

    proc.on("error", (err) => {
      finish(() => rejectPromise(err));
    });

    proc.on("close", (code) => {
      finish(() =>
        resolvePromise({
          exitCode: code ?? 1,
          stdout: new Uint8Array(Buffer.concat(stdoutChunks)),
          stderr: new Uint8Array(Buffer.concat(stderrChunks)),
        })
      );
    });

    if (hasStdin && proc.stdin) {
      proc.stdin.on("error", () => {
        // ignore EPIPE if child exits early
      });
      if (opts.stdinBytes !== undefined) {
        proc.stdin.end(Buffer.from(opts.stdinBytes));
      } else if (opts.stdinText !== undefined) {
        proc.stdin.end(opts.stdinText);
      }
    }
  });
}

export function sshBaseArgs(sandboxName: string): string[] {
  const valid = assertValidSandboxName(sandboxName);
  return [
    "ssh",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    `${valid}.sbx`,
  ];
}

export async function listLiveSandboxes(): Promise<SbxLiveInfo[]> {
  const res = await execCmd(["sbx", "ls", "--json"], { timeoutMs: 10_000 }).catch(() => ({
    exitCode: 1,
    stdout: "",
    stderr: "",
  }));
  if (res.exitCode !== 0) {
    return [];
  }
  const text = res.stdout.trim();
  if (!text) return [];
  try {
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? (parsed as SbxLiveInfo[]) : [];
  } catch {
    return [];
  }
}

export interface InspectDetails {
  workingDir: string | null;
  workspace: string | null;
  cloneSource: string | null;
}

export async function inspectSandbox(name: string): Promise<InspectDetails> {
  const valid = assertValidSandboxName(name);
  const res = await execCmd(["sbx", "inspect", valid], { timeoutMs: 10_000 }).catch(() => ({
    exitCode: 1,
    stdout: "",
    stderr: "",
  }));
  const details: InspectDetails = {
    workingDir: null,
    workspace: null,
    cloneSource: null,
  };
  if (res.exitCode !== 0) return details;

  for (const line of res.stdout.split("\n")) {
    const m = line.match(/^\s*([^:]+):\s+(.+?)\s*$/);
    if (!m) continue;
    const key = m[1].trim().toLowerCase();
    const val = m[2].trim();
    if (!val || val === "-") continue;
    if (key === "working directory") details.workingDir = val;
    else if (key === "workspace") details.workspace = val;
    else if (key === "clone source") details.cloneSource = val;
  }
  return details;
}

// biome-ignore lint/suspicious/noControlCharactersInRegex: stripping ANSI escape sequences from CLI output
const ANSI_ESCAPE_RE = /\x1b(?:\][^\x07]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;

export function stripAnsi(text: string): string {
  return text.replace(ANSI_ESCAPE_RE, "");
}

export function parseCreationStep(line: string): {
  stepIndex: number;
  totalSteps: number;
  step: string;
} | null {
  const m = line.trim().match(/^\[(\d+)\/(\d+)\]\s*(.+)$/);
  if (!m) return null;
  const stepIndex = Number(m[1]);
  const totalSteps = Number(m[2]);
  const step = m[3].trim();
  if (!Number.isFinite(stepIndex) || !Number.isFinite(totalSteps) || totalSteps <= 0 || !step) {
    return null;
  }
  return { stepIndex, totalSteps, step };
}

export async function createSandboxHost(opts: {
  name: string;
  profile?: string | null;
  repoPath?: string | null;
  cloneMode: boolean;
  readOnly?: boolean;
  onOutput?: (evt: { stream: "stdout" | "stderr"; line: string }) => void;
}): Promise<{ stdout: string; stderr: string }> {
  const valid = assertValidSandboxName(opts.name);
  const args = ["up", valid];
  if (opts.profile) {
    args.push("--profile", opts.profile);
  }
  if (opts.repoPath) {
    const resolved = resolve(opts.repoPath);
    if (!existsSync(resolved) || !statSync(resolved).isDirectory()) {
      throw new Error(`Repository path does not exist: ${resolved}`);
    }
    args.push(resolved);
    if (opts.readOnly) {
      args.push("--ro");
    } else if (opts.cloneMode) {
      args.push("--clone");
    }
  }

  return new Promise((resolvePromise, rejectPromise) => {
    const proc = spawn(SBX_REX_BIN, args, {
      cwd: REPO_ROOT,
      env: {
        ...process.env,
        BUILDKIT_PROGRESS: "plain",
      },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGTERM");
      } catch {
        // ignore
      }
    }, 300_000);

    const stdoutLines: string[] = [];
    const stderrLines: string[] = [];

    const attachLineReader = (
      stream: NodeJS.ReadableStream | null,
      streamName: "stdout" | "stderr",
      sink: string[]
    ) => {
      if (!stream) return;
      let buf = "";
      let lastEmitted = "";

      const emitRaw = (raw: string) => {
        const cleaned = stripAnsi(raw).trim();
        if (!cleaned || cleaned === lastEmitted) return;
        lastEmitted = cleaned;
        sink.push(cleaned);
        opts.onOutput?.({ stream: streamName, line: cleaned });
      };

      stream.setEncoding("utf8");
      stream.on("data", (chunk: string) => {
        buf += chunk;
        const parts = buf.split(/\r\n|\n|\r/);
        buf = parts.pop() ?? "";
        for (const part of parts) {
          emitRaw(part);
        }
      });
      stream.on("end", () => {
        if (buf) {
          for (const part of buf.split(/\r\n|\n|\r/)) {
            emitRaw(part);
          }
          buf = "";
        }
      });
    };

    attachLineReader(proc.stdout, "stdout", stdoutLines);
    attachLineReader(proc.stderr, "stderr", stderrLines);

    proc.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    proc.on("close", (code) => {
      clearTimeout(timer);
      const stdout = stdoutLines.join("\n");
      const stderr = stderrLines.join("\n");
      if ((code ?? 1) !== 0) {
        const errMsg = (
          stderrLines.slice(-6).join("\n") ||
          stdoutLines.slice(-6).join("\n") ||
          "sbx-rex up failed"
        ).trim();
        rejectPromise(new Error(errMsg));
        return;
      }
      resolvePromise({ stdout, stderr });
    });
  });
}

export async function destroySandboxHost(
  name: string
): Promise<{ stdout: string; stderr: string }> {
  const valid = assertValidSandboxName(name);
  const res = await execCmd([SBX_REX_BIN, "down", valid], {
    cwd: REPO_ROOT,
    timeoutMs: 60_000,
  });
  if (res.exitCode !== 0) {
    const err = (res.stderr || res.stdout || "sbx-rex down failed").trim();
    throw new Error(err);
  }
  return { stdout: res.stdout, stderr: res.stderr };
}

export async function listCodeRepos(): Promise<RepoInfo[]> {
  if (!existsSync(CODE_DIR)) return [];
  const entries = readdirSync(CODE_DIR, { withFileTypes: true });
  const repos: RepoInfo[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".")) continue;
    if (!entry.isDirectory()) continue;
    const fullPath = join(CODE_DIR, entry.name);
    if (!existsSync(join(fullPath, ".git"))) continue;
    repos.push({ name: entry.name, path: fullPath, branch: null });
  }

  repos.sort((a, b) => a.name.localeCompare(b.name));

  await Promise.all(
    repos.map(async (repo) => {
      try {
        const res = await execCmd(["git", "-C", repo.path, "rev-parse", "--abbrev-ref", "HEAD"], {
          timeoutMs: 2_000,
        });
        if (res.exitCode === 0) {
          repo.branch = res.stdout.trim() || null;
        }
      } catch {
        // ignore
      }
    })
  );

  return repos;
}

export interface DiffResult {
  isGitRepo: boolean;
  workingDir: string;
  branch: string | null;
  statusShort: string;
  commitsAheadOnly: boolean;
  commits: Array<{
    hash: string;
    subject: string;
    relativeDate: string;
    author: string;
  }>;
  diff: string;
  truncated: boolean;
  error?: string;
}

const REMOTE_DIFF_PY = `
import json, os, subprocess, sys

cwd = sys.argv[1] if len(sys.argv) > 1 and sys.argv[1] else os.path.expanduser("~/workspace")
if os.path.isdir(cwd):
    os.chdir(cwd)
actual_cwd = os.getcwd()

def run(cmd):
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    return p.returncode, p.stdout, p.stderr

rc, out, _ = run(["git", "rev-parse", "--is-inside-work-tree"])
if rc != 0 or out.strip() != "true":
    print(json.dumps({
        "isGitRepo": False,
        "workingDir": actual_cwd,
        "branch": None,
        "statusShort": "",
        "commitsAheadOnly": False,
        "commits": [],
        "diff": "",
        "truncated": False,
    }))
    sys.exit(0)

_, branch_out, _ = run(["git", "rev-parse", "--abbrev-ref", "HEAD"])
branch = branch_out.strip() or None
_, status_short, _ = run(["git", "status", "--short"])

commits = []
ahead_only = False
fmt = "%h%x1f%s%x1f%cr%x1f%an"
rc_u, log_u, _ = run(["git", "log", "--format=" + fmt, "-n", "25", "@{u}..HEAD"])
if rc_u == 0:
    ahead_only = True
    log_raw = log_u
else:
    rc_o, log_o, _ = run(["git", "log", "--format=" + fmt, "-n", "25", "origin/HEAD..HEAD"])
    if rc_o == 0:
        ahead_only = True
        log_raw = log_o
    else:
        _, log_raw, _ = run(["git", "log", "--format=" + fmt, "-n", "10"])

for line in log_raw.splitlines():
    parts = line.split("\\x1f")
    if len(parts) == 4:
        commits.append({
            "hash": parts[0],
            "subject": parts[1],
            "relativeDate": parts[2],
            "author": parts[3],
        })

rc_d, diff_out, _ = run(["git", "diff", "HEAD"])
if rc_d != 0:
    _, diff_out, _ = run(["git", "diff"])

max_len = 180000
truncated = len(diff_out) > max_len
if truncated:
    diff_out = diff_out[:max_len] + "\\n... [diff truncated at 180KB] ..."

print(json.dumps({
    "isGitRepo": True,
    "workingDir": actual_cwd,
    "branch": branch,
    "statusShort": status_short,
    "commitsAheadOnly": ahead_only,
    "commits": commits,
    "diff": diff_out,
    "truncated": truncated,
}))
`;

export async function getSandboxDiff(
  sandboxName: string,
  workingDir: string,
  env?: ExecutionEnv
): Promise<DiffResult> {
  if (env) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    let stdout = "";
    let stderr = "";
    try {
      const res = await env.exec(
        ["python3", "-c", REMOTE_DIFF_PY, workingDir],
        {
          cwd: workingDir,
          timeout: 20_000,
          onOutput: (chunk, _ctx, info) => {
            if (info.stream === "stderr") stderr += chunk;
            else stdout += chunk;
          },
        },
        withAbortSignal(controller.signal, BACKGROUND_CONTEXT)
      );
      if (res.ok && res.value.exitCode === 0 && stdout.trim()) {
        return JSON.parse(stdout) as DiffResult;
      }
      if (!res.ok) {
        // Fall through to SSH fallback if daemon connection failed
      } else {
        throw new Error((stderr || stdout || "Failed to inspect git diff").trim());
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const res = await execCmd(
    [...sshBaseArgs(sandboxName), `python3 - ${shellQuote(workingDir)}`],
    {
      stdinText: REMOTE_DIFF_PY,
      timeoutMs: 20_000,
    }
  );
  if (res.exitCode !== 0) {
    throw new Error((res.stderr || res.stdout || "Failed to inspect git diff").trim());
  }
  return JSON.parse(res.stdout) as DiffResult;
}

export async function runSandboxShell(
  sandboxName: string,
  workingDir: string,
  command: string,
  env?: ExecutionEnv
): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  if (env) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 30_000);
    let stdout = "";
    let stderr = "";
    try {
      const res = await env.exec(
        command,
        {
          cwd: workingDir,
          timeout: 30_000,
          onOutput: (chunk, _ctx, info) => {
            if (info.stream === "stderr") stderr += chunk;
            else stdout += chunk;
          },
        },
        withAbortSignal(controller.signal, BACKGROUND_CONTEXT)
      );
      if (res.ok) {
        return { exitCode: res.value.exitCode, stdout, stderr };
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const script = [
    "source /etc/sandbox-persistent.sh 2>/dev/null || true",
    `cd ${shellQuote(workingDir)} 2>/dev/null || cd "$HOME/workspace" 2>/dev/null || true`,
    command,
  ].join("\n");
  return execCmd([...sshBaseArgs(sandboxName), "bash -l"], {
    stdinText: script,
    timeoutMs: 30_000,
  });
}

export async function fetchCloneToHost(
  sandboxName: string,
  repoPath: string
): Promise<{ remote: string; repoPath: string; output: string }> {
  const valid = assertValidSandboxName(sandboxName);
  const remote = `sandbox-${valid}`;
  const resolved = resolve(repoPath);
  if (!existsSync(resolved)) {
    throw new Error(`Host repository path not found: ${resolved}`);
  }
  const res = await execCmd(["git", "-C", resolved, "fetch", remote], {
    timeoutMs: 30_000,
  });
  const combined = [res.stdout.trim(), res.stderr.trim()].filter(Boolean).join("\n");
  if (res.exitCode !== 0) {
    throw new Error(combined || `git fetch ${remote} failed`);
  }
  return {
    remote,
    repoPath: resolved,
    output: combined || `Fetched ${remote} into ${basename(resolved)}`,
  };
}

const REMOTE_READ_IMAGE_PY = `
import os, sys

working_dir = sys.argv[1]
req_path = sys.argv[2]
max_bytes = int(sys.argv[3])

if req_path.startswith("~"):
    target = os.path.expanduser(req_path)
elif os.path.isabs(req_path):
    target = req_path
else:
    base = working_dir if working_dir and os.path.isdir(working_dir) else os.path.expanduser("~/workspace")
    target = os.path.join(base, req_path)

target = os.path.realpath(target)
if not os.path.isfile(target):
    sys.stderr.write("NOT_FOUND")
    sys.exit(2)

size = os.path.getsize(target)
if size > max_bytes:
    sys.stderr.write("TOO_LARGE")
    sys.exit(3)

with open(target, "rb") as f:
    while True:
        chunk = f.read(65536)
        if not chunk:
            break
        sys.stdout.buffer.write(chunk)
`;

export function normalizeRequestedImagePath(rawPath: string): {
  cleanPath: string;
  mimeType: string;
} {
  let clean = rawPath.trim();
  if (clean.startsWith("file://")) {
    clean = clean.slice("file://".length);
  }
  if (!clean || clean.includes("\0")) {
    throw new Error("Invalid image path");
  }
  const mimeType = mimeForImagePath(clean);
  if (!mimeType) {
    throw new Error("Unsupported image file extension");
  }
  return { cleanPath: clean, mimeType };
}

export async function readSandboxImage(
  sandboxName: string,
  workingDir: string,
  rawPath: string,
  env?: ExecutionEnv
): Promise<{ bytes: Uint8Array; mimeType: string }> {
  const { cleanPath, mimeType } = normalizeRequestedImagePath(rawPath);

  if (env) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    const ctx = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
    try {
      const infoRes = await env.fileInfo(cleanPath, ctx);
      if (infoRes.ok) {
        if (infoRes.value.kind !== "file") {
          const err = new Error(`Image not found: ${cleanPath}`);
          (err as Error & { status?: number }).status = 404;
          throw err;
        }
        if (infoRes.value.size > MAX_IMAGE_BYTES) {
          const err = new Error(
            `Image exceeds ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB limit`
          );
          (err as Error & { status?: number }).status = 413;
          throw err;
        }
        const readRes = await env.readBinaryFile(cleanPath, ctx);
        if (readRes.ok) {
          return { bytes: readRes.value, mimeType };
        }
      } else if (infoRes.error.code === "not_found") {
        const err = new Error(`Image not found: ${cleanPath}`);
        (err as Error & { status?: number }).status = 404;
        throw err;
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const res = await execCmdBytes(
    [
      ...sshBaseArgs(sandboxName),
      `python3 - ${shellQuote(workingDir)} ${shellQuote(cleanPath)} ${MAX_IMAGE_BYTES}`,
    ],
    {
      stdinText: REMOTE_READ_IMAGE_PY,
      timeoutMs: 20_000,
    }
  );

  if (res.exitCode !== 0) {
    const code = Buffer.from(res.stderr).toString("utf8").trim();
    if (code === "NOT_FOUND" || res.exitCode === 2) {
      const err = new Error(`Image not found: ${cleanPath}`);
      (err as Error & { status?: number }).status = 404;
      throw err;
    }
    if (code === "TOO_LARGE" || res.exitCode === 3) {
      const err = new Error(
        `Image exceeds ${Math.round(MAX_IMAGE_BYTES / (1024 * 1024))}MB limit`
      );
      (err as Error & { status?: number }).status = 413;
      throw err;
    }
    throw new Error(code || `Failed to read image from sandbox (exit ${res.exitCode})`);
  }

  return {
    bytes: res.stdout,
    mimeType,
  };
}

export async function uploadSandboxImage(
  sandboxName: string,
  filename: string,
  bytes: Uint8Array,
  env?: ExecutionEnv
): Promise<string> {
  const rawBase = basename(filename || "image.png");
  const ext = extname(rawBase).toLowerCase() || ".png";
  const stem =
    rawBase
      .slice(0, rawBase.length - ext.length)
      .replace(/[^a-zA-Z0-9._-]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 40) || "image";
  const safeName = `${Date.now()}-${crypto.randomUUID().slice(0, 6)}-${stem}${ext}`;
  const remotePath = `/tmp/sbx-uploads/${safeName}`;

  if (env) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 20_000);
    const ctx = withAbortSignal(controller.signal, BACKGROUND_CONTEXT);
    try {
      const dirRes = await env.createDir("/tmp/sbx-uploads", { recursive: true }, ctx);
      if (dirRes.ok) {
        const writeRes = await env.writeFile(remotePath, bytes, ctx);
        if (writeRes.ok) {
          return remotePath;
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }

  const res = await execCmdBytes(
    [...sshBaseArgs(sandboxName), `mkdir -p /tmp/sbx-uploads && cat > ${shellQuote(remotePath)}`],
    {
      stdinBytes: bytes,
      timeoutMs: 20_000,
    }
  );

  if (res.exitCode !== 0) {
    const stderrText = Buffer.from(res.stderr).toString("utf8").trim();
    throw new Error(stderrText || `Failed to upload image to sandbox (exit ${res.exitCode})`);
  }
  return remotePath;
}
