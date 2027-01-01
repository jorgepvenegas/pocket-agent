import { readFileSync } from "node:fs";
import {
  Connection,
  packagedDaemon,
  RemoteExecutionEnv,
  type RemotePlatform,
} from "@earendil-works/pi-env";
import { assertValidSandboxName, execCmd, execCmdBytes, shellQuote } from "./sbx.ts";

export interface SandboxEnvPoolOptions {
  onLog?: (sandboxName: string, text: string) => void;
}

const BAKED_DAEMON_PATH = "/usr/local/bin/pi-env";
const FALLBACK_DAEMON_REL = ".local/share/pi/tools/pi-env";

function sshCommonArgs(sandboxName: string): string[] {
  return [
    "ssh",
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "ConnectTimeout=10",
    "-o",
    "ServerAliveInterval=15",
    "-o",
    "ServerAliveCountMax=3",
    `${sandboxName}.sbx`,
  ];
}

function mapUnameArch(raw: string): RemotePlatform["arch"] {
  const arch = raw.trim().toLowerCase();
  if (arch === "aarch64" || arch === "arm64") return "arm64";
  if (arch === "x86_64" || arch === "amd64" || arch === "x64") return "x64";
  throw new Error(`Unsupported remote Linux architecture for pi-env: ${raw.trim() || "unknown"}`);
}

async function resolveRemoteDaemonCommand(
  sandboxName: string,
  signal: AbortSignal,
  onLog?: (text: string) => void
): Promise<readonly string[]> {
  const ssh = sshCommonArgs(sandboxName);

  // Probe whether pi-env is pre-baked in /usr/local/bin/pi-env, already deployed to ~/.local/share/pi/tools/pi-env,
  // or needs automatic one-time upload for a pre-migration sandbox.
  const probeScript = [
    `if [ -x ${BAKED_DAEMON_PATH} ]; then echo BAKED;`,
    `elif [ -x "$HOME/${FALLBACK_DAEMON_REL}" ]; then echo LOCAL;`,
    `else uname -m; fi`,
  ].join(" ");

  const probe = await execCmd([...ssh, probeScript], {
    timeoutMs: 15_000,
    signal,
  });
  if (probe.exitCode !== 0) {
    const detail = (probe.stderr || probe.stdout || `ssh exited with code ${probe.exitCode}`).trim();
    throw new Error(`Failed to reach sandbox '${sandboxName}' over SSH: ${detail}`);
  }

  const probeOut = probe.stdout.trim().split(/\r?\n/).pop()?.trim() ?? "";
  let daemonPath: string;

  if (probeOut === "BAKED") {
    daemonPath = BAKED_DAEMON_PATH;
  } else if (probeOut === "LOCAL") {
    daemonPath = `"$HOME/${FALLBACK_DAEMON_REL}"`;
  } else {
    const arch = mapUnameArch(probeOut);
    const localBinaryPath = packagedDaemon({ platform: "linux", arch });
    const bytes = new Uint8Array(readFileSync(localBinaryPath));
    onLog?.(`Deploying pi-env (${arch}) into ${sandboxName}:~/${FALLBACK_DAEMON_REL}...\n`);

    const remoteInstallCmd = [
      `mkdir -p "$HOME/.local/share/pi/tools"`,
      `tmp="$HOME/${FALLBACK_DAEMON_REL}.tmp.$$"`,
      `cat > "$tmp"`,
      `chmod 0755 "$tmp"`,
      `mv -f "$tmp" "$HOME/${FALLBACK_DAEMON_REL}"`,
    ].join(" && ");

    const upload = await execCmdBytes([...ssh, remoteInstallCmd], {
      stdinBytes: bytes,
      timeoutMs: 60_000,
      signal,
    });
    if (upload.exitCode !== 0) {
      const errText = Buffer.from(upload.stderr).toString("utf8").trim();
      throw new Error(
        `Failed to deploy pi-env binary to sandbox '${sandboxName}': ${errText || `exit ${upload.exitCode}`}`
      );
    }
    daemonPath = `"$HOME/${FALLBACK_DAEMON_REL}"`;
  }

  // Source /etc/sandbox-persistent.sh before exec'ing pi-env so tools (bash, pi-web-access-mcp)
  // inherit GH_TOKEN, HTTPS_PROXY, SSL_CERT_FILE, NODE_EXTRA_CA_CERTS, etc.
  // Connection appends ["serve", "--token", "<hex>"] to this argv array.
  const remoteLauncher = `bash -lc ${shellQuote(
    `source /etc/sandbox-persistent.sh 2>/dev/null || true; exec ${daemonPath} "$@"`
  )} --`;

  return [...ssh, remoteLauncher];
}

export class SandboxEnvPool {
  private readonly connections = new Map<string, Connection>();
  private readonly closeHooks = new Map<string, Set<() => void | Promise<void>>>();
  private readonly onLog?: (sandboxName: string, text: string) => void;

  constructor(opts?: SandboxEnvPoolOptions) {
    this.onLog = opts?.onLog;
  }

  getConnection(sandboxName: string): Connection {
    const valid = assertValidSandboxName(sandboxName);
    let conn = this.connections.get(valid);
    if (!conn) {
      conn = new Connection({
        command: (signal) =>
          resolveRemoteDaemonCommand(valid, signal, (msg) => this.onLog?.(valid, msg)),
        onLog: (text) => this.onLog?.(valid, text),
      });
      this.connections.set(valid, conn);
    }
    return conn;
  }

  hasConnection(sandboxName: string): boolean {
    return this.connections.has(sandboxName);
  }

  getEnv(sandboxName: string, cwd = "/home/agent/workspace"): RemoteExecutionEnv {
    const valid = assertValidSandboxName(sandboxName);
    const connection = this.getConnection(valid);
    return new RemoteExecutionEnv({
      connection,
      id: `sbx:${valid}`,
      cwd: cwd || "/home/agent/workspace",
    });
  }

  onSandboxClose(sandboxName: string, fn: () => void | Promise<void>): () => void {
    const valid = assertValidSandboxName(sandboxName);
    let hooks = this.closeHooks.get(valid);
    if (!hooks) {
      hooks = new Set();
      this.closeHooks.set(valid, hooks);
    }
    hooks.add(fn);
    return () => {
      hooks?.delete(fn);
      if (hooks && hooks.size === 0) {
        this.closeHooks.delete(valid);
      }
    };
  }

  async closeSandbox(sandboxName: string): Promise<void> {
    const hooks = this.closeHooks.get(sandboxName);
    this.closeHooks.delete(sandboxName);
    if (hooks) {
      await Promise.allSettled([...hooks].map((fn) => Promise.resolve(fn())));
    }
    const conn = this.connections.get(sandboxName);
    this.connections.delete(sandboxName);
    if (conn) {
      await conn.close().catch(() => {});
    }
  }

  async closeAll(): Promise<void> {
    const names = new Set([...this.connections.keys(), ...this.closeHooks.keys()]);
    await Promise.allSettled([...names].map((name) => this.closeSandbox(name)));
  }
}
