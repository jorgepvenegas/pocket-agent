import { execFile } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import type { ProvidersStatus } from "./types.ts";
import { getHostUnslothToken } from "./unsloth.ts";

const execFileAsync = promisify(execFile);

const KEYCHAIN_SERVICE = "sbx-web";
const CACHE_TTL_MS = 5 * 60_000;

interface CacheEntry {
  value: string | null;
  expiresAt: number;
}

const secretCache = new Map<string, CacheEntry>();

export function defaultKeysFilePath(): string {
  return process.env.SBX_WEB_KEYS_FILE || join(homedir(), ".cache", "sbx-web", "keys.json");
}

export function clearSecretCache(name?: string): void {
  if (name) {
    secretCache.delete(name);
  } else {
    secretCache.clear();
  }
}

async function readKeychainSecret(name: string): Promise<string | null> {
  if (process.platform !== "darwin") return null;
  try {
    const { stdout } = await execFileAsync(
      "security",
      ["find-generic-password", "-s", KEYCHAIN_SERVICE, "-a", name, "-w"],
      { timeout: 3_000 }
    );
    const val = stdout.trim();
    return val || null;
  } catch {
    return null;
  }
}

function readKeysFileSecret(name: string, keysFilePath: string): string | null {
  if (!existsSync(keysFilePath)) return null;
  try {
    const raw = readFileSync(keysFilePath, "utf8");
    const parsed = JSON.parse(raw) as Record<string, unknown>;
    if (parsed && typeof parsed === "object" && typeof parsed[name] === "string") {
      const val = parsed[name].trim();
      return val || null;
    }
  } catch {
    // ignore malformed keys file
  }
  return null;
}

export interface GetHostSecretOptions {
  forceRefresh?: boolean;
  skipKeychain?: boolean;
  keysFilePath?: string;
}

/**
 * Resolves a host-side secret in priority order:
 * 1. process.env[name]
 * 2. macOS Keychain (service: "sbx-web", account: name)
 * 3. ~/.cache/sbx-web/keys.json (mode 0600 fallback)
 */
export async function getHostSecret(
  name: string,
  opts?: GetHostSecretOptions
): Promise<string | null> {
  const envVal = process.env[name]?.trim();
  if (envVal) return envVal;

  const now = Date.now();
  const useDefaultKeysPath = !opts?.keysFilePath;
  if (!opts?.forceRefresh && useDefaultKeysPath && !opts?.skipKeychain) {
    const cached = secretCache.get(name);
    if (cached && cached.expiresAt > now) {
      return cached.value;
    }
  }

  let resolved: string | null = null;
  if (!opts?.skipKeychain) {
    resolved = await readKeychainSecret(name);
  }
  if (!resolved) {
    resolved = readKeysFileSecret(name, opts?.keysFilePath ?? defaultKeysFilePath());
  }

  if (useDefaultKeysPath && !opts?.skipKeychain) {
    secretCache.set(name, { value: resolved, expiresAt: now + CACHE_TTL_MS });
  }
  return resolved;
}

export async function listConfiguredProviders(opts?: {
  skipKeychain?: boolean;
  keysFilePath?: string;
  unslothAvailable?: boolean;
}): Promise<ProvidersStatus> {
  const deepseekKey = await getHostSecret("DEEPSEEK_API_KEY", {
    skipKeychain: opts?.skipKeychain,
    keysFilePath: opts?.keysFilePath,
  });
  let unsloth = opts?.unslothAvailable;
  if (unsloth === undefined) {
    const tok = await getHostUnslothToken();
    unsloth = Boolean(tok);
  }
  return {
    deepseek: Boolean(deepseekKey),
    unsloth: Boolean(unsloth),
  };
}
