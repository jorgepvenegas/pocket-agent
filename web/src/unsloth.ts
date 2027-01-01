import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { shellQuote } from "./adapters/types.ts";
import { execCmd, sshBaseArgs } from "./sbx.ts";

export const UNSLOTH_PROVIDER = "unsloth";
export const UNSLOTH_HOST_URL = (
  process.env.SBX_UNSLOTH_HOST_URL || "http://127.0.0.1:8888"
).replace(/\/+$/, "");
export const UNSLOTH_SANDBOX_URL = (
  process.env.SBX_UNSLOTH_SANDBOX_URL || "http://host.docker.internal:8888"
).replace(/\/+$/, "");

const UNSLOTH_KEY_FILE = join(homedir(), ".cache", "sbx-rex", "unsloth.key");
const UNSLOTH_STUDIO_PY = join(
  homedir(),
  ".unsloth",
  "studio",
  "unsloth_studio",
  "bin",
  "python"
);

export interface UnslothModelConfigInput {
  id: string;
  displayName?: string;
  vision?: boolean;
  reasoning?: boolean;
  contextWindow?: number;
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

export interface UnslothModelsResult {
  available: boolean;
  models: UnslothModelInfo[];
  error?: string;
}

export function isUnslothModel(model?: string | null): boolean {
  return typeof model === "string" && model.trim().startsWith(`${UNSLOTH_PROVIDER}/`);
}

export function extractUnslothModelId(model: string): string {
  const trimmed = model.trim();
  const prefix = `${UNSLOTH_PROVIDER}/`;
  return trimmed.startsWith(prefix) ? trimmed.slice(prefix.length) : trimmed;
}

export function formatUnslothSpec(modelId: string): string {
  const trimmed = modelId.trim();
  return `${UNSLOTH_PROVIDER}/${trimmed}`;
}

export function buildPiModelsConfig(
  existingJson: string | null,
  models: UnslothModelConfigInput[],
  sandboxBaseUrl: string = UNSLOTH_SANDBOX_URL
): string {
  let cfg: Record<string, unknown> = {};
  if (existingJson && existingJson.trim()) {
    try {
      const parsed = JSON.parse(existingJson);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        cfg = parsed as Record<string, unknown>;
      }
    } catch {
      cfg = {};
    }
  }

  if (typeof cfg.$schema !== "string") {
    cfg.$schema = "https://pi.dev/schemas/models.schema.json";
  }

  const providers =
    cfg.providers && typeof cfg.providers === "object" && !Array.isArray(cfg.providers)
      ? { ...(cfg.providers as Record<string, unknown>) }
      : {};

  providers[UNSLOTH_PROVIDER] = {
    name: "Unsloth Studio",
    baseUrl: `${sandboxBaseUrl.replace(/\/+$/, "")}/v1`,
    api: "openai-completions",
    apiKey: "$UNSLOTH_API_KEY",
    models: models.map((m) => ({
      id: m.id,
      name: m.displayName || m.id.split("/").pop() || m.id,
      reasoning: m.reasoning !== false,
      input: m.vision === false ? ["text"] : ["text", "image"],
      contextWindow:
        typeof m.contextWindow === "number" && m.contextWindow > 0
          ? m.contextWindow
          : 131072,
      maxTokens: 32768,
      cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    })),
  };

  cfg.providers = providers;
  return `${JSON.stringify(cfg, null, 2)}\n`;
}

export function buildOmpModelsConfig(
  existingYaml: string | null,
  models: UnslothModelConfigInput[],
  sandboxBaseUrl: string = UNSLOTH_SANDBOX_URL
): string {
  const baseV1 = `${sandboxBaseUrl.replace(/\/+$/, "")}/v1`;
  const lines = [
    `  ${UNSLOTH_PROVIDER}:`,
    `    baseUrl: ${JSON.stringify(baseV1)}`,
    "    api: openai-completions",
    "    apiKey: UNSLOTH_API_KEY",
    "    authHeader: true",
    "    models:",
  ];

  for (const m of models) {
    const name = m.displayName || m.id.split("/").pop() || m.id;
    const reasoning = m.reasoning !== false;
    const contextWindow =
      typeof m.contextWindow === "number" && m.contextWindow > 0
        ? m.contextWindow
        : 131072;
    const inputList = m.vision === false ? ["text"] : ["text", "image"];
    lines.push(
      `      - id: ${JSON.stringify(m.id)}`,
      `        name: ${JSON.stringify(name)}`,
      `        reasoning: ${reasoning ? "true" : "false"}`,
      `        input: [${inputList.join(", ")}]`,
      `        contextWindow: ${contextWindow}`,
      "        maxTokens: 32768",
      "        cost:",
      "          input: 0",
      "          output: 0",
      "          cacheRead: 0",
      "          cacheWrite: 0"
    );
  }

  const block = `${lines.join("\n")}\n`;
  const existing = existingYaml ?? "";

  if (!existing.trim()) {
    return `providers:\n${block}`;
  }

  if (/^providers:\s*$/m.test(existing)) {
    const blockRe = new RegExp(`^  ${UNSLOTH_PROVIDER}:\\n(?:(?:    .*|[ \\t]*)\\n)*`, "m");
    if (blockRe.test(existing)) {
      return existing.replace(blockRe, block);
    }
    const sep = existing.endsWith("\n") ? "" : "\n";
    return `${existing}${sep}${block}`;
  }

  const sep = existing.endsWith("\n") ? "" : "\n";
  return `${existing}${sep}providers:\n${block}`;
}

let cachedPythonToken: { value: string; expiresAt: number } | null = null;

export async function getHostUnslothToken(opts?: {
  forceRefresh?: boolean;
}): Promise<string | null> {
  const envKey = process.env.UNSLOTH_API_KEY?.trim();
  if (envKey) return envKey;

  if (!opts?.forceRefresh && existsSync(UNSLOTH_KEY_FILE)) {
    try {
      const fileKey = readFileSync(UNSLOTH_KEY_FILE, "utf8").trim();
      if (fileKey) return fileKey;
    } catch {
      // fall through
    }
  }

  if (!opts?.forceRefresh && cachedPythonToken && cachedPythonToken.expiresAt > Date.now()) {
    return cachedPythonToken.value;
  }

  if (existsSync(UNSLOTH_STUDIO_PY)) {
    const res = await execCmd(
      [
        UNSLOTH_STUDIO_PY,
        "-c",
        "from unsloth_cli.commands.start import _studio_token; print(_studio_token() or '')",
      ],
      { timeoutMs: 5_000 }
    );
    const tok = res.exitCode === 0 ? res.stdout.trim() : "";
    if (tok) {
      cachedPythonToken = { value: tok, expiresAt: Date.now() + 5 * 60_000 };
      return tok;
    }
  }

  return null;
}

export async function listUnslothModels(opts?: {
  hostBaseUrl?: string;
  fetchImpl?: typeof fetch;
  token?: string | null;
}): Promise<UnslothModelsResult> {
  const baseUrl = (opts?.hostBaseUrl || UNSLOTH_HOST_URL).replace(/\/+$/, "");
  const fetchFn = opts?.fetchImpl || fetch;
  const token = opts?.token !== undefined ? opts.token : await getHostUnslothToken();

  const headers: Record<string, string> = {};
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 3_500);
  try {
    const res = await fetchFn(`${baseUrl}/v1/models`, {
      method: "GET",
      headers,
      signal: controller.signal,
    });
    if (!res.ok) {
      return {
        available: false,
        models: [],
        error:
          res.status === 401
            ? "Unsloth Studio requires authentication (run ./sbx-rex setup-unsloth)"
            : `Unsloth Studio returned HTTP ${res.status}`,
      };
    }

    const body = (await res.json()) as {
      data?: Array<{
        id?: string;
        display_name?: string;
        loaded?: boolean;
        context_length?: number;
        capabilities?: {
          vision?: boolean;
          reasoning?: boolean;
        };
        status?: { value?: string };
      }>;
    };
    const items = Array.isArray(body.data) ? body.data : [];
    const models: UnslothModelInfo[] = [];
    for (const item of items) {
      if (typeof item.id !== "string" || !item.id.trim()) continue;
      const id = item.id.trim();
      const loaded = item.loaded === true || item.status?.value === "loaded";
      const vision = item.capabilities?.vision !== false;
      const reasoning = item.capabilities?.reasoning !== false;
      const contextWindow =
        typeof item.context_length === "number" && item.context_length > 0
          ? item.context_length
          : 131072;
      models.push({
        id,
        spec: formatUnslothSpec(id),
        displayName:
          typeof item.display_name === "string" && item.display_name.trim()
            ? item.display_name.trim()
            : id.split("/").pop() || id,
        loaded,
        status: item.status?.value || (loaded ? "loaded" : "unloaded"),
        vision,
        reasoning,
        contextWindow,
      });
    }

    return { available: true, models };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return {
      available: false,
      models: [],
      error: `Unsloth Studio unavailable: ${msg}`,
    };
  } finally {
    clearTimeout(timer);
  }
}

export async function ensureUnslothModelLoaded(
  modelId: string,
  opts?: {
    signal?: AbortSignal;
    onStatus?: (message: string) => void;
    hostBaseUrl?: string;
    fetchImpl?: typeof fetch;
    token?: string | null;
  }
): Promise<{ alreadyLoaded: boolean; models: UnslothModelInfo[] }> {
  const baseUrl = (opts?.hostBaseUrl || UNSLOTH_HOST_URL).replace(/\/+$/, "");
  const fetchFn = opts?.fetchImpl || fetch;
  const token = opts?.token !== undefined ? opts.token : await getHostUnslothToken();

  const initial = await listUnslothModels({ hostBaseUrl: baseUrl, fetchImpl: fetchFn, token });
  if (!initial.available) {
    throw new Error(
      initial.error ||
        `Unsloth Studio is not reachable at ${baseUrl}. Start Unsloth Studio on your MacBook first.`
    );
  }

  const existing = initial.models.find((m) => m.id === modelId);
  if (existing?.loaded) {
    return { alreadyLoaded: true, models: initial.models };
  }

  const displayName = existing?.displayName || modelId.split("/").pop() || modelId;
  opts?.onStatus?.(`Loading ${displayName} in Unsloth Studio…`);

  const headers: Record<string, string> = {
    "Content-Type": "application/json",
  };
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  const res = await fetchFn(`${baseUrl}/api/inference/load`, {
    method: "POST",
    headers,
    body: JSON.stringify({
      model_path: modelId,
      use_saved_settings: true,
    }),
    signal: opts?.signal,
  });

  const rawText = (await res.text()).trim();
  if (!res.ok) {
    let detail = rawText || `HTTP ${res.status}`;
    try {
      const parsed = JSON.parse(rawText) as {
        detail?: string;
        error?: string | { message?: string };
        message?: string;
      };
      if (typeof parsed.detail === "string") detail = parsed.detail;
      else if (typeof parsed.message === "string") detail = parsed.message;
      else if (typeof parsed.error === "string") detail = parsed.error;
      else if (parsed.error && typeof parsed.error === "object" && parsed.error.message) {
        detail = parsed.error.message;
      }
    } catch {
      // keep rawText
    }
    throw new Error(`Failed to load Unsloth model '${modelId}': ${detail}`);
  }

  // Unsloth pads streaming keepalives with whitespace before the final JSON body.
  if (rawText) {
    try {
      const parsed = JSON.parse(rawText) as { error?: string; status?: string };
      if (parsed.error) {
        throw new Error(`Unsloth load error: ${parsed.error}`);
      }
    } catch (err) {
      if (err instanceof Error && err.message.startsWith("Unsloth load error:")) {
        throw err;
      }
    }
  }

  const updated = await listUnslothModels({ hostBaseUrl: baseUrl, fetchImpl: fetchFn, token });
  const models = updated.available && updated.models.length > 0 ? updated.models : initial.models;
  return { alreadyLoaded: false, models };
}

async function lookupUnslothPlaceholder(): Promise<string> {
  const res = await execCmd(["sbx", "secret", "ls"], { timeoutMs: 5_000 });
  if (res.exitCode !== 0) return "";
  for (const line of res.stdout.split("\n")) {
    const tokens = line.trim().split(/\s+/);
    const idx = tokens.indexOf("UNSLOTH_API_KEY");
    if (idx !== -1 && tokens[idx + 1]) {
      return tokens[idx + 1];
    }
  }
  return "";
}

const REMOTE_SYNC_PY = `
import json, os, re, shlex, sys

sandbox_base = sys.argv[1].rstrip("/")
placeholder = sys.argv[2]
models = json.loads(sys.argv[3])
base_v1 = f"{sandbox_base}/v1"

if placeholder:
    env_path = "/etc/sandbox-persistent.sh"
    try:
        existing_env = open(env_path, "r", encoding="utf-8").read() if os.path.exists(env_path) else ""
        if "export UNSLOTH_API_KEY=" not in existing_env:
            sep = "" if (not existing_env or existing_env.endswith("\\n")) else "\\n"
            with open(env_path, "a", encoding="utf-8") as f:
                f.write(f"{sep}export UNSLOTH_API_KEY={shlex.quote(placeholder)}\\n")
    except OSError:
        pass

if not models:
    sys.exit(0)

pi_path = os.path.expanduser("~/.pi/agent/models.json")
os.makedirs(os.path.dirname(pi_path), exist_ok=True)
pi_cfg = {}
if os.path.exists(pi_path):
    try:
        parsed = json.load(open(pi_path, "r", encoding="utf-8"))
        if isinstance(parsed, dict):
            pi_cfg = parsed
    except Exception:
        pi_cfg = {}

pi_cfg.setdefault("$schema", "https://pi.dev/schemas/models.schema.json")
providers = pi_cfg.setdefault("providers", {})
if not isinstance(providers, dict):
    providers = {}
    pi_cfg["providers"] = providers

providers["unsloth"] = {
    "name": "Unsloth Studio",
    "baseUrl": base_v1,
    "api": "openai-completions",
    "apiKey": "$UNSLOTH_API_KEY",
    "models": [
        {
            "id": m["id"],
            "name": m.get("displayName") or m["id"].split("/")[-1],
            "reasoning": m.get("reasoning") is not False,
            "input": ["text"] if m.get("vision") is False else ["text", "image"],
            "contextWindow": int(m["contextWindow"]) if isinstance(m.get("contextWindow"), (int, float)) and m["contextWindow"] > 0 else 131072,
            "maxTokens": 32768,
            "cost": {"input": 0, "output": 0, "cacheRead": 0, "cacheWrite": 0},
        }
        for m in models
    ],
}
with open(pi_path, "w", encoding="utf-8") as f:
    json.dump(pi_cfg, f, indent=2)
    f.write("\\n")

omp_path = os.path.expanduser("~/.omp/agent/models.yml")
os.makedirs(os.path.dirname(omp_path), exist_ok=True)

block_lines = [
    "  unsloth:",
    f"    baseUrl: {json.dumps(base_v1)}",
    "    api: openai-completions",
    "    apiKey: UNSLOTH_API_KEY",
    "    authHeader: true",
    "    models:",
]
for m in models:
    name = m.get("displayName") or m["id"].split("/")[-1]
    reasoning = "true" if m.get("reasoning") is not False else "false"
    input_yaml = "[text]" if m.get("vision") is False else "[text, image]"
    ctx = int(m["contextWindow"]) if isinstance(m.get("contextWindow"), (int, float)) and m["contextWindow"] > 0 else 131072
    block_lines.extend([
        f"      - id: {json.dumps(m['id'])}",
        f"        name: {json.dumps(name)}",
        f"        reasoning: {reasoning}",
        f"        input: {input_yaml}",
        f"        contextWindow: {ctx}",
        "        maxTokens: 32768",
        "        cost:",
        "          input: 0",
        "          output: 0",
        "          cacheRead: 0",
        "          cacheWrite: 0",
    ])
unsloth_block = "\\n".join(block_lines) + "\\n"

existing_yaml = open(omp_path, "r", encoding="utf-8").read() if os.path.exists(omp_path) else ""
if not existing_yaml.strip():
    new_yaml = "providers:\\n" + unsloth_block
elif re.search(r"(?m)^providers:\\s*$", existing_yaml):
    pattern = re.compile(r"(?m)^  unsloth:\\n(?:(?:    .*|[ \\t]*)\\n)*")
    if pattern.search(existing_yaml):
        new_yaml = pattern.sub(unsloth_block, existing_yaml, count=1)
    else:
        sep = "" if existing_yaml.endswith("\\n") else "\\n"
        new_yaml = existing_yaml + sep + unsloth_block
else:
    sep = "" if existing_yaml.endswith("\\n") else "\\n"
    new_yaml = existing_yaml + sep + "providers:\\n" + unsloth_block

with open(omp_path, "w", encoding="utf-8") as f:
    f.write(new_yaml)
`;

export async function syncUnslothToSandbox(
  sandboxName: string,
  models: UnslothModelConfigInput[]
): Promise<void> {
  const placeholder = await lookupUnslothPlaceholder();
  const payload = JSON.stringify(
    models.map((m) => ({
      id: m.id,
      displayName: m.displayName || m.id.split("/").pop() || m.id,
      vision: m.vision !== false,
      reasoning: m.reasoning !== false,
      contextWindow:
        typeof m.contextWindow === "number" && m.contextWindow > 0
          ? m.contextWindow
          : 131072,
    }))
  );
  const res = await execCmd(
    [
      ...sshBaseArgs(sandboxName),
      `python3 - ${shellQuote(UNSLOTH_SANDBOX_URL)} ${shellQuote(placeholder)} ${shellQuote(payload)}`,
    ],
    {
      stdinText: REMOTE_SYNC_PY,
      timeoutMs: 15_000,
    }
  );
  if (res.exitCode !== 0) {
    throw new Error(
      (res.stderr || res.stdout || "Failed to sync Unsloth config into sandbox").trim()
    );
  }
}
