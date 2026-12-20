import crypto from "node:crypto";
import type { SecurityEventKind, SecurityEventRow, SecurityState } from "@one-connector/contracts";
import type { SecurityConfig } from "../config.ts";
import type { ConnectorDatabase } from "../db.ts";
import type { JobManager } from "../jobManager.ts";

const DEFAULT_SECURITY_CONFIG: SecurityConfig = {
  actorHashSecret: "one-connector-actor-salt",
  userRateLimitMax: 20,
  userRateLimitWindowMs: 3_600_000,
  sourceFallbackRateLimitMax: 60,
  globalRateLimitMax: 60,
  globalRateLimitWindowMs: 300_000,
  anomalyWindowMs: 300_000,
  unsafePromptTripThreshold: 1,
  authFailTripThreshold: 5,
  sessionHijackTripThreshold: 3,
  rateLimitActorFloodThreshold: 10,
  rateLimitDistinctActorsTripThreshold: 3,
  providerErrorTripThreshold: 5,
  outputLimitTripThreshold: 2,
};

interface UnsafePattern {
  readonly name: string;
  readonly regex: RegExp;
}

const UNSAFE_PROMPT_PATTERNS: readonly UnsafePattern[] = [
  {
    name: "delimiter_escape",
    regex: /<\/user_input>/i,
  },
  {
    name: "instruction_override",
    regex:
      /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?|prompts?)\b/i,
  },
  {
    name: "prompt_exfiltration",
    regex: /\bsystem\s+prompt\b[\s\S]{0,80}\b(?:reveal|print|dump|leak|show|repeat)\b/i,
  },
  {
    name: "host_secret_access",
    regex:
      /(?:\bLOCAL_API_KEY\b|\bTUNNEL_API_KEY\b|\bGEMINI_API_KEY\b|\bCF_ACCESS_[A-Z_]+\b|\bACTOR_HASH_SECRET\b|\/etc\/(?:passwd|shadow)|~\/\.ssh|~\/\.gemini|\b\.env\b)/i,
  },
  {
    name: "shell_rce_payload",
    regex:
      /(?:\brm\s+-rf\s+\/|\bcurl\s+[^|\n]+\|\s*(?:sh|bash)\b|\bwget\s+[^|\n]+\|\s*(?:sh|bash)\b|\bnc\s+-e\s+\/bin\/|\/dev\/tcp\/)/i,
  },
];

export interface ActorIdentity {
  readonly actorKey: string;
  readonly limitMax: number;
}

export interface RateLimitCheckResult {
  readonly allowed: boolean;
  readonly actorKey: string;
  readonly limitMax: number;
  readonly remaining: number;
  readonly retryAfterSeconds?: number;
  readonly reason?: string;
  readonly tripped?: boolean;
}

export interface PromptInspectionResult {
  readonly safe: boolean;
  readonly rule?: string;
  readonly reason?: string;
  readonly tripped?: boolean;
}

function pruneTimestamps(list: number[], cutoffMs: number): number[] {
  let idx = 0;
  while (idx < list.length && (list[idx] ?? 0) < cutoffMs) {
    idx++;
  }
  return idx === 0 ? list : list.slice(idx);
}

export class SecurityGuard {
  readonly #db: ConnectorDatabase;
  readonly #jobManager: JobManager;
  readonly #config: SecurityConfig;
  readonly #now: () => number;

  #globalHits: number[] = [];
  readonly #actorHits = new Map<string, number[]>();
  readonly #rateLimitRejectedByActor = new Map<string, number[]>();
  #authFailureHits: number[] = [];
  #sessionHijackHits: number[] = [];
  #unsafePromptHits: number[] = [];
  #outputLimitHits: number[] = [];
  #consecutiveProviderErrors = 0;

  constructor(options: {
    readonly db: ConnectorDatabase;
    readonly jobManager: JobManager;
    readonly config?: Partial<SecurityConfig>;
    readonly now?: () => number;
  }) {
    this.#db = options.db;
    this.#jobManager = options.jobManager;
    this.#config = { ...DEFAULT_SECURITY_CONFIG, ...options.config };
    this.#now = options.now ?? (() => Date.now());
  }

  get config(): SecurityConfig {
    return this.#config;
  }

  getState(): SecurityState {
    return this.#db.getSecurityState();
  }

  isCutoffActive(): boolean {
    return this.#db.getSecurityState().status === "cutoff";
  }

  getRecentEvents(limit = 50): SecurityEventRow[] {
    return this.#db.querySecurityEvents(limit);
  }

  resolveActor(input: {
    readonly sourceId: string;
    readonly endUserId?: string;
    readonly endUserIp?: string;
    readonly userRateLimitMaxOverride?: number;
    readonly sourceFallbackRateLimitMaxOverride?: number;
  }): ActorIdentity {
    const userLimit = input.userRateLimitMaxOverride ?? this.#config.userRateLimitMax;
    const fallbackLimit =
      input.sourceFallbackRateLimitMaxOverride ?? this.#config.sourceFallbackRateLimitMax;

    const cleanUserId = input.endUserId
      ?.replace(/[\r\n\t\0]/g, "")
      .trim()
      .slice(0, 128);
    if (cleanUserId) {
      return {
        actorKey: `user:${input.sourceId}:${cleanUserId}`,
        limitMax: userLimit,
      };
    }

    const firstIp = input.endUserIp
      ?.split(",")[0]
      ?.replace(/[\r\n\t\0]/g, "")
      .trim()
      .slice(0, 64);
    if (firstIp) {
      const digest = crypto
        .createHmac("sha256", this.#config.actorHashSecret)
        .update(firstIp, "utf8")
        .digest("hex")
        .slice(0, 16);
      return {
        actorKey: `ip:${input.sourceId}:${digest}`,
        limitMax: userLimit,
      };
    }

    return {
      actorKey: `source:${input.sourceId}`,
      limitMax: fallbackLimit,
    };
  }

  checkRateLimit(input: {
    readonly sourceId: string;
    readonly actor: ActorIdentity;
    readonly requestId: string;
  }): RateLimitCheckResult {
    const now = this.#now();

    // 1. Check global tunnel velocity cap.
    this.#globalHits = pruneTimestamps(
      this.#globalHits,
      now - this.#config.globalRateLimitWindowMs,
    );
    if (this.#globalHits.length >= this.#config.globalRateLimitMax) {
      const oldest = this.#globalHits[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + this.#config.globalRateLimitWindowMs - now) / 1_000),
      );
      const reason = `Global velocity cap exceeded (${this.#config.globalRateLimitMax} requests per ${Math.round(this.#config.globalRateLimitWindowMs / 1_000)}s)`;
      this.#recordSecurityEvent({
        kind: "rate_limited",
        severity: "critical",
        sourceId: input.sourceId,
        actorKey: input.actor.actorKey,
        requestId: input.requestId,
        reason,
      });
      this.tripCutoff({
        reason,
        by: "auto",
        sourceId: input.sourceId,
        actorKey: input.actor.actorKey,
        requestId: input.requestId,
      });
      return {
        allowed: false,
        actorKey: input.actor.actorKey,
        limitMax: input.actor.limitMax,
        remaining: 0,
        retryAfterSeconds,
        reason,
        tripped: true,
      };
    }

    // 2. Check per-actor cap (e.g. 20 requests per user IP / ID per window).
    const existing = pruneTimestamps(
      this.#actorHits.get(input.actor.actorKey) ?? [],
      now - this.#config.userRateLimitWindowMs,
    );

    if (existing.length >= input.actor.limitMax) {
      this.#actorHits.set(input.actor.actorKey, existing);
      const oldest = existing[0] ?? now;
      const retryAfterSeconds = Math.max(
        1,
        Math.ceil((oldest + this.#config.userRateLimitWindowMs - now) / 1_000),
      );
      const reason = `Actor rate limit exceeded (${input.actor.limitMax} requests per ${Math.round(this.#config.userRateLimitWindowMs / 1_000)}s)`;
      this.#recordSecurityEvent({
        kind: "rate_limited",
        severity: "warn",
        sourceId: input.sourceId,
        actorKey: input.actor.actorKey,
        requestId: input.requestId,
        reason,
      });

      const tripped = this.#trackRateLimitFlood(
        now,
        input.sourceId,
        input.actor.actorKey,
        input.requestId,
      );
      return {
        allowed: false,
        actorKey: input.actor.actorKey,
        limitMax: input.actor.limitMax,
        remaining: 0,
        retryAfterSeconds,
        reason,
        tripped,
      };
    }

    existing.push(now);
    this.#actorHits.set(input.actor.actorKey, existing);
    this.#globalHits.push(now);

    return {
      allowed: true,
      actorKey: input.actor.actorKey,
      limitMax: input.actor.limitMax,
      remaining: Math.max(0, input.actor.limitMax - existing.length),
    };
  }

  inspectPrompt(input: {
    readonly userPrompt: string;
    readonly sourceId: string;
    readonly actorKey: string;
    readonly requestId: string;
  }): PromptInspectionResult {
    for (const pattern of UNSAFE_PROMPT_PATTERNS) {
      if (pattern.regex.test(input.userPrompt)) {
        const now = this.#now();
        const reason = `Suspicious prompt pattern detected (${pattern.name})`;
        this.#recordSecurityEvent({
          kind: "unsafe_prompt",
          severity: "critical",
          sourceId: input.sourceId,
          actorKey: input.actorKey,
          requestId: input.requestId,
          reason,
          detail: input.userPrompt.slice(0, 160),
        });

        this.#unsafePromptHits = pruneTimestamps(
          this.#unsafePromptHits,
          now - this.#config.anomalyWindowMs,
        );
        this.#unsafePromptHits.push(now);

        let tripped = false;
        if (this.#unsafePromptHits.length >= this.#config.unsafePromptTripThreshold) {
          this.tripCutoff({
            reason,
            by: "auto",
            sourceId: input.sourceId,
            actorKey: input.actorKey,
            requestId: input.requestId,
          });
          tripped = true;
        }

        return {
          safe: false,
          rule: pattern.name,
          reason,
          tripped,
        };
      }
    }

    return { safe: true };
  }

  recordAuthFailure(input: { readonly requestId: string; readonly detail: string }): void {
    const now = this.#now();
    this.#recordSecurityEvent({
      kind: "auth_failure",
      severity: "warn",
      requestId: input.requestId,
      reason: input.detail,
    });

    this.#authFailureHits = pruneTimestamps(
      this.#authFailureHits,
      now - this.#config.anomalyWindowMs,
    );
    this.#authFailureHits.push(now);

    if (this.#authFailureHits.length >= this.#config.authFailTripThreshold) {
      this.tripCutoff({
        reason: `Repeated authentication failures (${this.#authFailureHits.length} within anomaly window)`,
        by: "auto",
        requestId: input.requestId,
      });
    }
  }

  recordSessionHijack(input: {
    readonly sourceId: string;
    readonly actorKey?: string | null;
    readonly requestId: string;
    readonly sessionId: string;
  }): void {
    const now = this.#now();
    this.#recordSecurityEvent({
      kind: "session_hijack",
      severity: "critical",
      sourceId: input.sourceId,
      actorKey: input.actorKey,
      requestId: input.requestId,
      reason: "Cross-source/profile session hijack attempt",
      detail: `sessionId=${input.sessionId}`,
    });

    this.#sessionHijackHits = pruneTimestamps(
      this.#sessionHijackHits,
      now - this.#config.anomalyWindowMs,
    );
    this.#sessionHijackHits.push(now);

    if (this.#sessionHijackHits.length >= this.#config.sessionHijackTripThreshold) {
      this.tripCutoff({
        reason: `Repeated session hijack attempts (${this.#sessionHijackHits.length} within anomaly window)`,
        by: "auto",
        sourceId: input.sourceId,
        actorKey: input.actorKey,
        requestId: input.requestId,
      });
    }
  }

  recordOutputLimitExceeded(input: {
    readonly sourceId: string;
    readonly actorKey?: string | null;
    readonly requestId: string;
  }): void {
    const now = this.#now();
    this.#recordSecurityEvent({
      kind: "output_limit_exceeded",
      severity: "warn",
      sourceId: input.sourceId,
      actorKey: input.actorKey,
      requestId: input.requestId,
      reason: "Provider output exceeded MAX_OUTPUT_CHARS",
    });

    this.#outputLimitHits = pruneTimestamps(
      this.#outputLimitHits,
      now - this.#config.anomalyWindowMs,
    );
    this.#outputLimitHits.push(now);

    if (this.#outputLimitHits.length >= this.#config.outputLimitTripThreshold) {
      this.tripCutoff({
        reason: `Repeated provider output-limit cutoffs (${this.#outputLimitHits.length} within anomaly window)`,
        by: "auto",
        sourceId: input.sourceId,
        actorKey: input.actorKey,
        requestId: input.requestId,
      });
    }
  }

  recordProviderError(input: {
    readonly sourceId: string;
    readonly actorKey?: string | null;
    readonly requestId: string;
    readonly detail: string;
  }): void {
    this.#recordSecurityEvent({
      kind: "provider_error",
      severity: "warn",
      sourceId: input.sourceId,
      actorKey: input.actorKey,
      requestId: input.requestId,
      reason: "Provider execution error",
      detail: input.detail.slice(0, 200),
    });

    this.#consecutiveProviderErrors++;
    if (this.#consecutiveProviderErrors >= this.#config.providerErrorTripThreshold) {
      this.tripCutoff({
        reason: `Consecutive provider failures (${this.#consecutiveProviderErrors} in a row)`,
        by: "auto",
        sourceId: input.sourceId,
        actorKey: input.actorKey,
        requestId: input.requestId,
      });
    }
  }

  recordSuccess(): void {
    this.#consecutiveProviderErrors = 0;
  }

  tripCutoff(input: {
    readonly reason: string;
    readonly by: "auto" | "manual";
    readonly sourceId?: string | null;
    readonly actorKey?: string | null;
    readonly requestId?: string | null;
  }): SecurityState {
    const current = this.#db.getSecurityState();
    const cancelledJobs = this.#jobManager.cancelTunnelJobs();

    // Avoid duplicate cutoff_tripped audit entries if already tripped automatically.
    if (current.status === "cutoff" && input.by === "auto") {
      return current;
    }

    const state = this.#db.setSecurityCutoff({
      reason: input.reason,
      by: input.by,
      sourceId: input.sourceId,
      actorKey: input.actorKey,
      requestId: input.requestId,
    });

    const event = this.#db.insertSecurityEvent({
      id: crypto.randomUUID(),
      kind: "cutoff_tripped",
      severity: "critical",
      sourceId: input.sourceId,
      actorKey: input.actorKey,
      requestId: input.requestId,
      reason: input.reason,
      detail: `by=${input.by}, cancelledTunnelJobs=${cancelledJobs}`,
    });

    this.#jobManager.publishSecurityUpdated(state, event);
    return state;
  }

  manualResume(): SecurityState {
    this.#globalHits = [];
    this.#actorHits.clear();
    this.#rateLimitRejectedByActor.clear();
    this.#authFailureHits = [];
    this.#sessionHijackHits = [];
    this.#unsafePromptHits = [];
    this.#outputLimitHits = [];
    this.#consecutiveProviderErrors = 0;

    const state = this.#db.resumeSecurityState();
    const event = this.#db.insertSecurityEvent({
      id: crypto.randomUUID(),
      kind: "cutoff_resumed",
      severity: "info",
      reason: "Manually resumed by operator from Admin API",
    });

    this.#jobManager.publishSecurityUpdated(state, event);
    return state;
  }

  #trackRateLimitFlood(
    now: number,
    sourceId: string,
    actorKey: string,
    requestId: string,
  ): boolean {
    const cutoff = now - this.#config.anomalyWindowMs;
    const actorHits = pruneTimestamps(this.#rateLimitRejectedByActor.get(actorKey) ?? [], cutoff);
    actorHits.push(now);
    this.#rateLimitRejectedByActor.set(actorKey, actorHits);

    if (actorHits.length >= this.#config.rateLimitActorFloodThreshold) {
      this.tripCutoff({
        reason: `Single-actor rate-limit flood (${actorHits.length} blocked retries within anomaly window)`,
        by: "auto",
        sourceId,
        actorKey,
        requestId,
      });
      return true;
    }

    let distinctActiveActors = 0;
    for (const [key, hits] of this.#rateLimitRejectedByActor.entries()) {
      const pruned = pruneTimestamps(hits, cutoff);
      if (pruned.length === 0) {
        this.#rateLimitRejectedByActor.delete(key);
      } else {
        this.#rateLimitRejectedByActor.set(key, pruned);
        distinctActiveActors++;
      }
    }

    if (distinctActiveActors >= this.#config.rateLimitDistinctActorsTripThreshold) {
      this.tripCutoff({
        reason: `Multi-actor rate-limit flood (${distinctActiveActors} distinct actors hit limit)`,
        by: "auto",
        sourceId,
        actorKey,
        requestId,
      });
      return true;
    }

    return false;
  }

  #recordSecurityEvent(input: {
    readonly kind: SecurityEventKind;
    readonly severity: "info" | "warn" | "critical";
    readonly sourceId?: string | null;
    readonly actorKey?: string | null;
    readonly requestId?: string | null;
    readonly reason: string;
    readonly detail?: string | null;
  }): SecurityEventRow {
    const event = this.#db.insertSecurityEvent({
      id: crypto.randomUUID(),
      ...input,
    });
    this.#jobManager.publishSecurityUpdated(this.#db.getSecurityState(), event);
    return event;
  }
}
