import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ProfileWorkspaceMode, SandboxProfile } from "./types.ts";

export const REPO_ROOT = resolve(import.meta.dirname, "../..");
export const DEFAULT_KITS_DIR = join(REPO_ROOT, "kits");

const PROFILE_ID_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const VALID_WORKSPACE_MODES = new Set<ProfileWorkspaceMode>([
  "clone",
  "readonly",
  "mount",
  "none",
]);

function normalizeProfile(raw: Record<string, unknown>, dirName: string): SandboxProfile | null {
  const id = typeof raw.id === "string" ? raw.id.trim() : dirName;
  if (!id || !PROFILE_ID_RE.test(id)) return null;

  const label = typeof raw.label === "string" && raw.label.trim() ? raw.label.trim() : id;
  const shortLabel =
    typeof raw.shortLabel === "string" && raw.shortLabel.trim() ? raw.shortLabel.trim() : label;
  const description = typeof raw.description === "string" ? raw.description.trim() : "";
  const defaultModel =
    typeof raw.defaultModel === "string" && raw.defaultModel.trim()
      ? raw.defaultModel.trim()
      : null;
  const rawWsMode =
    typeof raw.workspaceMode === "string" ? (raw.workspaceMode.trim() as ProfileWorkspaceMode) : "clone";
  const workspaceMode: ProfileWorkspaceMode = VALID_WORKSPACE_MODES.has(rawWsMode)
    ? rawWsMode
    : "clone";
  const defaultWorkspace = raw.defaultWorkspace === "repo" ? "repo" : "empty";
  const namePrefix =
    typeof raw.namePrefix === "string" && PROFILE_ID_RE.test(raw.namePrefix.trim())
      ? raw.namePrefix.trim()
      : id;
  const syncGit = raw.syncGit !== false;
  const order = typeof raw.order === "number" && Number.isFinite(raw.order) ? raw.order : 999;

  return {
    id,
    label,
    shortLabel,
    description,
    defaultModel,
    workspaceMode,
    defaultWorkspace,
    namePrefix,
    syncGit,
    order,
  };
}

export function listProfiles(kitsDir: string = DEFAULT_KITS_DIR): SandboxProfile[] {
  if (!existsSync(kitsDir)) return [];
  const entries = readdirSync(kitsDir, { withFileTypes: true });
  const profiles: SandboxProfile[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const dirPath = join(kitsDir, entry.name);
    const metaPath = join(dirPath, "profile.json");
    const kitYamlPath = join(dirPath, `${entry.name}.yaml`);
    if (!existsSync(metaPath) || !existsSync(kitYamlPath)) continue;

    try {
      const parsed = JSON.parse(readFileSync(metaPath, "utf8")) as Record<string, unknown>;
      const profile = normalizeProfile(parsed, entry.name);
      if (profile && profile.id === entry.name) {
        profiles.push(profile);
      }
    } catch {
      // Skip malformed profile metadata
    }
  }

  profiles.sort((a, b) => a.order - b.order || a.id.localeCompare(b.id));
  return profiles;
}

export function getProfile(
  id: string | null | undefined,
  kitsDir: string = DEFAULT_KITS_DIR
): SandboxProfile | null {
  if (!id || typeof id !== "string") return null;
  const trimmed = id.trim();
  if (!PROFILE_ID_RE.test(trimmed)) return null;
  return listProfiles(kitsDir).find((p) => p.id === trimmed) ?? null;
}

export function assertValidProfile(
  raw: unknown,
  kitsDir: string = DEFAULT_KITS_DIR
): SandboxProfile | null {
  if (raw === undefined || raw === null || raw === "") {
    return null;
  }
  if (typeof raw !== "string") {
    throw new Error("Invalid profile value");
  }
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const found = getProfile(trimmed, kitsDir);
  if (!found) {
    const valid = listProfiles(kitsDir).map((p) => p.id);
    throw new Error(
      `Unknown profile '${trimmed}'.${valid.length ? ` Available: ${valid.join(", ")}` : ""}`
    );
  }
  return found;
}
