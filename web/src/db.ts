import { Database } from "bun:sqlite";
import { mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type {
  AgentType,
  ContextUsage,
  ImageAttachment,
  LogEntry,
  MessageRecord,
  MessageStatus,
  RunRecord,
  RunStatus,
  SandboxRecord,
  ToolCallItem,
} from "./types.ts";

export function defaultDbPath(): string {
  return process.env.SBX_WEB_DB || join(homedir(), ".cache", "sbx-web", "state.db");
}

interface RawSandboxRow {
  name: string;
  profile: string | null;
  repo_path: string | null;
  repo_name: string | null;
  clone_mode: number;
  agent: AgentType;
  model: string | null;
  working_dir: string | null;
  pi_session_id: string | null;
  context_usage_json?: string | null;
  created_at: number;
  updated_at: number;
}

function hydrateSandbox(row: RawSandboxRow): SandboxRecord {
  let contextUsage: ContextUsage | null = null;
  if (row.context_usage_json) {
    try {
      const parsed = JSON.parse(row.context_usage_json);
      if (parsed && typeof parsed === "object" && typeof parsed.usedTokens === "number") {
        contextUsage = parsed as ContextUsage;
      }
    } catch {
      contextUsage = null;
    }
  }
  return {
    name: row.name,
    profile: row.profile,
    repo_path: row.repo_path,
    repo_name: row.repo_name,
    clone_mode: row.clone_mode,
    agent: row.agent,
    model: row.model,
    working_dir: row.working_dir,
    pi_session_id: row.pi_session_id,
    context_usage: contextUsage,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

interface RawMessageRow {
  id: number;
  sandbox_name: string;
  run_id: string | null;
  role: "user" | "assistant" | "system";
  agent: AgentType | null;
  model: string | null;
  content: string;
  thinking: string;
  tool_calls_json: string;
  images_json?: string;
  status: MessageStatus;
  error: string | null;
  created_at: number;
  updated_at: number;
}

function hydrateMessage(row: RawMessageRow): MessageRecord {
  let toolCalls: ToolCallItem[] = [];
  try {
    const parsed = JSON.parse(row.tool_calls_json);
    if (Array.isArray(parsed)) toolCalls = parsed as ToolCallItem[];
  } catch {
    toolCalls = [];
  }
  let images: ImageAttachment[] = [];
  if (row.images_json) {
    try {
      const parsed = JSON.parse(row.images_json);
      if (Array.isArray(parsed)) images = parsed as ImageAttachment[];
    } catch {
      images = [];
    }
  }
  return {
    id: row.id,
    sandbox_name: row.sandbox_name,
    run_id: row.run_id,
    role: row.role,
    agent: row.agent,
    model: row.model,
    content: row.content,
    thinking: row.thinking,
    tool_calls: toolCalls,
    images,
    status: row.status,
    error: row.error,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export class StateDB {
  readonly db: Database;

  constructor(path: string = defaultDbPath()) {
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new Database(path, { create: true });
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();
  }

  private migrate(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS sandboxes (
        name TEXT PRIMARY KEY,
        profile TEXT,
        repo_path TEXT,
        repo_name TEXT,
        clone_mode INTEGER NOT NULL DEFAULT 1,
        agent TEXT NOT NULL DEFAULT 'pi',
        model TEXT,
        working_dir TEXT,
        pi_session_id TEXT,
        context_usage_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sandbox_name TEXT NOT NULL,
        run_id TEXT,
        role TEXT NOT NULL,
        agent TEXT,
        model TEXT,
        content TEXT NOT NULL DEFAULT '',
        thinking TEXT NOT NULL DEFAULT '',
        tool_calls_json TEXT NOT NULL DEFAULT '[]',
        images_json TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'done',
        error TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_messages_sandbox ON messages(sandbox_name, id);

      CREATE TABLE IF NOT EXISTS runs (
        id TEXT PRIMARY KEY,
        sandbox_name TEXT NOT NULL,
        agent TEXT NOT NULL,
        model TEXT,
        prompt TEXT NOT NULL,
        assistant_message_id INTEGER,
        status TEXT NOT NULL,
        exit_code INTEGER,
        error TEXT,
        started_at INTEGER NOT NULL,
        finished_at INTEGER
      );

      CREATE INDEX IF NOT EXISTS idx_runs_sandbox ON runs(sandbox_name, started_at DESC);

      CREATE TABLE IF NOT EXISTS logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sandbox_name TEXT NOT NULL,
        run_id TEXT,
        stream TEXT NOT NULL,
        line TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logs_sandbox ON logs(sandbox_name, id DESC);
    `);

    const sbxCols = this.db
      .query<{ name: string }, []>("PRAGMA table_info(sandboxes)")
      .all()
      .map((c) => c.name);
    if (!sbxCols.includes("profile")) {
      this.db.exec("ALTER TABLE sandboxes ADD COLUMN profile TEXT;");
    }
    if (!sbxCols.includes("context_usage_json")) {
      this.db.exec("ALTER TABLE sandboxes ADD COLUMN context_usage_json TEXT;");
    }

    const msgCols = this.db
      .query<{ name: string }, []>("PRAGMA table_info(messages)")
      .all()
      .map((c) => c.name);
    if (!msgCols.includes("images_json")) {
      this.db.exec("ALTER TABLE messages ADD COLUMN images_json TEXT NOT NULL DEFAULT '[]';");
    }

    // Normalize any legacy sandbox rows previously set to removed agents (omp/agy)
    this.db.exec("UPDATE sandboxes SET agent = 'pi' WHERE agent != 'pi';");
  }

  recoverStaleRuns(): void {
    const now = Date.now();
    this.db
      .query(
        `UPDATE runs
         SET status = 'error', error = COALESCE(error, 'Server restarted while turn was active'), finished_at = ?
         WHERE status = 'running'`
      )
      .run(now);
    this.db
      .query(
        `UPDATE messages
         SET status = 'error', error = COALESCE(error, 'Server restarted while turn was active'), updated_at = ?
         WHERE status = 'streaming'`
      )
      .run(now);
  }

  close(): void {
    this.db.close();
  }

  // --- Sandboxes ---

  listSandboxes(): SandboxRecord[] {
    return this.db
      .query<RawSandboxRow, []>("SELECT * FROM sandboxes ORDER BY updated_at DESC")
      .all()
      .map(hydrateSandbox);
  }

  getSandbox(name: string): SandboxRecord | null {
    const row = this.db
      .query<RawSandboxRow, [string]>("SELECT * FROM sandboxes WHERE name = ?")
      .get(name);
    return row ? hydrateSandbox(row) : null;
  }

  upsertSandbox(input: {
    name: string;
    profile?: string | null;
    repo_path?: string | null;
    repo_name?: string | null;
    clone_mode?: boolean;
    agent?: AgentType;
    model?: string | null;
    working_dir?: string | null;
  }): SandboxRecord {
    const existing = this.getSandbox(input.name);
    const now = Date.now();
    if (!existing) {
      this.db
        .query(
          `INSERT INTO sandboxes (
            name, profile, repo_path, repo_name, clone_mode, agent, model, working_dir,
            pi_session_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.name,
          input.profile ?? null,
          input.repo_path ?? null,
          input.repo_name ?? null,
          input.clone_mode === false ? 0 : 1,
          input.agent ?? "pi",
          input.model ?? null,
          input.working_dir ?? null,
          null,
          now,
          now
        );
    } else {
      this.db
        .query(
          `UPDATE sandboxes SET
            profile = COALESCE(?, profile),
            repo_path = COALESCE(?, repo_path),
            repo_name = COALESCE(?, repo_name),
            clone_mode = ?,
            agent = ?,
            model = ?,
            working_dir = COALESCE(?, working_dir),
            updated_at = ?
           WHERE name = ?`
        )
        .run(
          input.profile !== undefined ? input.profile : existing.profile,
          input.repo_path !== undefined ? input.repo_path : existing.repo_path,
          input.repo_name !== undefined ? input.repo_name : existing.repo_name,
          input.clone_mode !== undefined ? (input.clone_mode ? 1 : 0) : existing.clone_mode,
          input.agent ?? existing.agent,
          input.model !== undefined ? input.model : existing.model,
          input.working_dir !== undefined ? input.working_dir : existing.working_dir,
          now,
          input.name
        );
    }
    return this.getSandbox(input.name)!;
  }

  updateSandboxSettings(
    name: string,
    patch: {
      profile?: string | null;
      agent?: AgentType;
      model?: string | null;
      working_dir?: string | null;
      repo_path?: string | null;
      repo_name?: string | null;
      clone_mode?: boolean;
    }
  ): SandboxRecord | null {
    const existing = this.getSandbox(name);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .query(
        `UPDATE sandboxes SET
          profile = ?,
          agent = ?,
          model = ?,
          working_dir = ?,
          repo_path = ?,
          repo_name = ?,
          clone_mode = ?,
          updated_at = ?
         WHERE name = ?`
      )
      .run(
        patch.profile !== undefined ? patch.profile : existing.profile,
        patch.agent ?? existing.agent,
        patch.model !== undefined ? patch.model : existing.model,
        patch.working_dir !== undefined ? patch.working_dir : existing.working_dir,
        patch.repo_path !== undefined ? patch.repo_path : existing.repo_path,
        patch.repo_name !== undefined ? patch.repo_name : existing.repo_name,
        patch.clone_mode !== undefined ? (patch.clone_mode ? 1 : 0) : existing.clone_mode,
        now,
        name
      );
    return this.getSandbox(name);
  }

  setSessionId(name: string, sessionId: string): void {
    this.db
      .query("UPDATE sandboxes SET pi_session_id = ?, updated_at = ? WHERE name = ?")
      .run(sessionId, Date.now(), name);
  }

  setContextUsage(name: string, usage: ContextUsage | null): void {
    this.db
      .query("UPDATE sandboxes SET context_usage_json = ?, updated_at = ? WHERE name = ?")
      .run(usage ? JSON.stringify(usage) : null, Date.now(), name);
  }

  getSessionId(record: SandboxRecord): string | null {
    return record.pi_session_id;
  }

  touchSandbox(name: string): void {
    this.db.query("UPDATE sandboxes SET updated_at = ? WHERE name = ?").run(Date.now(), name);
  }

  deleteSandbox(name: string): void {
    this.db.query("DELETE FROM logs WHERE sandbox_name = ?").run(name);
    this.db.query("DELETE FROM runs WHERE sandbox_name = ?").run(name);
    this.db.query("DELETE FROM messages WHERE sandbox_name = ?").run(name);
    this.db.query("DELETE FROM sandboxes WHERE name = ?").run(name);
  }

  // --- Messages ---

  listMessages(sandboxName: string, limit = 200): MessageRecord[] {
    const rows = this.db
      .query<RawMessageRow, [string, number]>(
        `SELECT * FROM (
          SELECT * FROM messages WHERE sandbox_name = ? ORDER BY id DESC LIMIT ?
        ) ORDER BY id ASC`
      )
      .all(sandboxName, limit);
    return rows.map(hydrateMessage);
  }

  getMessage(id: number): MessageRecord | null {
    const row = this.db
      .query<RawMessageRow, [number]>("SELECT * FROM messages WHERE id = ?")
      .get(id);
    return row ? hydrateMessage(row) : null;
  }

  getLastMessagePreview(sandboxName: string): { content: string; created_at: number } | null {
    const row = this.db
      .query<{ content: string; created_at: number }, [string]>(
        `SELECT content, created_at FROM messages
         WHERE sandbox_name = ? AND content != ''
         ORDER BY id DESC LIMIT 1`
      )
      .get(sandboxName);
    return row ?? null;
  }

  createMessage(input: {
    sandbox_name: string;
    run_id?: string | null;
    role: "user" | "assistant" | "system";
    agent?: AgentType | null;
    model?: string | null;
    content?: string;
    thinking?: string;
    tool_calls?: ToolCallItem[];
    images?: ImageAttachment[];
    status?: MessageStatus;
    error?: string | null;
  }): MessageRecord {
    const now = Date.now();
    const res = this.db
      .query(
        `INSERT INTO messages (
          sandbox_name, run_id, role, agent, model, content, thinking,
          tool_calls_json, images_json, status, error, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        input.sandbox_name,
        input.run_id ?? null,
        input.role,
        input.agent ?? null,
        input.model ?? null,
        input.content ?? "",
        input.thinking ?? "",
        JSON.stringify(input.tool_calls ?? []),
        JSON.stringify(input.images ?? []),
        input.status ?? "done",
        input.error ?? null,
        now,
        now
      );
    this.touchSandbox(input.sandbox_name);
    return this.getMessage(Number(res.lastInsertRowid))!;
  }

  updateMessage(
    id: number,
    patch: {
      content?: string;
      thinking?: string;
      tool_calls?: ToolCallItem[];
      images?: ImageAttachment[];
      status?: MessageStatus;
      error?: string | null;
    }
  ): void {
    const existing = this.getMessage(id);
    if (!existing) return;
    this.db
      .query(
        `UPDATE messages SET
          content = ?,
          thinking = ?,
          tool_calls_json = ?,
          images_json = ?,
          status = ?,
          error = ?,
          updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.content !== undefined ? patch.content : existing.content,
        patch.thinking !== undefined ? patch.thinking : existing.thinking,
        patch.tool_calls !== undefined
          ? JSON.stringify(patch.tool_calls)
          : JSON.stringify(existing.tool_calls),
        patch.images !== undefined
          ? JSON.stringify(patch.images)
          : JSON.stringify(existing.images),
        patch.status ?? existing.status,
        patch.error !== undefined ? patch.error : existing.error,
        Date.now(),
        id
      );
  }

  // --- Runs ---

  createRun(input: {
    id: string;
    sandbox_name: string;
    agent: AgentType;
    model: string | null;
    prompt: string;
    assistant_message_id: number;
  }): RunRecord {
    const now = Date.now();
    this.db
      .query(
        `INSERT INTO runs (
          id, sandbox_name, agent, model, prompt, assistant_message_id,
          status, started_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'running', ?)`
      )
      .run(
        input.id,
        input.sandbox_name,
        input.agent,
        input.model,
        input.prompt,
        input.assistant_message_id,
        now
      );
    return this.getRun(input.id)!;
  }

  getRun(id: string): RunRecord | null {
    return (
      this.db.query<RunRecord, [string]>("SELECT * FROM runs WHERE id = ?").get(id) ?? null
    );
  }

  getLatestRun(sandboxName: string): RunRecord | null {
    return (
      this.db
        .query<RunRecord, [string]>(
          "SELECT * FROM runs WHERE sandbox_name = ? ORDER BY started_at DESC LIMIT 1"
        )
        .get(sandboxName) ?? null
    );
  }

  finishRun(
    id: string,
    patch: { status: RunStatus; exit_code?: number | null; error?: string | null }
  ): void {
    this.db
      .query(
        `UPDATE runs SET status = ?, exit_code = ?, error = ?, finished_at = ? WHERE id = ?`
      )
      .run(
        patch.status,
        patch.exit_code ?? null,
        patch.error ?? null,
        Date.now(),
        id
      );
  }

  // --- Logs ---

  appendLog(
    sandboxName: string,
    stream: LogEntry["stream"],
    line: string,
    runId: string | null = null
  ): LogEntry {
    const now = Date.now();
    const trimmed = line.length > 4000 ? `${line.slice(0, 4000)}…` : line;
    const res = this.db
      .query(
        `INSERT INTO logs (sandbox_name, run_id, stream, line, created_at)
         VALUES (?, ?, ?, ?, ?)`
      )
      .run(sandboxName, runId, stream, trimmed, now);
    const id = Number(res.lastInsertRowid);
    // Prune periodically to keep at most 500 log lines per sandbox
    if (id % 50 === 0) {
      this.db
        .query(
          `DELETE FROM logs WHERE sandbox_name = ? AND id NOT IN (
            SELECT id FROM logs WHERE sandbox_name = ? ORDER BY id DESC LIMIT 500
          )`
        )
        .run(sandboxName, sandboxName);
    }
    return {
      id,
      sandbox_name: sandboxName,
      run_id: runId,
      stream,
      line: trimmed,
      created_at: now,
    };
  }

  listLogs(sandboxName: string, limit = 250): LogEntry[] {
    return this.db
      .query<LogEntry, [string, number]>(
        `SELECT * FROM (
          SELECT * FROM logs WHERE sandbox_name = ? ORDER BY id DESC LIMIT ?
        ) ORDER BY id ASC`
      )
      .all(sandboxName, limit);
  }
}
