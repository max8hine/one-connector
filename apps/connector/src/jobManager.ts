import type {
  AdminEvent,
  LiveJobSnapshot,
  LiveJobState,
  ProfileId,
  ProviderInstanceId,
  RequestLogRow,
  SecurityEventRow,
  SecurityState,
  SourceType,
} from "@one-connector/contracts";
import { terminateProcessGroup } from "@one-connector/provider-core";

export interface LiveTurnState {
  readonly requestId: string;
  readonly turnId: string;
  assistantResponse: string;
}

export interface JobHandle {
  readonly id: string;
  readonly signal: AbortSignal;
  markRunning(): void;
  attachPid(pid: number): void;
  setLiveTurn(turnId: string): void;
  appendLiveResponse(chunk: string): void;
  finish(terminalState: "completed" | "failed" | "cancelled"): void;
}

interface ActiveJobRecord {
  snapshot: LiveJobSnapshot;
  controller: AbortController;
  cancelRequested: boolean;
  startedAtMs: number;
  maxDurationMs: number;
  clearEscalation?: () => void;
  liveTurn?: LiveTurnState;
}

export type AdminEventListener = (event: AdminEvent) => void;

export class JobManager {
  readonly #maxConcurrentJobs: number;
  readonly #jobs = new Map<string, ActiveJobRecord>();
  readonly #listeners = new Set<AdminEventListener>();
  readonly #reaperTimer: ReturnType<typeof setInterval>;

  constructor(options: { readonly maxConcurrentJobs: number; readonly reaperIntervalMs?: number }) {
    this.#maxConcurrentJobs = Math.max(1, options.maxConcurrentJobs);
    this.#reaperTimer = setInterval(() => {
      this.#sweepExpired();
    }, options.reaperIntervalMs ?? 5_000);
    this.#reaperTimer.unref();
  }

  get maxConcurrentJobs(): number {
    return this.#maxConcurrentJobs;
  }

  get activeCount(): number {
    return this.#jobs.size;
  }

  listJobs(): LiveJobSnapshot[] {
    return [...this.#jobs.values()].map((record) => ({ ...record.snapshot }));
  }

  hasActiveJobForSession(sessionId: string): boolean {
    for (const record of this.#jobs.values()) {
      if (record.snapshot.sessionId === sessionId) {
        return true;
      }
    }
    return false;
  }

  getActiveTurnForSession(sessionId: string): Readonly<LiveTurnState> | null {
    for (const record of this.#jobs.values()) {
      if (record.snapshot.sessionId === sessionId && record.liveTurn) {
        return { ...record.liveTurn };
      }
    }
    return null;
  }

  getActiveSessionIds(): string[] {
    const ids: string[] = [];
    for (const record of this.#jobs.values()) {
      if (record.snapshot.sessionId) {
        ids.push(record.snapshot.sessionId);
      }
    }
    return ids;
  }

  cancelBySession(sessionId: string): boolean {
    let cancelled = false;
    for (const [id, record] of this.#jobs.entries()) {
      if (record.snapshot.sessionId === sessionId && this.cancel(id)) {
        cancelled = true;
      }
    }
    return cancelled;
  }

  subscribe(listener: AdminEventListener): () => void {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  }

  #emit(event: AdminEvent): void {
    for (const listener of this.#listeners) {
      listener(event);
    }
  }

  publishLogCreated(log: RequestLogRow): void {
    this.#emit({ type: "log.created", log });
  }

  publishSecurityUpdated(state: SecurityState, event?: SecurityEventRow): void {
    this.#emit({ type: "security.updated", state, event });
  }

  cancelTunnelJobs(): number {
    let cancelled = 0;
    for (const [id, record] of this.#jobs.entries()) {
      if (record.snapshot.sourceType === "tunnel" && this.cancel(id)) {
        cancelled++;
      }
    }
    return cancelled;
  }

  tryAcquire(input: {
    readonly id: string;
    readonly sourceId: string;
    readonly sourceType: SourceType;
    readonly sourceFeature: string | null;
    readonly profileId: ProfileId;
    readonly providerInstanceId: ProviderInstanceId;
    readonly sessionId: string | null;
    readonly maxDurationMs: number;
  }): JobHandle | null {
    if (this.#jobs.size >= this.#maxConcurrentJobs) {
      return null;
    }

    const controller = new AbortController();
    const record: ActiveJobRecord = {
      snapshot: {
        id: input.id,
        sourceId: input.sourceId,
        sourceType: input.sourceType,
        sourceFeature: input.sourceFeature,
        profileId: input.profileId,
        providerInstanceId: input.providerInstanceId,
        sessionId: input.sessionId,
        state: "starting",
        startedAt: new Date().toISOString(),
        pid: null,
      },
      controller,
      cancelRequested: false,
      startedAtMs: Date.now(),
      maxDurationMs: input.maxDurationMs,
    };

    this.#jobs.set(input.id, record);
    this.#emit({ type: "job.updated", job: { ...record.snapshot } });

    return {
      id: input.id,
      signal: controller.signal,
      markRunning: () => {
        const current = this.#jobs.get(input.id);
        if (!current || current.cancelRequested) return;
        if (current.snapshot.state === "starting") {
          current.snapshot = { ...current.snapshot, state: "running" };
          this.#emit({ type: "job.updated", job: { ...current.snapshot } });
        }
      },
      attachPid: (pid: number) => {
        const current = this.#jobs.get(input.id);
        if (!current) {
          terminateProcessGroup(pid, 3_000);
          return;
        }
        current.snapshot = { ...current.snapshot, pid };
        this.#emit({ type: "job.updated", job: { ...current.snapshot } });

        // Early-stop gating: if cancellation happened while starting, kill immediately.
        if (current.cancelRequested && !current.clearEscalation) {
          current.clearEscalation = terminateProcessGroup(pid, 3_000);
        }
      },
      setLiveTurn: (turnId: string) => {
        const current = this.#jobs.get(input.id);
        if (!current) return;
        current.liveTurn = {
          requestId: input.id,
          turnId,
          assistantResponse: "",
        };
      },
      appendLiveResponse: (chunk: string) => {
        const current = this.#jobs.get(input.id);
        if (!current?.liveTurn || chunk.length === 0) return;
        current.liveTurn.assistantResponse += chunk;
      },
      finish: (terminalState: Extract<LiveJobState, "completed" | "failed" | "cancelled">) => {
        const current = this.#jobs.get(input.id);
        if (!current) return;
        current.clearEscalation?.();
        current.snapshot = { ...current.snapshot, state: terminalState };
        this.#emit({ type: "job.updated", job: { ...current.snapshot } });
        this.#jobs.delete(input.id);
        this.#emit({ type: "job.removed", jobId: input.id });
      },
    };
  }

  cancel(jobId: string): boolean {
    const record = this.#jobs.get(jobId);
    if (!record) return false;

    record.cancelRequested = true;
    record.snapshot = { ...record.snapshot, state: "cancelling" };
    this.#emit({ type: "job.updated", job: { ...record.snapshot } });

    if (!record.controller.signal.aborted) {
      record.controller.abort();
    }

    if (record.snapshot.pid !== null && !record.clearEscalation) {
      record.clearEscalation = terminateProcessGroup(record.snapshot.pid, 3_000);
    }

    return true;
  }

  #sweepExpired(): void {
    const now = Date.now();
    for (const [id, record] of this.#jobs.entries()) {
      if (now - record.startedAtMs > record.maxDurationMs + 5_000) {
        this.cancel(id);
      }
    }
  }

  shutdown(): void {
    clearInterval(this.#reaperTimer);
    for (const jobId of this.#jobs.keys()) {
      this.cancel(jobId);
    }
  }
}
