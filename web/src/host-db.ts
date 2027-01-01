import { existsSync, mkdirSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { AgentType, LogEntry, SandboxRecord, SandboxSessionRecord, SessionKind } from "./types.ts";

export function defaultHostDbPath(): string {
  return process.env.SBX_WEB_HOST_DB || join(homedir(), ".cache", "sbx-web", "host.sqlite");
}

export function defaultDurableDbPath(hostDbPath?: string): string {
  if (process.env.SBX_WEB_DURABLE_DB) return process.env.SBX_WEB_DURABLE_DB;
  if (hostDbPath && hostDbPath !== ":memory:") {
    return join(dirname(hostDbPath), "durable.sqlite");
  }
  return join(homedir(), ".cache", "sbx-web", "durable.sqlite");
}

interface RawSandboxRow {
  name: string;
  profile: string | null;
  repo_path: string | null;
  repo_name: string | null;
  clone_mode: number;
  agent: string;
  model: string | null;
  working_dir: string | null;
  active_conversation_id: number | null;
  created_at: number;
  updated_at: number;
}

interface RawSessionRow {
  conversation_id: number;
  sandbox_name: string;
  title: string;
  parent_conversation_id: number | null;
  kind: string | null;
  archived: number;
  created_at: number;
  updated_at: number;
}

interface RawLogRow {
  id: number;
  sandbox_name: string;
  stream: string;
  line: string;
  created_at: number;
}

function hydrateSandbox(row: RawSandboxRow): SandboxRecord {
  return {
    name: row.name,
    profile: row.profile ?? null,
    repo_path: row.repo_path ?? null,
    repo_name: row.repo_name ?? null,
    clone_mode: Number(row.clone_mode),
    agent: "pi",
    model: row.model ?? null,
    working_dir: row.working_dir ?? null,
    active_conversation_id:
      typeof row.active_conversation_id === "number" ? row.active_conversation_id : null,
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function normalizeSessionKind(raw: string | null | undefined): SessionKind {
  if (raw === "subagent" || raw === "worker") return raw;
  return "user";
}

function hydrateSession(row: RawSessionRow): SandboxSessionRecord {
  return {
    conversation_id: Number(row.conversation_id),
    sandbox_name: row.sandbox_name,
    title: row.title,
    parent_conversation_id:
      typeof row.parent_conversation_id === "number" ? Number(row.parent_conversation_id) : null,
    kind: normalizeSessionKind(row.kind),
    archived: Number(row.archived),
    created_at: Number(row.created_at),
    updated_at: Number(row.updated_at),
  };
}

function hydrateLog(row: RawLogRow): LogEntry {
  const stream =
    row.stream === "stdout" ||
    row.stream === "stderr" ||
    row.stream === "system" ||
    row.stream === "cmd"
      ? row.stream
      : "system";
  return {
    id: Number(row.id),
    sandbox_name: row.sandbox_name,
    stream,
    line: row.line,
    created_at: Number(row.created_at),
  };
}

export interface HostDBOptions {
  /** Optional path to legacy state.db for one-time sandbox metadata import when host.sqlite is empty. */
  legacyStateDbPath?: string | null;
}

export class HostDB {
  readonly db: DatabaseSync;
  readonly path: string;

  constructor(path: string = defaultHostDbPath(), opts?: HostDBOptions) {
    this.path = path;
    if (path !== ":memory:") {
      mkdirSync(dirname(path), { recursive: true });
    }
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec("PRAGMA busy_timeout = 5000;");
    this.db.exec("PRAGMA foreign_keys = ON;");
    this.migrate();

    const legacyPath =
      opts?.legacyStateDbPath !== undefined
        ? opts.legacyStateDbPath
        : path !== ":memory:"
          ? join(dirname(path), "state.db")
          : null;
    if (legacyPath) {
      this.importLegacySandboxesIfEmpty(legacyPath);
    }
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
        active_conversation_id INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS sandbox_sessions (
        conversation_id INTEGER PRIMARY KEY,
        sandbox_name TEXT NOT NULL,
        title TEXT NOT NULL,
        parent_conversation_id INTEGER,
        kind TEXT NOT NULL DEFAULT 'user',
        archived INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_sandbox_sessions_sandbox
        ON sandbox_sessions(sandbox_name, archived, updated_at DESC);

      CREATE TABLE IF NOT EXISTS logs (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        sandbox_name TEXT NOT NULL,
        stream TEXT NOT NULL,
        line TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_logs_sandbox ON logs(sandbox_name, id DESC);
    `);

    // Additive column migrations for existing host.sqlite files
    const sessionCols = (
      this.db.prepare("PRAGMA table_info(sandbox_sessions)").all() as Array<{ name: string }>
    ).map((c) => c.name);
    if (!sessionCols.includes("parent_conversation_id")) {
      this.db.exec("ALTER TABLE sandbox_sessions ADD COLUMN parent_conversation_id INTEGER;");
    }
    if (!sessionCols.includes("kind")) {
      this.db.exec("ALTER TABLE sandbox_sessions ADD COLUMN kind TEXT NOT NULL DEFAULT 'user';");
    }
  }

  /**
   * One-time safe metadata migration: if host.sqlite has zero sandboxes and legacy state.db exists,
   * copy sandbox settings (name, profile, repo_path, repo_name, clone_mode, model, working_dir,
   * timestamps) into host.sqlite while leaving state.db completely untouched as a backup.
   */
  importLegacySandboxesIfEmpty(legacyPath: string): number {
    if (!existsSync(legacyPath)) return 0;
    const countRow = this.db.prepare("SELECT COUNT(*) as cnt FROM sandboxes").get() as
      | { cnt: number }
      | undefined;
    if (countRow && Number(countRow.cnt) > 0) return 0;

    let legacyDb: DatabaseSync | null = null;
    try {
      legacyDb = new DatabaseSync(legacyPath, { readOnly: true });
      const tables = legacyDb
        .prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sandboxes'")
        .all() as Array<{ name: string }>;
      if (tables.length === 0) return 0;

      const cols = (
        legacyDb.prepare("PRAGMA table_info(sandboxes)").all() as Array<{ name: string }>
      ).map((c) => c.name);
      const hasProfile = cols.includes("profile");

      const query = hasProfile
        ? "SELECT name, profile, repo_path, repo_name, clone_mode, model, working_dir, created_at, updated_at FROM sandboxes"
        : "SELECT name, NULL as profile, repo_path, repo_name, clone_mode, model, working_dir, created_at, updated_at FROM sandboxes";

      const rows = legacyDb.prepare(query).all() as Array<Record<string, unknown>>;
      if (rows.length === 0) return 0;

      const insert = this.db.prepare(`
        INSERT OR IGNORE INTO sandboxes (
          name, profile, repo_path, repo_name, clone_mode, agent, model, working_dir,
          active_conversation_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, 'pi', ?, ?, NULL, ?, ?)
      `);

      let imported = 0;
      const now = Date.now();
      for (const row of rows) {
        if (typeof row.name !== "string" || !row.name.trim()) continue;
        insert.run(
          row.name,
          typeof row.profile === "string" ? row.profile : null,
          typeof row.repo_path === "string" ? row.repo_path : null,
          typeof row.repo_name === "string" ? row.repo_name : null,
          row.clone_mode === 0 ? 0 : 1,
          typeof row.model === "string" ? row.model : null,
          typeof row.working_dir === "string" ? row.working_dir : null,
          typeof row.created_at === "number" ? row.created_at : now,
          typeof row.updated_at === "number" ? row.updated_at : now
        );
        imported++;
      }
      return imported;
    } catch {
      return 0;
    } finally {
      try {
        legacyDb?.close();
      } catch {
        // ignore
      }
    }
  }

  close(): void {
    this.db.close();
  }

  // --- Sandboxes ---

  listSandboxes(): SandboxRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM sandboxes ORDER BY updated_at DESC")
      .all() as unknown as RawSandboxRow[];
    return rows.map(hydrateSandbox);
  }

  getSandbox(name: string): SandboxRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sandboxes WHERE name = ?")
      .get(name) as unknown as RawSandboxRow | undefined;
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
    active_conversation_id?: number | null;
  }): SandboxRecord {
    const existing = this.getSandbox(input.name);
    const now = Date.now();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO sandboxes (
            name, profile, repo_path, repo_name, clone_mode, agent, model, working_dir,
            active_conversation_id, created_at, updated_at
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
          input.active_conversation_id ?? null,
          now,
          now
        );
    } else {
      this.db
        .prepare(
          `UPDATE sandboxes SET
            profile = ?,
            repo_path = ?,
            repo_name = ?,
            clone_mode = ?,
            agent = ?,
            model = ?,
            working_dir = ?,
            active_conversation_id = ?,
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
          input.active_conversation_id !== undefined
            ? input.active_conversation_id
            : existing.active_conversation_id,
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
      active_conversation_id?: number | null;
    }
  ): SandboxRecord | null {
    const existing = this.getSandbox(name);
    if (!existing) return null;
    const now = Date.now();
    this.db
      .prepare(
        `UPDATE sandboxes SET
          profile = ?,
          agent = ?,
          model = ?,
          working_dir = ?,
          repo_path = ?,
          repo_name = ?,
          clone_mode = ?,
          active_conversation_id = ?,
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
        patch.active_conversation_id !== undefined
          ? patch.active_conversation_id
          : existing.active_conversation_id,
        now,
        name
      );
    return this.getSandbox(name);
  }

  setActiveConversation(name: string, conversationId: number | null): void {
    this.db
      .prepare("UPDATE sandboxes SET active_conversation_id = ?, updated_at = ? WHERE name = ?")
      .run(conversationId, Date.now(), name);
  }

  touchSandbox(name: string): void {
    this.db.prepare("UPDATE sandboxes SET updated_at = ? WHERE name = ?").run(Date.now(), name);
  }

  deleteSandbox(name: string): void {
    this.db.prepare("DELETE FROM logs WHERE sandbox_name = ?").run(name);
    this.db.prepare("DELETE FROM sandbox_sessions WHERE sandbox_name = ?").run(name);
    this.db.prepare("DELETE FROM sandboxes WHERE name = ?").run(name);
  }

  // --- Sessions ---

  listSessions(
    sandboxName: string,
    opts?: { includeArchived?: boolean }
  ): SandboxSessionRecord[] {
    const sql = opts?.includeArchived
      ? "SELECT * FROM sandbox_sessions WHERE sandbox_name = ? ORDER BY updated_at DESC, conversation_id DESC"
      : "SELECT * FROM sandbox_sessions WHERE sandbox_name = ? AND archived = 0 ORDER BY updated_at DESC, conversation_id DESC";
    const rows = this.db.prepare(sql).all(sandboxName) as unknown as RawSessionRow[];
    return rows.map(hydrateSession);
  }

  getSession(conversationId: number): SandboxSessionRecord | null {
    const row = this.db
      .prepare("SELECT * FROM sandbox_sessions WHERE conversation_id = ?")
      .get(conversationId) as unknown as RawSessionRow | undefined;
    return row ? hydrateSession(row) : null;
  }

  upsertSession(input: {
    conversation_id: number;
    sandbox_name: string;
    title: string;
    parent_conversation_id?: number | null;
    kind?: SessionKind;
    archived?: boolean;
  }): SandboxSessionRecord {
    const existing = this.getSession(input.conversation_id);
    const now = Date.now();
    if (!existing) {
      this.db
        .prepare(
          `INSERT INTO sandbox_sessions (
            conversation_id, sandbox_name, title, parent_conversation_id, kind, archived, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.conversation_id,
          input.sandbox_name,
          input.title,
          input.parent_conversation_id ?? null,
          input.kind ?? "user",
          input.archived ? 1 : 0,
          now,
          now
        );
    } else {
      this.db
        .prepare(
          `UPDATE sandbox_sessions SET
            title = ?,
            parent_conversation_id = ?,
            kind = ?,
            archived = ?,
            updated_at = ?
           WHERE conversation_id = ?`
        )
        .run(
          input.title,
          input.parent_conversation_id !== undefined
            ? input.parent_conversation_id
            : existing.parent_conversation_id,
          input.kind !== undefined ? input.kind : existing.kind,
          input.archived !== undefined ? (input.archived ? 1 : 0) : existing.archived,
          now,
          input.conversation_id
        );
    }
    return this.getSession(input.conversation_id)!;
  }

  updateSessionTitle(conversationId: number, title: string): SandboxSessionRecord | null {
    const existing = this.getSession(conversationId);
    if (!existing) return null;
    this.db
      .prepare("UPDATE sandbox_sessions SET title = ?, updated_at = ? WHERE conversation_id = ?")
      .run(title, Date.now(), conversationId);
    return this.getSession(conversationId);
  }

  touchSession(conversationId: number): void {
    const now = Date.now();
    this.db
      .prepare("UPDATE sandbox_sessions SET updated_at = ? WHERE conversation_id = ?")
      .run(now, conversationId);
  }

  archiveSession(conversationId: number): boolean {
    const res = this.db
      .prepare("UPDATE sandbox_sessions SET archived = 1, updated_at = ? WHERE conversation_id = ?")
      .run(Date.now(), conversationId);
    return Number(res.changes) > 0;
  }

  // --- Logs ---

  appendLog(sandboxName: string, stream: LogEntry["stream"], line: string): LogEntry {
    const now = Date.now();
    const trimmed = line.length > 4000 ? `${line.slice(0, 4000)}…` : line;
    const res = this.db
      .prepare(
        `INSERT INTO logs (sandbox_name, stream, line, created_at)
         VALUES (?, ?, ?, ?)`
      )
      .run(sandboxName, stream, trimmed, now);
    const id = Number(res.lastInsertRowid);
    if (id % 50 === 0) {
      this.db
        .prepare(
          `DELETE FROM logs WHERE sandbox_name = ? AND id NOT IN (
            SELECT id FROM logs WHERE sandbox_name = ? ORDER BY id DESC LIMIT 500
          )`
        )
        .run(sandboxName, sandboxName);
    }
    return {
      id,
      sandbox_name: sandboxName,
      stream,
      line: trimmed,
      created_at: now,
    };
  }

  listLogs(sandboxName: string, limit = 250): LogEntry[] {
    const rows = this.db
      .prepare(
        `SELECT * FROM (
          SELECT * FROM logs WHERE sandbox_name = ? ORDER BY id DESC LIMIT ?
        ) ORDER BY id ASC`
      )
      .all(sandboxName, limit) as unknown as RawLogRow[];
    return rows.map(hydrateLog);
  }
}
