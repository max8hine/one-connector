import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import {
  FollowUpsSchema,
  MAX_SESSION_TITLE_CHARS,
  TtsSessionMetaSchema,
  type RequestLogRow,
  type RequestStatus,
  type SecurityEventKind,
  type SecurityEventRow,
  type SecurityState,
  type SessionDetailResponse,
  type SessionListItem,
  type SessionSummary,
  type SessionTurn,
  type SessionTurnStatus,
  type SourceSummary,
  type SourceType,
  type SummaryMetricsResponse,
  type TimeSeriesBucket,
  type TimeSeriesResponse,
  type TtsSessionMeta,
} from "@one-connector/contracts";

export interface SessionRecord {
  readonly sessionId: string;
  readonly sourceId: string;
  readonly actorKey: string | null;
  readonly providerInstanceId: string;
  readonly providerConversationId: string | null;
  readonly title: string | null;
}

export interface EvictedSessionRef {
  readonly sessionId: string;
  readonly providerInstanceId: string;
  readonly providerConversationId: string | null;
}

export interface InsertSessionTurnInput {
  readonly id: string;
  readonly sessionId: string;
  readonly requestId: string;
  readonly userPrompt: string;
  readonly assistantResponse: string | null;
  readonly status: SessionTurnStatus;
}

export interface UpdateSessionTurnInput {
  readonly id: string;
  readonly assistantResponse: string | null;
  readonly followUps?: readonly string[] | null;
  readonly status: RequestStatus;
}

export interface InsertRequestLogInput {
  readonly id: string;
  readonly sourceId: string;
  readonly sourceType: SourceType;
  readonly sourceFeature?: string | null;
  readonly actorKey?: string | null;
  readonly providerInstanceId: string;
  readonly sessionId?: string | null;
  readonly providerConversationId?: string | null;
  readonly status: RequestStatus;
  readonly exitCode?: number | null;
  readonly durationMs: number;
  readonly inputTokens?: number | null;
  readonly outputTokens?: number | null;
  readonly promptPreview?: string | null;
  readonly errorMessage?: string | null;
  readonly stderrTail?: string | null;
}

export interface InsertSecurityEventInput {
  readonly id: string;
  readonly kind: SecurityEventKind;
  readonly severity: "info" | "warn" | "critical";
  readonly sourceId?: string | null;
  readonly actorKey?: string | null;
  readonly requestId?: string | null;
  readonly reason: string;
  readonly detail?: string | null;
}

export interface QueryLogsInput {
  readonly source?: string;
  readonly status?: RequestStatus;
  readonly sessionId?: string;
  readonly hideLocal?: boolean;
  readonly limit: number;
  readonly offset: number;
}

export interface QuerySessionsInput {
  readonly source?: string;
  readonly hideLocal?: boolean;
  readonly limit: number;
  readonly offset: number;
}

export interface QuerySummaryInput {
  readonly window: "24h" | "7d";
  readonly source?: string;
  readonly hideLocal?: boolean;
}

export class SessionScopeMismatchError extends Error {
  constructor(sessionId: string) {
    super(`Session ${sessionId} does not belong to this source/provider scope`);
    this.name = "SessionScopeMismatchError";
  }
}

export class SessionNotFoundError extends Error {
  constructor(sessionId: string) {
    super(`Session ${sessionId} not found`);
    this.name = "SessionNotFoundError";
  }
}

function parseStoredFollowUps(raw: string | null): string[] | undefined {
  if (!raw) return undefined;
  try {
    const parsed = FollowUpsSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

function parseStoredTtsMeta(raw: string | null): TtsSessionMeta | undefined {
  if (!raw) return undefined;
  try {
    const parsed = TtsSessionMetaSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TTS_PREVIEW_REGEX = /^\[tts ([^\s:\]]+)(?::[^\s\]]+)? (\d+)c\]\s*([\s\S]*)$/;

function parseLegacyTtsPreview(preview: string | null): {
  voice: string | null;
  inputChars: number;
  text: string;
} {
  if (!preview) {
    return { voice: null, inputChars: 0, text: "" };
  }
  const match = TTS_PREVIEW_REGEX.exec(preview);
  if (!match) {
    return { voice: null, inputChars: preview.length, text: preview };
  }
  return {
    voice: match[1] ?? null,
    inputChars: Number.parseInt(match[2] ?? "0", 10) || (match[3]?.length ?? 0),
    text: match[3] ?? "",
  };
}

function percentile(sorted: number[], p: number): number | null {
  if (sorted.length === 0) return null;
  const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * p) - 1));
  return sorted[idx] ?? null;
}

export class ConnectorDatabase {
  readonly #db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ":memory:") {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.#db = new DatabaseSync(dbPath);
    this.#db.exec("PRAGMA journal_mode = WAL;");
    this.#db.exec("PRAGMA busy_timeout = 5000;");
    this.#db.exec("PRAGMA foreign_keys = ON;");
    this.#migrate();
  }

  #migrate(): void {
    this.#db.exec(`
      CREATE TABLE IF NOT EXISTS request_logs (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        source_type TEXT NOT NULL,
        source_feature TEXT,
        actor_key TEXT,
        provider_instance_id TEXT NOT NULL,
        session_id TEXT,
        provider_conversation_id TEXT,
        status TEXT NOT NULL,
        exit_code INTEGER,
        duration_ms INTEGER NOT NULL,
        input_tokens INTEGER,
        output_tokens INTEGER,
        prompt_preview TEXT,
        error_message TEXT,
        stderr_tail TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS sessions (
        session_id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        actor_key TEXT,
        provider_instance_id TEXT NOT NULL,
        provider_conversation_id TEXT,
        title TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS session_turns (
        id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        request_id TEXT NOT NULL,
        user_prompt TEXT NOT NULL,
        assistant_response TEXT,
        follow_ups TEXT,
        status TEXT NOT NULL,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS security_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        status TEXT NOT NULL DEFAULT 'open',
        tripped_at TEXT,
        tripped_reason TEXT,
        tripped_by TEXT,
        tripped_source_id TEXT,
        tripped_actor_key TEXT,
        tripped_request_id TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      INSERT OR IGNORE INTO security_state (id, status) VALUES (1, 'open');

      CREATE TABLE IF NOT EXISTS security_events (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        severity TEXT NOT NULL,
        source_id TEXT,
        actor_key TEXT,
        request_id TEXT,
        reason TEXT NOT NULL,
        detail TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_req_logs_source_time ON request_logs(source_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_req_logs_created_at ON request_logs(created_at);
      CREATE INDEX IF NOT EXISTS idx_sec_events_created_at ON security_events(created_at);
      CREATE INDEX IF NOT EXISTS idx_session_turns_session_id ON session_turns(session_id);
    `);

    const columns = this.#db.prepare("PRAGMA table_info(request_logs)").all() as Array<{
      name: string;
    }>;
    if (!columns.some((col) => col.name === "provider_conversation_id")) {
      this.#db.exec("ALTER TABLE request_logs ADD COLUMN provider_conversation_id TEXT;");
    }
    if (!columns.some((col) => col.name === "actor_key")) {
      this.#db.exec("ALTER TABLE request_logs ADD COLUMN actor_key TEXT;");
    }
    if (columns.some((col) => col.name === "profile_id")) {
      this.#db.exec("ALTER TABLE request_logs DROP COLUMN profile_id;");
    }

    const sessionColumns = this.#db.prepare("PRAGMA table_info(sessions)").all() as Array<{
      name: string;
    }>;
    if (!sessionColumns.some((col) => col.name === "title")) {
      this.#db.exec("ALTER TABLE sessions ADD COLUMN title TEXT;");
    }
    if (!sessionColumns.some((col) => col.name === "actor_key")) {
      this.#db.exec("ALTER TABLE sessions ADD COLUMN actor_key TEXT;");
      this.#db.exec(`
        UPDATE sessions
        SET actor_key = (
          SELECT rl.actor_key
          FROM request_logs rl
          WHERE rl.session_id = sessions.session_id
            AND rl.actor_key IS NOT NULL
          ORDER BY rl.created_at DESC, rl.rowid DESC
          LIMIT 1
        )
        WHERE actor_key IS NULL;
      `);
    }
    if (sessionColumns.some((col) => col.name === "profile_id")) {
      this.#db.exec("ALTER TABLE sessions DROP COLUMN profile_id;");
    }
    if (!sessionColumns.some((col) => col.name === "tts_metadata")) {
      this.#db.exec("ALTER TABLE sessions ADD COLUMN tts_metadata TEXT;");
    }

    const turnColumns = this.#db.prepare("PRAGMA table_info(session_turns)").all() as Array<{
      name: string;
    }>;
    if (!turnColumns.some((col) => col.name === "follow_ups")) {
      this.#db.exec("ALTER TABLE session_turns ADD COLUMN follow_ups TEXT;");
    }

    this.#db.exec(
      "CREATE INDEX IF NOT EXISTS idx_sessions_source_actor_updated ON sessions(source_id, actor_key, updated_at);",
    );

    this.#backfillLegacyTtsSessions();
  }

  #backfillLegacyTtsSessions(): void {
    const rows = this.#db
      .prepare(
        `SELECT id, source_id, actor_key, status, prompt_preview, created_at
         FROM request_logs
         WHERE provider_instance_id = 'tts' AND session_id IS NULL
         ORDER BY rowid ASC`,
      )
      .all() as Array<{
      id: string;
      source_id: string;
      actor_key: string | null;
      status: RequestStatus;
      prompt_preview: string | null;
      created_at: string;
    }>;

    if (rows.length === 0) return;

    this.#withTransaction(() => {
      const insertSession = this.#db.prepare(
        `INSERT OR IGNORE INTO sessions (
           session_id, source_id, actor_key, provider_instance_id, provider_conversation_id,
           title, tts_metadata, created_at, updated_at
         ) VALUES (?, ?, ?, 'tts', NULL, ?, ?, ?, ?)`,
      );
      const insertTurn = this.#db.prepare(
        `INSERT INTO session_turns (
           id, session_id, request_id, user_prompt, assistant_response, status, created_at
         ) VALUES (?, ?, ?, ?, NULL, ?, ?)`,
      );
      const updateLog = this.#db.prepare(`UPDATE request_logs SET session_id = ? WHERE id = ?`);

      for (const row of rows) {
        const sessionId = UUID_REGEX.test(row.id) ? row.id : crypto.randomUUID();
        const parsed = parseLegacyTtsPreview(row.prompt_preview);
        const title = parsed.text.replace(/\s+/g, " ").trim().slice(0, MAX_SESSION_TITLE_CHARS) || null;
        const meta: TtsSessionMeta = {
          voice: parsed.voice,
          model: null,
          format: null,
          inputChars: parsed.inputChars,
          audioBytes: null,
          previewOnly: true,
        };

        insertSession.run(
          sessionId,
          row.source_id,
          row.actor_key,
          title,
          JSON.stringify(meta),
          row.created_at,
          row.created_at,
        );
        insertTurn.run(
          crypto.randomUUID(),
          sessionId,
          row.id,
          parsed.text,
          row.status,
          row.created_at,
        );
        updateLog.run(sessionId, row.id);
      }
    });
  }

  #withTransaction<T>(fn: () => T): T {
    this.#db.exec("BEGIN IMMEDIATE;");
    try {
      const result = fn();
      this.#db.exec("COMMIT;");
      return result;
    } catch (error) {
      try {
        this.#db.exec("ROLLBACK;");
      } catch {
        // Ignore rollback error if transaction already aborted.
      }
      throw error;
    }
  }

  resolveOrCreateSession(input: {
    readonly requestedSessionId?: string;
    readonly fallbackSessionId: string;
    readonly sourceId: string;
    readonly actorKey?: string | null;
    readonly providerInstanceId: string;
  }): SessionRecord {
    if (input.requestedSessionId) {
      const row = this.#db
        .prepare(
          `SELECT session_id, source_id, actor_key, provider_instance_id, provider_conversation_id, title
           FROM sessions WHERE session_id = ?`,
        )
        .get(input.requestedSessionId) as
        | {
            session_id: string;
            source_id: string;
            actor_key: string | null;
            provider_instance_id: string;
            provider_conversation_id: string | null;
            title: string | null;
          }
        | undefined;

      if (!row) {
        throw new SessionNotFoundError(input.requestedSessionId);
      }

      if (
        row.source_id !== input.sourceId ||
        row.provider_instance_id !== input.providerInstanceId ||
        (input.actorKey && row.actor_key?.startsWith("user:") && row.actor_key !== input.actorKey)
      ) {
        throw new SessionScopeMismatchError(input.requestedSessionId);
      }

      return {
        sessionId: row.session_id,
        sourceId: row.source_id,
        actorKey: row.actor_key,
        providerInstanceId: row.provider_instance_id,
        providerConversationId: row.provider_conversation_id,
        title: row.title,
      };
    }

    const sessionId = input.fallbackSessionId;
    const actorKey = input.actorKey ?? null;
    this.#db
      .prepare(
        `INSERT INTO sessions (session_id, source_id, actor_key, provider_instance_id, provider_conversation_id, title)
         VALUES (?, ?, ?, ?, NULL, NULL)`,
      )
      .run(sessionId, input.sourceId, actorKey, input.providerInstanceId);

    return {
      sessionId,
      sourceId: input.sourceId,
      actorKey,
      providerInstanceId: input.providerInstanceId,
      providerConversationId: null,
      title: null,
    };
  }

  reconcileInterruptedTurns(): number {
    const result = this.#db
      .prepare(`UPDATE session_turns SET status = 'aborted' WHERE status = 'running'`)
      .run();
    return Number(result.changes);
  }

  updateSessionConversationId(sessionId: string, providerConversationId: string): void {
    this.#db
      .prepare(
        `UPDATE sessions
         SET provider_conversation_id = ?, updated_at = datetime('now')
         WHERE session_id = ?`,
      )
      .run(providerConversationId, sessionId);
  }

  updateSessionTitle(sessionId: string, title: string): void {
    this.#db
      .prepare(
        `UPDATE sessions
         SET title = ?, updated_at = datetime('now')
         WHERE session_id = ?`,
      )
      .run(title, sessionId);
  }

  updateSessionTtsMetadata(sessionId: string, meta: TtsSessionMeta): void {
    this.#db
      .prepare(
        `UPDATE sessions
         SET tts_metadata = ?, updated_at = datetime('now')
         WHERE session_id = ?`,
      )
      .run(JSON.stringify(meta), sessionId);
  }

  insertSessionTurn(input: InsertSessionTurnInput): void {
    this.#db
      .prepare(
        `INSERT INTO session_turns (
           id, session_id, request_id, user_prompt, assistant_response, status
         ) VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sessionId,
        input.requestId,
        input.userPrompt,
        input.assistantResponse,
        input.status,
      );
  }

  updateSessionTurn(input: UpdateSessionTurnInput): void {
    const followUpsJson =
      input.status === "success" && input.followUps && input.followUps.length > 0
        ? JSON.stringify(input.followUps)
        : null;
    this.#db
      .prepare(
        `UPDATE session_turns
         SET assistant_response = ?, follow_ups = ?, status = ?
         WHERE id = ?`,
      )
      .run(input.assistantResponse, followUpsJson, input.status, input.id);
  }

  evictExcessUserSessions(input: {
    readonly sourceId: string;
    readonly actorKey: string | null;
    readonly maxSessions: number;
    readonly excludeSessionIds?: readonly string[];
  }): EvictedSessionRef[] {
    if (
      input.maxSessions <= 0 ||
      !input.actorKey ||
      (!input.actorKey.startsWith("user:") && !input.actorKey.startsWith("ip:"))
    ) {
      return [];
    }

    const cap = input.maxSessions;
    const excludeSet = new Set(input.excludeSessionIds ?? []);

    const rows = this.#db
      .prepare(
        `SELECT session_id, provider_instance_id, provider_conversation_id
         FROM sessions
         WHERE source_id = ? AND actor_key = ? AND provider_instance_id != 'tts'
         ORDER BY updated_at DESC, rowid DESC`,
      )
      .all(input.sourceId, input.actorKey) as Array<{
      session_id: string;
      provider_instance_id: string;
      provider_conversation_id: string | null;
    }>;

    const candidates = rows
      .slice(cap)
      .filter((row) => !excludeSet.has(row.session_id))
      .map((row) => ({
        sessionId: row.session_id,
        providerInstanceId: row.provider_instance_id,
        providerConversationId: row.provider_conversation_id,
      }));

    if (candidates.length === 0) {
      return [];
    }

    this.#withTransaction(() => {
      const delTurns = this.#db.prepare(`DELETE FROM session_turns WHERE session_id = ?`);
      const delSession = this.#db.prepare(`DELETE FROM sessions WHERE session_id = ?`);
      for (const item of candidates) {
        delTurns.run(item.sessionId);
        delSession.run(item.sessionId);
      }
    });

    return candidates;
  }

  deleteSession(input: {
    readonly sessionId: string;
    readonly sourceId?: string;
    readonly actorKey?: string | null;
  }): EvictedSessionRef {
    const row = this.#db
      .prepare(
        `SELECT session_id, source_id, actor_key, provider_instance_id, provider_conversation_id
         FROM sessions WHERE session_id = ?`,
      )
      .get(input.sessionId) as
      | {
          session_id: string;
          source_id: string;
          actor_key: string | null;
          provider_instance_id: string;
          provider_conversation_id: string | null;
        }
      | undefined;

    if (!row) {
      throw new SessionNotFoundError(input.sessionId);
    }

    if (
      (input.sourceId !== undefined && row.source_id !== input.sourceId) ||
      (input.actorKey && row.actor_key?.startsWith("user:") && row.actor_key !== input.actorKey)
    ) {
      throw new SessionScopeMismatchError(input.sessionId);
    }

    this.#withTransaction(() => {
      this.#db.prepare(`DELETE FROM session_turns WHERE session_id = ?`).run(row.session_id);
      this.#db.prepare(`DELETE FROM sessions WHERE session_id = ?`).run(row.session_id);
    });

    return {
      sessionId: row.session_id,
      providerInstanceId: row.provider_instance_id,
      providerConversationId: row.provider_conversation_id,
    };
  }

  getSessionDetail(input: {
    readonly sessionId: string;
    readonly sourceId?: string;
    readonly actorKey?: string | null;
  }): SessionDetailResponse {
    const row = this.#db
      .prepare(
        `SELECT
           s.session_id,
           s.source_id,
           s.actor_key,
           s.provider_instance_id,
           s.title,
           s.tts_metadata,
           latest.source_type AS source_type,
           latest.source_feature AS source_feature,
           latest.duration_ms AS duration_ms,
           latest.status AS last_status,
           latest.error_message AS error_message,
           COALESCE(agg.request_count, 0) AS request_count,
           COALESCE(agg.total_input_tokens, 0) AS total_input_tokens,
           COALESCE(agg.total_output_tokens, 0) AS total_output_tokens,
           s.created_at,
           s.updated_at
         FROM sessions s
         LEFT JOIN (
           SELECT
             session_id,
             COUNT(*) AS request_count,
             COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS total_input_tokens,
             COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS total_output_tokens,
             MAX(rowid) AS latest_rowid
           FROM request_logs
           WHERE session_id = ?
           GROUP BY session_id
         ) agg ON agg.session_id = s.session_id
         LEFT JOIN request_logs latest ON latest.rowid = agg.latest_rowid
         WHERE s.session_id = ?`,
      )
      .get(input.sessionId, input.sessionId) as
      | {
          session_id: string;
          source_id: string;
          actor_key: string | null;
          provider_instance_id: string;
          title: string | null;
          tts_metadata: string | null;
          source_type: SourceType | null;
          source_feature: string | null;
          duration_ms: number | null;
          last_status: RequestStatus | null;
          error_message: string | null;
          request_count: number;
          total_input_tokens: number;
          total_output_tokens: number;
          created_at: string;
          updated_at: string;
        }
      | undefined;

    if (!row) {
      throw new SessionNotFoundError(input.sessionId);
    }

    if (
      (input.sourceId !== undefined && row.source_id !== input.sourceId) ||
      (input.actorKey && row.actor_key?.startsWith("user:") && row.actor_key !== input.actorKey)
    ) {
      throw new SessionScopeMismatchError(input.sessionId);
    }

    const turnRows = this.#db
      .prepare(
        `SELECT request_id, user_prompt, assistant_response, follow_ups, status, created_at
         FROM session_turns
         WHERE session_id = ?
         ORDER BY rowid ASC`,
      )
      .all(input.sessionId) as Array<{
      request_id: string;
      user_prompt: string;
      assistant_response: string | null;
      follow_ups: string | null;
      status: SessionTurnStatus;
      created_at: string;
    }>;

    const turns: SessionTurn[] = turnRows.map((t) => {
      const followUps = parseStoredFollowUps(t.follow_ups);
      return {
        requestId: t.request_id,
        userPrompt: t.user_prompt,
        assistantResponse: t.assistant_response,
        ...(followUps ? { followUps } : {}),
        status: t.status,
        createdAt: t.created_at,
      };
    });

    const ttsMeta = parseStoredTtsMeta(row.tts_metadata);

    return {
      sessionId: row.session_id,
      provider: row.provider_instance_id,
      title: row.title,
      inProgress: false,
      requestCount: row.request_count,
      totalInputTokens: row.total_input_tokens,
      totalOutputTokens: row.total_output_tokens,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      sourceId: row.source_id,
      sourceType: row.source_type,
      sourceFeature: row.source_feature,
      actorKey: row.actor_key,
      durationMs: row.duration_ms,
      lastStatus: row.last_status,
      errorMessage: row.error_message,
      ...(ttsMeta ? { tts: ttsMeta } : {}),
      turns,
    };
  }

  listSessionsForActor(input: {
    readonly sourceId: string;
    readonly actorKey: string;
    readonly limit: number;
    readonly offset: number;
  }): SessionListItem[] {
    const rows = this.#db
      .prepare(
        `SELECT
           s.session_id,
           s.provider_instance_id,
           s.title,
           COALESCE(agg.request_count, 0) AS request_count,
           COALESCE(agg.total_input_tokens, 0) AS total_input_tokens,
           COALESCE(agg.total_output_tokens, 0) AS total_output_tokens,
           latest.prompt_preview AS last_prompt_preview,
           s.created_at,
           s.updated_at
         FROM sessions s
         LEFT JOIN (
           SELECT
             session_id,
             COUNT(*) AS request_count,
             COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS total_input_tokens,
             COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS total_output_tokens,
             MAX(rowid) AS latest_rowid
           FROM request_logs
           WHERE session_id IS NOT NULL
           GROUP BY session_id
         ) agg ON agg.session_id = s.session_id
         LEFT JOIN request_logs latest ON latest.rowid = agg.latest_rowid
         WHERE s.source_id = ? AND s.actor_key = ? AND s.provider_instance_id != 'tts'
         ORDER BY s.updated_at DESC, s.rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(input.sourceId, input.actorKey, input.limit, input.offset) as Array<{
      session_id: string;
      provider_instance_id: string;
      title: string | null;
      request_count: number;
      total_input_tokens: number;
      total_output_tokens: number;
      last_prompt_preview: string | null;
      created_at: string;
      updated_at: string;
    }>;

    return rows.map((row) => ({
      sessionId: row.session_id,
      provider: row.provider_instance_id,
      title: row.title,
      inProgress: false,
      requestCount: row.request_count,
      totalInputTokens: row.total_input_tokens,
      totalOutputTokens: row.total_output_tokens,
      lastPromptPreview: row.last_prompt_preview,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }));
  }

  queryTimeSeries(input: QuerySummaryInput): TimeSeriesResponse {
    const is7d = input.window === "7d";
    const granularity = is7d ? "day" : "hour";
    const windowClause = is7d
      ? "datetime('now', '-6 days', 'start of day')"
      : "datetime('now', '-23 hours')";
    const bucketExpr = is7d
      ? "strftime('%Y-%m-%d', created_at)"
      : "strftime('%Y-%m-%dT%H:00:00Z', created_at)";

    const clauses: string[] = [`created_at >= ${windowClause}`];
    const params: string[] = [];

    if (input.source) {
      clauses.push("source_id = ?");
      params.push(input.source);
    }
    if (input.hideLocal) {
      clauses.push("source_type != 'local'");
    }

    const rows = this.#db
      .prepare(
        `SELECT ${bucketExpr} AS bucket, status, duration_ms, input_tokens, output_tokens
         FROM request_logs
         WHERE ${clauses.join(" AND ")}
         ORDER BY bucket ASC`,
      )
      .all(...params) as Array<{
      bucket: string;
      status: RequestStatus;
      duration_ms: number;
      input_tokens: number | null;
      output_tokens: number | null;
    }>;

    interface AccBucket {
      totalRequests: number;
      successCount: number;
      errorCount: number;
      busyCount: number;
      abortedCount: number;
      blockedCount: number;
      inputTokens: number;
      outputTokens: number;
      latencies: number[];
    }

    const acc = new Map<string, AccBucket>();
    const now = new Date();
    const bucketKeys: string[] = [];

    if (is7d) {
      const start = new Date(
        Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - 6),
      );
      for (let i = 0; i < 7; i++) {
        const d = new Date(start.getTime() + i * 86_400_000);
        const key = d.toISOString().slice(0, 10);
        bucketKeys.push(key);
        acc.set(key, {
          totalRequests: 0,
          successCount: 0,
          errorCount: 0,
          busyCount: 0,
          abortedCount: 0,
          blockedCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          latencies: [],
        });
      }
    } else {
      const currentHourMs = Date.UTC(
        now.getUTCFullYear(),
        now.getUTCMonth(),
        now.getUTCDate(),
        now.getUTCHours(),
      );
      for (let i = 23; i >= 0; i--) {
        const d = new Date(currentHourMs - i * 3_600_000);
        const key = `${d.toISOString().slice(0, 13)}:00:00Z`;
        bucketKeys.push(key);
        acc.set(key, {
          totalRequests: 0,
          successCount: 0,
          errorCount: 0,
          busyCount: 0,
          abortedCount: 0,
          blockedCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          latencies: [],
        });
      }
    }

    for (const row of rows) {
      let bucket = acc.get(row.bucket);
      if (!bucket) {
        bucket = {
          totalRequests: 0,
          successCount: 0,
          errorCount: 0,
          busyCount: 0,
          abortedCount: 0,
          blockedCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          latencies: [],
        };
        acc.set(row.bucket, bucket);
        bucketKeys.push(row.bucket);
      }

      bucket.totalRequests++;
      if (row.status === "success") {
        bucket.successCount++;
        bucket.latencies.push(row.duration_ms);
      } else if (row.status === "error") {
        bucket.errorCount++;
      } else if (row.status === "busy") {
        bucket.busyCount++;
      } else if (row.status === "aborted") {
        bucket.abortedCount++;
      } else if (row.status === "blocked") {
        bucket.blockedCount++;
      }

      bucket.inputTokens += row.input_tokens ?? 0;
      bucket.outputTokens += row.output_tokens ?? 0;
    }

    const buckets: TimeSeriesBucket[] = bucketKeys
      .sort((a, b) => a.localeCompare(b))
      .map((key) => {
        const b = acc.get(key)!;
        const sorted = [...b.latencies].sort((x, y) => x - y);
        return {
          bucket: key,
          totalRequests: b.totalRequests,
          successCount: b.successCount,
          errorCount: b.errorCount,
          busyCount: b.busyCount,
          abortedCount: b.abortedCount,
          blockedCount: b.blockedCount,
          inputTokens: b.inputTokens,
          outputTokens: b.outputTokens,
          medianLatencyMs: percentile(sorted, 0.5),
          p95LatencyMs: percentile(sorted, 0.95),
        };
      });

    return {
      window: input.window,
      granularity,
      buckets,
    };
  }

  insertRequestLog(input: InsertRequestLogInput): RequestLogRow {
    const row = this.#db
      .prepare(
        `INSERT INTO request_logs (
           id, source_id, source_type, source_feature, actor_key, provider_instance_id,
           session_id, provider_conversation_id, status, exit_code, duration_ms,
           input_tokens, output_tokens, prompt_preview, error_message, stderr_tail
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id, source_id, source_type, source_feature, actor_key, provider_instance_id,
                   session_id, provider_conversation_id, status, exit_code, duration_ms,
                   input_tokens, output_tokens, prompt_preview, error_message, stderr_tail, created_at`,
      )
      .get(
        input.id,
        input.sourceId,
        input.sourceType,
        input.sourceFeature ?? null,
        input.actorKey ?? null,
        input.providerInstanceId,
        input.sessionId ?? null,
        input.providerConversationId ?? null,
        input.status,
        input.exitCode ?? null,
        Math.max(0, Math.round(input.durationMs)),
        input.inputTokens ?? null,
        input.outputTokens ?? null,
        input.promptPreview ?? null,
        input.errorMessage ?? null,
        input.stderrTail ?? null,
      );

    if (input.sessionId) {
      this.#db
        .prepare(`UPDATE sessions SET updated_at = datetime('now') WHERE session_id = ?`)
        .run(input.sessionId);
    }

    return row as unknown as RequestLogRow;
  }

  queryLogs(input: QueryLogsInput): RequestLogRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (input.source) {
      clauses.push("source_id = ?");
      params.push(input.source);
    }
    if (input.status) {
      clauses.push("status = ?");
      params.push(input.status);
    }
    if (input.sessionId) {
      clauses.push("session_id = ?");
      params.push(input.sessionId);
    }
    if (input.hideLocal) {
      clauses.push("source_type != 'local'");
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(input.limit, input.offset);

    const rows = this.#db
      .prepare(
        `SELECT id, source_id, source_type, source_feature, actor_key, provider_instance_id,
                session_id, provider_conversation_id, status, exit_code, duration_ms,
                input_tokens, output_tokens, prompt_preview, error_message, stderr_tail, created_at,
                (SELECT st.user_prompt
                 FROM session_turns st
                 WHERE request_logs.provider_instance_id = 'tts'
                   AND st.session_id = request_logs.session_id
                   AND st.request_id = request_logs.id
                 LIMIT 1) AS full_prompt
         FROM request_logs
         ${where}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as Array<RequestLogRow & { full_prompt: string | null }>;

    return rows.map(({ full_prompt, ...rest }) =>
      full_prompt !== null ? { ...rest, full_prompt } : rest,
    );
  }

  querySessions(input: QuerySessionsInput): SessionSummary[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (input.source) {
      clauses.push("s.source_id = ?");
      params.push(input.source);
    }
    if (input.hideLocal) {
      clauses.push("COALESCE(latest.source_type, '') != 'local'");
      clauses.push("s.source_id != 'local-playground'");
      clauses.push("s.source_id != 'local-dev'");
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(input.limit, input.offset);

    const rows = this.#db
      .prepare(
        `SELECT
           s.session_id,
           s.source_id,
           latest.source_type AS source_type,
           s.provider_instance_id,
           s.provider_conversation_id,
           s.title,
           s.tts_metadata,
           COALESCE(agg.request_count, 0) AS request_count,
           COALESCE(agg.success_count, 0) AS success_count,
           COALESCE(agg.error_count, 0) AS error_count,
           COALESCE(agg.total_input_tokens, 0) AS total_input_tokens,
           COALESCE(agg.total_output_tokens, 0) AS total_output_tokens,
           latest.status AS last_status,
           latest.prompt_preview AS last_prompt_preview,
           s.created_at,
           s.updated_at
         FROM sessions s
         LEFT JOIN (
           SELECT
             session_id,
             COUNT(*) AS request_count,
             SUM(CASE WHEN status = 'success' THEN 1 ELSE 0 END) AS success_count,
             SUM(CASE WHEN status IN ('error', 'aborted', 'busy') THEN 1 ELSE 0 END) AS error_count,
             COALESCE(SUM(COALESCE(input_tokens, 0)), 0) AS total_input_tokens,
             COALESCE(SUM(COALESCE(output_tokens, 0)), 0) AS total_output_tokens,
             MAX(rowid) AS latest_rowid
           FROM request_logs
           WHERE session_id IS NOT NULL
           GROUP BY session_id
         ) agg ON agg.session_id = s.session_id
         LEFT JOIN request_logs latest ON latest.rowid = agg.latest_rowid
         ${where}
         ORDER BY s.updated_at DESC, s.rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params) as Array<Omit<SessionSummary, "tts_meta"> & { tts_metadata: string | null }>;

    return rows.map(({ tts_metadata, ...rest }) => {
      const ttsMeta = parseStoredTtsMeta(tts_metadata);
      return ttsMeta ? { ...rest, tts_meta: ttsMeta } : rest;
    });
  }

  querySummary(input: QuerySummaryInput): SummaryMetricsResponse {
    const windowClause =
      input.window === "7d" ? "datetime('now', '-7 days')" : "datetime('now', '-24 hours')";
    const clauses: string[] = [`created_at >= ${windowClause}`];
    const params: string[] = [];

    if (input.source) {
      clauses.push("source_id = ?");
      params.push(input.source);
    }
    if (input.hideLocal) {
      clauses.push("source_type != 'local'");
    }

    const rows = this.#db
      .prepare(
        `SELECT source_id, source_type, status, duration_ms, input_tokens, output_tokens
         FROM request_logs
         WHERE ${clauses.join(" AND ")}`,
      )
      .all(...params) as Array<{
      source_id: string;
      source_type: SourceType;
      status: RequestStatus;
      duration_ms: number;
      input_tokens: number | null;
      output_tokens: number | null;
    }>;

    const allLatencies: number[] = [];
    const bySourceMap = new Map<
      string,
      {
        sourceId: string;
        sourceType: SourceType;
        latencies: number[];
        totalRequests: number;
        successCount: number;
        errorCount: number;
        busyCount: number;
        abortedCount: number;
        blockedCount: number;
        inputTokens: number;
        outputTokens: number;
      }
    >();

    let successCount = 0;
    let errorCount = 0;
    let busyCount = 0;
    let abortedCount = 0;
    let blockedCount = 0;
    let inputTokens = 0;
    let outputTokens = 0;

    for (const row of rows) {
      allLatencies.push(row.duration_ms);
      if (row.status === "success") successCount++;
      else if (row.status === "error") errorCount++;
      else if (row.status === "busy") busyCount++;
      else if (row.status === "aborted") abortedCount++;
      else if (row.status === "blocked") blockedCount++;

      const inTok = row.input_tokens ?? 0;
      const outTok = row.output_tokens ?? 0;
      inputTokens += inTok;
      outputTokens += outTok;

      let group = bySourceMap.get(row.source_id);
      if (!group) {
        group = {
          sourceId: row.source_id,
          sourceType: row.source_type,
          latencies: [],
          totalRequests: 0,
          successCount: 0,
          errorCount: 0,
          busyCount: 0,
          abortedCount: 0,
          blockedCount: 0,
          inputTokens: 0,
          outputTokens: 0,
        };
        bySourceMap.set(row.source_id, group);
      }

      group.totalRequests++;
      group.latencies.push(row.duration_ms);
      if (row.status === "success") group.successCount++;
      else if (row.status === "error") group.errorCount++;
      else if (row.status === "busy") group.busyCount++;
      else if (row.status === "aborted") group.abortedCount++;
      else if (row.status === "blocked") group.blockedCount++;
      group.inputTokens += inTok;
      group.outputTokens += outTok;
    }

    allLatencies.sort((a, b) => a - b);

    const bySource: SourceSummary[] = [...bySourceMap.values()].map((g) => {
      g.latencies.sort((a, b) => a - b);
      return {
        sourceId: g.sourceId,
        sourceType: g.sourceType,
        totalRequests: g.totalRequests,
        successCount: g.successCount,
        errorCount: g.errorCount,
        busyCount: g.busyCount,
        abortedCount: g.abortedCount,
        blockedCount: g.blockedCount,
        medianLatencyMs: percentile(g.latencies, 0.5),
        p95LatencyMs: percentile(g.latencies, 0.95),
        inputTokens: g.inputTokens,
        outputTokens: g.outputTokens,
      };
    });

    return {
      window: input.window,
      totalRequests: rows.length,
      successCount,
      errorCount,
      busyCount,
      abortedCount,
      blockedCount,
      medianLatencyMs: percentile(allLatencies, 0.5),
      p95LatencyMs: percentile(allLatencies, 0.95),
      inputTokens,
      outputTokens,
      bySource,
    };
  }

  getSecurityState(): SecurityState {
    const row = this.#db
      .prepare(
        `SELECT status, tripped_at, tripped_reason, tripped_by,
                tripped_source_id, tripped_actor_key, tripped_request_id, updated_at
         FROM security_state WHERE id = 1`,
      )
      .get() as {
      status: "open" | "cutoff";
      tripped_at: string | null;
      tripped_reason: string | null;
      tripped_by: "auto" | "manual" | null;
      tripped_source_id: string | null;
      tripped_actor_key: string | null;
      tripped_request_id: string | null;
      updated_at: string;
    };

    return {
      status: row.status,
      trippedAt: row.tripped_at,
      trippedReason: row.tripped_reason,
      trippedBy: row.tripped_by,
      trippedSourceId: row.tripped_source_id,
      trippedActorKey: row.tripped_actor_key,
      trippedRequestId: row.tripped_request_id,
      updatedAt: row.updated_at,
    };
  }

  setSecurityCutoff(input: {
    readonly reason: string;
    readonly by: "auto" | "manual";
    readonly sourceId?: string | null;
    readonly actorKey?: string | null;
    readonly requestId?: string | null;
  }): SecurityState {
    const nowIso = new Date().toISOString();
    this.#db
      .prepare(
        `UPDATE security_state
         SET status = 'cutoff',
             tripped_at = ?,
             tripped_reason = ?,
             tripped_by = ?,
             tripped_source_id = ?,
             tripped_actor_key = ?,
             tripped_request_id = ?,
             updated_at = ?
         WHERE id = 1`,
      )
      .run(
        nowIso,
        input.reason,
        input.by,
        input.sourceId ?? null,
        input.actorKey ?? null,
        input.requestId ?? null,
        nowIso,
      );

    return this.getSecurityState();
  }

  resumeSecurityState(): SecurityState {
    const nowIso = new Date().toISOString();
    this.#db
      .prepare(
        `UPDATE security_state
         SET status = 'open',
             tripped_at = NULL,
             tripped_reason = NULL,
             tripped_by = NULL,
             tripped_source_id = NULL,
             tripped_actor_key = NULL,
             tripped_request_id = NULL,
             updated_at = ?
         WHERE id = 1`,
      )
      .run(nowIso);

    return this.getSecurityState();
  }

  insertSecurityEvent(input: InsertSecurityEventInput): SecurityEventRow {
    const row = this.#db
      .prepare(
        `INSERT INTO security_events (
           id, kind, severity, source_id, actor_key, request_id, reason, detail
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
         RETURNING id, kind, severity, source_id, actor_key, request_id, reason, detail, created_at`,
      )
      .get(
        input.id,
        input.kind,
        input.severity,
        input.sourceId ?? null,
        input.actorKey ?? null,
        input.requestId ?? null,
        input.reason,
        input.detail ?? null,
      );

    return row as unknown as SecurityEventRow;
  }

  querySecurityEvents(limit = 50): SecurityEventRow[] {
    const rows = this.#db
      .prepare(
        `SELECT id, kind, severity, source_id, actor_key, request_id, reason, detail, created_at
         FROM security_events
         ORDER BY created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(Math.min(200, Math.max(1, limit)));

    return rows as unknown as SecurityEventRow[];
  }

  pruneExpired(
    logRetentionDays: number,
    sessionTtlDays: number,
    excludeSessionIds: readonly string[] = [],
  ): EvictedSessionRef[] {
    const logCutoff = `-${Math.max(1, logRetentionDays)} days`;
    const sessionCutoff = `-${Math.max(1, sessionTtlDays)} days`;
    const excludeSet = new Set(excludeSessionIds);

    const expiredRows = this.#db
      .prepare(
        `SELECT session_id, provider_instance_id, provider_conversation_id
         FROM sessions
         WHERE updated_at < datetime('now', ?)`,
      )
      .all(sessionCutoff) as Array<{
      session_id: string;
      provider_instance_id: string;
      provider_conversation_id: string | null;
    }>;

    const expiredSessions: EvictedSessionRef[] = expiredRows
      .filter((row) => !excludeSet.has(row.session_id))
      .map((row) => ({
        sessionId: row.session_id,
        providerInstanceId: row.provider_instance_id,
        providerConversationId: row.provider_conversation_id,
      }));

    this.#withTransaction(() => {
      this.#db
        .prepare(`DELETE FROM request_logs WHERE created_at < datetime('now', ?)`)
        .run(logCutoff);
      if (expiredSessions.length > 0) {
        const delTurns = this.#db.prepare(`DELETE FROM session_turns WHERE session_id = ?`);
        const delSession = this.#db.prepare(`DELETE FROM sessions WHERE session_id = ?`);
        for (const item of expiredSessions) {
          delTurns.run(item.sessionId);
          delSession.run(item.sessionId);
        }
      }
      this.#db
        .prepare(`DELETE FROM security_events WHERE created_at < datetime('now', ?)`)
        .run(logCutoff);
    });

    return expiredSessions;
  }

  close(): void {
    this.#db.close();
  }
}
