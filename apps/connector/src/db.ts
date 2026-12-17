import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type {
  RequestLogRow,
  RequestStatus,
  SourceSummary,
  SourceType,
  SummaryMetricsResponse,
} from "@one-connector/contracts";

export interface SessionRecord {
  readonly sessionId: string;
  readonly sourceId: string;
  readonly profileId: string;
  readonly providerInstanceId: string;
  readonly providerConversationId: string | null;
}

export interface InsertRequestLogInput {
  readonly id: string;
  readonly sourceId: string;
  readonly sourceType: SourceType;
  readonly sourceFeature?: string | null;
  readonly profileId: string;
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

export interface QueryLogsInput {
  readonly source?: string;
  readonly profile?: string;
  readonly status?: RequestStatus;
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
    super(`Session ${sessionId} does not belong to this source/profile/provider scope`);
    this.name = "SessionScopeMismatchError";
  }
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
        profile_id TEXT NOT NULL,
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
        profile_id TEXT NOT NULL,
        provider_instance_id TEXT NOT NULL,
        provider_conversation_id TEXT,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE INDEX IF NOT EXISTS idx_req_logs_source_time ON request_logs(source_id, created_at);
      CREATE INDEX IF NOT EXISTS idx_req_logs_created_at ON request_logs(created_at);
    `);

    const columns = this.#db.prepare("PRAGMA table_info(request_logs)").all() as Array<{
      name: string;
    }>;
    if (!columns.some((col) => col.name === "provider_conversation_id")) {
      this.#db.exec("ALTER TABLE request_logs ADD COLUMN provider_conversation_id TEXT;");
    }
  }

  resolveOrCreateSession(input: {
    readonly requestedSessionId?: string;
    readonly fallbackSessionId: string;
    readonly sourceId: string;
    readonly profileId: string;
    readonly providerInstanceId: string;
  }): SessionRecord {
    if (input.requestedSessionId) {
      const row = this.#db
        .prepare(
          `SELECT session_id, source_id, profile_id, provider_instance_id, provider_conversation_id
           FROM sessions WHERE session_id = ?`,
        )
        .get(input.requestedSessionId) as
        | {
            session_id: string;
            source_id: string;
            profile_id: string;
            provider_instance_id: string;
            provider_conversation_id: string | null;
          }
        | undefined;

      if (row) {
        if (
          row.source_id !== input.sourceId ||
          row.profile_id !== input.profileId ||
          row.provider_instance_id !== input.providerInstanceId
        ) {
          throw new SessionScopeMismatchError(input.requestedSessionId);
        }
        return {
          sessionId: row.session_id,
          sourceId: row.source_id,
          profileId: row.profile_id,
          providerInstanceId: row.provider_instance_id,
          providerConversationId: row.provider_conversation_id,
        };
      }
    }

    const sessionId = input.requestedSessionId ?? input.fallbackSessionId;
    this.#db
      .prepare(
        `INSERT INTO sessions (session_id, source_id, profile_id, provider_instance_id, provider_conversation_id)
         VALUES (?, ?, ?, ?, NULL)`,
      )
      .run(sessionId, input.sourceId, input.profileId, input.providerInstanceId);

    return {
      sessionId,
      sourceId: input.sourceId,
      profileId: input.profileId,
      providerInstanceId: input.providerInstanceId,
      providerConversationId: null,
    };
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

  insertRequestLog(input: InsertRequestLogInput): void {
    this.#db
      .prepare(
        `INSERT INTO request_logs (
           id, source_id, source_type, source_feature, profile_id, provider_instance_id,
           session_id, provider_conversation_id, status, exit_code, duration_ms,
           input_tokens, output_tokens, prompt_preview, error_message, stderr_tail
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.id,
        input.sourceId,
        input.sourceType,
        input.sourceFeature ?? null,
        input.profileId,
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
  }

  queryLogs(input: QueryLogsInput): RequestLogRow[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];

    if (input.source) {
      clauses.push("source_id = ?");
      params.push(input.source);
    }
    if (input.profile) {
      clauses.push("profile_id = ?");
      params.push(input.profile);
    }
    if (input.status) {
      clauses.push("status = ?");
      params.push(input.status);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    params.push(input.limit, input.offset);

    const rows = this.#db
      .prepare(
        `SELECT id, source_id, source_type, source_feature, profile_id, provider_instance_id,
                session_id, provider_conversation_id, status, exit_code, duration_ms,
                input_tokens, output_tokens, prompt_preview, error_message, stderr_tail, created_at
         FROM request_logs
         ${where}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`,
      )
      .all(...params);

    return rows as unknown as RequestLogRow[];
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
        inputTokens: number;
        outputTokens: number;
      }
    >();

    let successCount = 0;
    let errorCount = 0;
    let busyCount = 0;
    let abortedCount = 0;
    let inputTokens = 0;
    let outputTokens = 0;

    for (const row of rows) {
      allLatencies.push(row.duration_ms);
      if (row.status === "success") successCount++;
      else if (row.status === "error") errorCount++;
      else if (row.status === "busy") busyCount++;
      else if (row.status === "aborted") abortedCount++;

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
      medianLatencyMs: percentile(allLatencies, 0.5),
      p95LatencyMs: percentile(allLatencies, 0.95),
      inputTokens,
      outputTokens,
      bySource,
    };
  }

  pruneExpired(logRetentionDays: number, sessionTtlDays: number): void {
    this.#db
      .prepare(`DELETE FROM request_logs WHERE created_at < datetime('now', ?)`)
      .run(`-${Math.max(1, logRetentionDays)} days`);
    this.#db
      .prepare(`DELETE FROM sessions WHERE updated_at < datetime('now', ?)`)
      .run(`-${Math.max(1, sessionTtlDays)} days`);
  }

  close(): void {
    this.#db.close();
  }
}
