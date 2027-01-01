import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { defineDoc, defineExtension, section, type Extension } from "@earendil-works/pi-durable";
import { DEFAULT_KITS_DIR, REPO_ROOT } from "../profiles.ts";

export type SbxSessionKind = "user" | "subagent" | "worker";

export type SbxSessionState = {
  sandboxName: string;
  profile: string | null;
  title: string | null;
  createdAt: number;
  parentConversationId?: number | null;
  kind?: SbxSessionKind;
  workerName?: string | null;
  depth?: number;
};

export const SbxSessionDoc = defineDoc<SbxSessionState>({
  kind: "sbx.session",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({
    sandboxName: "",
    profile: null,
    title: null,
    createdAt: 0,
    parentConversationId: null,
    kind: "user",
    workerName: null,
    depth: 0,
  }),
  checkpointWhen: () => true,
});

const MAX_WORKSPACE_AGENTS_MD_CHARS = 32_000;

/**
 * Extracts the YAML block scalar `content: |` under `agent-context` from agents.yaml or kits/<id>/<id>.yaml.
 */
export function extractAgentContextFromYaml(yamlText: string): string | null {
  const lines = yamlText.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(\s*)content:\s*\|[-+]?\s*$/);
    if (!match) continue;
    const baseIndent = match[1].length;
    const blockLines: string[] = [];
    let contentIndent: number | null = null;

    for (let j = i + 1; j < lines.length; j++) {
      const line = lines[j];
      if (!line.trim()) {
        blockLines.push("");
        continue;
      }
      const indentMatch = line.match(/^(\s*)/);
      const indent = indentMatch ? indentMatch[1].length : 0;
      if (indent <= baseIndent) {
        break;
      }
      if (contentIndent === null) {
        contentIndent = indent;
      }
      blockLines.push(line.slice(Math.min(contentIndent, indent)));
    }

    const joined = blockLines.join("\n").trim();
    if (joined) return joined;
  }
  return null;
}

export interface ProfileSkillMeta {
  id: string;
  name: string;
  description: string;
  sandboxPath: string;
}

function parseSkillFrontmatter(markdown: string, fallbackName: string): {
  name: string;
  description: string;
} {
  const fmMatch = markdown.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!fmMatch) {
    return { name: fallbackName, description: "" };
  }
  let name = fallbackName;
  let description = "";
  for (const line of fmMatch[1].split(/\r?\n/)) {
    const m = line.match(/^([a-zA-Z0-9_-]+):\s*(.+?)\s*$/);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].replace(/^['"]|['"]$/g, "").trim();
    if (key === "name" && val) name = val;
    else if (key === "description" && val) description = val;
  }
  return { name, description };
}

export function loadProfileSkills(
  profile: string,
  kitsDir: string = DEFAULT_KITS_DIR
): ProfileSkillMeta[] {
  const skillsDir = join(kitsDir, profile, "skills");
  if (!existsSync(skillsDir)) return [];
  const entries = readdirSync(skillsDir, { withFileTypes: true });
  const skills: ProfileSkillMeta[] = [];

  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const skillFile = join(skillsDir, entry.name, "SKILL.md");
    if (!existsSync(skillFile)) continue;
    try {
      const content = readFileSync(skillFile, "utf8");
      const meta = parseSkillFrontmatter(content, entry.name);
      skills.push({
        id: entry.name,
        name: meta.name,
        description: meta.description,
        sandboxPath: `/usr/local/share/sbx-profiles/${profile}/skills/${entry.name}/SKILL.md`,
      });
    } catch {
      // skip unreadable skill file
    }
  }

  skills.sort((a, b) => a.name.localeCompare(b.name));
  return skills;
}

export interface CreateSbxContextExtensionOptions {
  repoRoot?: string;
  kitsDir?: string;
}

export function createSbxContextExtension(
  opts?: CreateSbxContextExtensionOptions
): Extension {
  const repoRoot = opts?.repoRoot ?? REPO_ROOT;
  const kitsDir = opts?.kitsDir ?? join(repoRoot, "kits");

  // Cache host-side YAML/skill reads in memory
  let baseContextCache: string | null | undefined;
  const profileRoleCache = new Map<string, string | null>();
  const profileSkillsCache = new Map<string, ProfileSkillMeta[]>();

  const getBaseContext = (): string | null => {
    if (baseContextCache !== undefined) return baseContextCache;
    const agentsYamlPath = join(repoRoot, "agents", "agents.yaml");
    if (!existsSync(agentsYamlPath)) {
      baseContextCache = null;
      return null;
    }
    try {
      baseContextCache = extractAgentContextFromYaml(readFileSync(agentsYamlPath, "utf8"));
    } catch {
      baseContextCache = null;
    }
    return baseContextCache;
  };

  const getProfileRole = (profile: string): string | null => {
    if (profileRoleCache.has(profile)) {
      return profileRoleCache.get(profile) ?? null;
    }
    const yamlPath = join(kitsDir, profile, `${profile}.yaml`);
    if (!existsSync(yamlPath)) {
      profileRoleCache.set(profile, null);
      return null;
    }
    let parsed: string | null = null;
    try {
      parsed = extractAgentContextFromYaml(readFileSync(yamlPath, "utf8"));
    } catch {
      parsed = null;
    }
    profileRoleCache.set(profile, parsed);
    return parsed;
  };

  const getProfileSkills = (profile: string): ProfileSkillMeta[] => {
    let cached = profileSkillsCache.get(profile);
    if (!cached) {
      cached = loadProfileSkills(profile, kitsDir);
      profileSkillsCache.set(profile, cached);
    }
    return cached;
  };

  return defineExtension({
    name: "sbx-context",
    sections: [
      section("sandbox-base", async (input, context) => {
        const session = await input.read.snapshot(SbxSessionDoc, input.conversationId, context);
        const base = getBaseContext();
        const lines: string[] = [];
        if (session?.sandboxName) {
          lines.push(`Active Sandbox: ${session.sandboxName}`);
        }
        const cwd = input.agent.cwd || "/home/agent/workspace";
        lines.push(`Working Directory: ${cwd}`);
        lines.push(
          "Web Preview Tip: When starting a local web server for the user to inspect from their phone or browser, bind to `0.0.0.0` (e.g., `--bind 0.0.0.0` or `--host 0.0.0.0`) and share the URL as `http://localhost:<port>/` — the web UI automatically proxies `localhost:<port>` links to the user's device."
        );
        if (base) {
          lines.push("", base);
        }
        return lines.join("\n");
      }),

      section("profile-role", async (input, context) => {
        const session = await input.read.snapshot(SbxSessionDoc, input.conversationId, context);
        if (!session?.profile) return undefined;
        return getProfileRole(session.profile) ?? undefined;
      }),

      section("profile-skills", async (input, context) => {
        const session = await input.read.snapshot(SbxSessionDoc, input.conversationId, context);
        if (!session?.profile) return undefined;
        const skills = getProfileSkills(session.profile);
        if (skills.length === 0) return undefined;

        const lines = [
          "The following specialized skills are available inside this sandbox. Use `read` on a skill's `SKILL.md` when a task matches its description:",
          "",
        ];
        for (const skill of skills) {
          lines.push(
            `- **${skill.name}** (\`${skill.sandboxPath}\`): ${skill.description || "Specialized workflow instructions."}`
          );
        }
        return lines.join("\n");
      }),

      section("workspace-agents-md", async (input, context) => {
        if (!input.env) return undefined;
        const res = await input.env.readTextFile("AGENTS.md", context);
        if (!res.ok) return undefined;
        const text = res.value.trim();
        if (!text) return undefined;
        if (text.length > MAX_WORKSPACE_AGENTS_MD_CHARS) {
          return `${text.slice(0, MAX_WORKSPACE_AGENTS_MD_CHARS)}\n\n[AGENTS.md truncated at ${MAX_WORKSPACE_AGENTS_MD_CHARS} characters]`;
        }
        return text;
      }),
    ],
  });
}
