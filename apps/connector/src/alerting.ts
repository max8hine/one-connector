import type {
  AlertChannelFormat,
  AlertsStatusResponse,
  ProviderStatusSnapshot,
  SecurityEventRow,
} from "@one-connector/contracts";
import type { AlertConfig } from "./config.ts";
import type { JobManager } from "./jobManager.ts";

export interface AlertPayload {
  readonly key: string;
  readonly severity: "info" | "warn" | "critical";
  readonly title: string;
  readonly message: string;
  readonly sourceId?: string | null;
  readonly detail?: string | null;
  readonly timestamp: string;
}

export interface AlertDispatchResult {
  readonly ok: boolean;
  readonly skipped?: boolean;
  readonly reason?: string;
}

function formatWebhookBody(
  format: AlertChannelFormat,
  alert: AlertPayload,
  telegramChatId?: string,
): Record<string, unknown> {
  const emoji = alert.severity === "critical" ? "🚨" : alert.severity === "warn" ? "⚠️" : "ℹ️";
  const lines = [
    `${emoji} [OneConnector] ${alert.title}`,
    alert.message,
    alert.sourceId ? `Source: ${alert.sourceId}` : null,
    alert.detail ? `Detail: ${alert.detail}` : null,
    `Time: ${alert.timestamp}`,
  ].filter(Boolean);
  const text = lines.join("\n");

  if (format === "discord") {
    const color =
      alert.severity === "critical" ? 0xe11d48 : alert.severity === "warn" ? 0xd97706 : 0x0ea5e9;
    return {
      embeds: [
        {
          title: `${emoji} OneConnector — ${alert.title}`,
          description: alert.message,
          color,
          fields: [
            ...(alert.sourceId ? [{ name: "Source", value: alert.sourceId, inline: true }] : []),
            { name: "Severity", value: alert.severity.toUpperCase(), inline: true },
            ...(alert.detail ? [{ name: "Detail", value: alert.detail.slice(0, 900) }] : []),
          ],
          timestamp: alert.timestamp,
        },
      ],
    };
  }

  if (format === "slack") {
    return {
      text,
    };
  }

  if (format === "telegram") {
    return {
      ...(telegramChatId ? { chat_id: telegramChatId } : {}),
      text,
    };
  }

  return {
    app: "one-connector",
    key: alert.key,
    severity: alert.severity,
    title: alert.title,
    message: alert.message,
    sourceId: alert.sourceId ?? null,
    detail: alert.detail ?? null,
    timestamp: alert.timestamp,
  };
}

export class AlertService {
  readonly #config?: AlertConfig;
  readonly #fetchImpl: typeof fetch;
  readonly #now: () => number;
  readonly #lastSentByKey = new Map<string, number>();
  readonly #providerStatuses = new Map<string, ProviderStatusSnapshot["status"]>();
  #authFailureTimestamps: number[] = [];
  #sentCount = 0;
  #failedCount = 0;
  #lastSentAt: string | null = null;
  #lastError: string | null = null;
  #unsubscribe?: () => void;

  constructor(options?: {
    readonly config?: AlertConfig;
    readonly fetchImpl?: typeof fetch;
    readonly now?: () => number;
  }) {
    this.#config = options?.config;
    this.#fetchImpl = options?.fetchImpl ?? fetch;
    this.#now = options?.now ?? (() => Date.now());
  }

  get enabled(): boolean {
    return Boolean(this.#config?.webhookUrl);
  }

  attachJobManager(jobManager: JobManager): () => void {
    this.#unsubscribe?.();
    const unsub = jobManager.subscribe((event) => {
      if (event.type === "security.updated" && event.event) {
        void this.handleSecurityEvent(event.event);
      }
    });
    this.#unsubscribe = unsub;
    return () => {
      unsub();
      if (this.#unsubscribe === unsub) {
        this.#unsubscribe = undefined;
      }
    };
  }

  getStatus(): AlertsStatusResponse {
    let webhookHost: string | null = null;
    if (this.#config?.webhookUrl) {
      try {
        webhookHost = new URL(this.#config.webhookUrl).host;
      } catch {
        webhookHost = null;
      }
    }

    return {
      enabled: this.enabled,
      format: this.#config?.format ?? null,
      webhookHost,
      cooldownMs: this.#config?.cooldownMs ?? 60_000,
      sentCount: this.#sentCount,
      failedCount: this.#failedCount,
      lastSentAt: this.#lastSentAt,
      lastError: this.#lastError,
    };
  }

  async handleSecurityEvent(event: SecurityEventRow): Promise<AlertDispatchResult | null> {
    if (!this.#config) return null;

    if (event.kind === "cutoff_tripped") {
      return this.dispatch({
        key: "cutoff_tripped",
        severity: "critical",
        title: "Security Cutoff Tripped",
        message: event.reason,
        sourceId: event.source_id,
        detail: event.detail,
        timestamp: new Date(this.#now()).toISOString(),
      });
    }

    if (event.kind === "cutoff_resumed") {
      return this.dispatch({
        key: "cutoff_resumed",
        severity: "info",
        title: "Security Cutoff Resumed",
        message: event.reason,
        timestamp: new Date(this.#now()).toISOString(),
      });
    }

    if (event.kind === "auth_failure") {
      const now = this.#now();
      const windowCutoff = now - 300_000;
      this.#authFailureTimestamps = this.#authFailureTimestamps.filter((ts) => ts >= windowCutoff);
      this.#authFailureTimestamps.push(now);

      if (this.#authFailureTimestamps.length >= this.#config.authFailAlertThreshold) {
        return this.dispatch({
          key: "auth_failure_burst",
          severity: "warn",
          title: "Authentication Failure Burst",
          message: `${this.#authFailureTimestamps.length} failed authentication attempts in the last 5 minutes.`,
          detail: event.detail ?? event.reason,
          timestamp: new Date(now).toISOString(),
        });
      }
    }

    return null;
  }

  async notifyProviderStatus(
    snapshot: ProviderStatusSnapshot,
  ): Promise<AlertDispatchResult | null> {
    const previous = this.#providerStatuses.get(snapshot.instanceId);
    this.#providerStatuses.set(snapshot.instanceId, snapshot.status);

    if (!this.#config) return null;

    if (snapshot.status === "unavailable" && previous !== "unavailable") {
      return this.dispatch({
        key: `provider_unavailable:${snapshot.instanceId}`,
        severity: "critical",
        title: `Provider Unavailable: ${snapshot.instanceId}`,
        message: snapshot.detail ?? `Provider "${snapshot.instanceId}" is unavailable.`,
        timestamp: new Date(this.#now()).toISOString(),
      });
    }

    if (previous === "unavailable" && snapshot.status === "ready") {
      return this.dispatch({
        key: `provider_recovered:${snapshot.instanceId}`,
        severity: "info",
        title: `Provider Recovered: ${snapshot.instanceId}`,
        message: `Provider "${snapshot.instanceId}" is ready again.`,
        timestamp: new Date(this.#now()).toISOString(),
      });
    }

    return null;
  }

  async sendTestAlert(): Promise<AlertDispatchResult> {
    if (!this.#config) {
      return {
        ok: false,
        reason: "No ALERT_WEBHOOK_URL configured",
      };
    }

    return this.dispatch(
      {
        key: "test_alert",
        severity: "info",
        title: "Test Alert",
        message: "Webhook alerting is configured and reachable from OneConnector.",
        timestamp: new Date(this.#now()).toISOString(),
      },
      { bypassCooldown: true },
    );
  }

  async dispatch(
    alert: AlertPayload,
    options?: { readonly bypassCooldown?: boolean },
  ): Promise<AlertDispatchResult> {
    if (!this.#config) {
      return { ok: false, skipped: true, reason: "Alerts disabled" };
    }

    const now = this.#now();
    if (!options?.bypassCooldown) {
      const last = this.#lastSentByKey.get(alert.key);
      if (last !== undefined && now - last < this.#config.cooldownMs) {
        return { ok: false, skipped: true, reason: "Cooldown active" };
      }
    }

    this.#lastSentByKey.set(alert.key, now);
    const body = formatWebhookBody(this.#config.format, alert, this.#config.telegramChatId);

    try {
      const res = await this.#fetchImpl(this.#config.webhookUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(5_000),
      });

      if (!res.ok) {
        const errText = await res.text().catch(() => "");
        const message = `Webhook returned HTTP ${res.status}${errText ? `: ${errText.slice(0, 160)}` : ""}`;
        this.#failedCount++;
        this.#lastError = message;
        return { ok: false, reason: message };
      }

      this.#sentCount++;
      this.#lastSentAt = new Date(now).toISOString();
      this.#lastError = null;
      return { ok: true };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.#failedCount++;
      this.#lastError = message;
      return { ok: false, reason: message };
    }
  }
}
