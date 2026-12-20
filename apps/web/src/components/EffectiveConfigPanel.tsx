import { useState } from "react";
import { Bell, CheckCircle2, Lock, Send, Settings2, XCircle } from "lucide-react";
import type { AlertsStatusResponse, EffectiveConfigResponse } from "@one-connector/contracts";
import { sendTestAlert } from "../api";

interface EffectiveConfigPanelProps {
  config: EffectiveConfigResponse | null;
  alertsStatus: AlertsStatusResponse | null;
  onAlertsUpdated: (status: AlertsStatusResponse) => void;
}

export function EffectiveConfigPanel({
  config,
  alertsStatus,
  onAlertsUpdated,
}: EffectiveConfigPanelProps) {
  const [testingAlert, setTestingAlert] = useState(false);
  const [testResult, setTestResult] = useState<{ ok: boolean; message: string } | null>(null);

  if (!config) return null;

  const handleTestAlert = async () => {
    setTestingAlert(true);
    setTestResult(null);
    try {
      const res = await sendTestAlert();
      onAlertsUpdated(res.status);
      setTestResult({
        ok: res.ok,
        message: res.ok ? "Test alert delivered." : (res.reason ?? "Test alert failed."),
      });
    } catch (err: unknown) {
      setTestResult({
        ok: false,
        message: err instanceof Error ? err.message : "Failed to send test alert",
      });
    } finally {
      setTestingAlert(false);
    }
  };

  return (
    <section className="overflow-hidden rounded-xl border border-zinc-200 bg-white shadow-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-200 bg-zinc-50/70 px-4 py-2.5">
        <div className="flex items-center gap-2">
          <Settings2 className="h-4 w-4 text-zinc-600" />
          <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-700">
            Effective Config &amp; Webhook Alerts (Secrets Redacted)
          </h3>
        </div>
        <div className="flex items-center gap-2 text-[11px] text-zinc-500">
          <Lock className="h-3 w-3" />
          <span>Read-only snapshot</span>
        </div>
      </div>

      <div className="grid grid-cols-1 gap-4 p-4 lg:grid-cols-3">
        {/* Providers & Auth */}
        <div className="space-y-2 rounded-lg border border-zinc-200/80 bg-zinc-50/50 p-3">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-600">
            Providers &amp; Auth
          </h4>
          <dl className="space-y-1.5 font-mono text-[11px]">
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">agy default</dt>
              <dd className="truncate text-zinc-900">
                {config.antigravity.defaultModel ?? "unset"}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">agy effort / iso</dt>
              <dd className="text-zinc-900">
                {config.antigravity.effort ?? "default"} /{" "}
                {config.antigravity.isolatedHome ? "isolated" : "host"}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">claude-code</dt>
              <dd className="text-zinc-900">
                {config.claude.enabled ? (config.claude.defaultModel ?? "enabled") : "disabled"}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">mock provider</dt>
              <dd className="text-zinc-900">
                {config.enableMockProvider ? "enabled" : "disabled"}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">CF Access JWT</dt>
              <dd className="text-zinc-900">
                {config.auth.cfAccessConfigured ? "configured" : "not set"}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">Bearer keys</dt>
              <dd className="text-zinc-900">
                local={config.auth.localApiKeySet ? "set" : "unset"} · tunnel=
                {config.auth.tunnelApiKeySet ? "set" : "unset"}
              </dd>
            </div>
          </dl>
        </div>

        {/* Limits & Safety Thresholds */}
        <div className="space-y-2 rounded-lg border border-zinc-200/80 bg-zinc-50/50 p-3">
          <h4 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-600">
            Limits &amp; Cutoff Thresholds
          </h4>
          <dl className="space-y-1.5 font-mono text-[11px]">
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">concurrency</dt>
              <dd className="text-zinc-900">{config.maxConcurrentJobs} slots</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">turn timeout</dt>
              <dd className="text-zinc-900">
                {Math.round(config.defaultTurnTimeoutMs / 1_000)}s / {config.maxOutputChars} chars
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">max prompt</dt>
              <dd className="text-zinc-900">{config.maxUserPromptChars} chars</dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">actor / fallback</dt>
              <dd className="text-zinc-900">
                {config.rateLimits.userRateLimitMax} /{" "}
                {config.rateLimits.sourceFallbackRateLimitMax}
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">global cap</dt>
              <dd className="text-zinc-900">
                {config.rateLimits.globalRateLimitMax} per{" "}
                {Math.round(config.rateLimits.globalRateLimitWindowMs / 1_000)}s
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">sessions / user</dt>
              <dd className="text-zinc-900">
                {config.maxSessionsPerUser === 0 ? "unlimited" : config.maxSessionsPerUser} ·{" "}
                {config.sessionTtlDays}d TTL
              </dd>
            </div>
            <div className="flex justify-between gap-2">
              <dt className="text-zinc-500">trip thresholds</dt>
              <dd className="text-zinc-900">
                unsafe={config.rateLimits.unsafePromptTripThreshold} auth=
                {config.rateLimits.authFailTripThreshold} err=
                {config.rateLimits.providerErrorTripThreshold}
              </dd>
            </div>
          </dl>
        </div>

        {/* Webhook Alerts */}
        <div className="flex flex-col justify-between space-y-2 rounded-lg border border-zinc-200/80 bg-zinc-50/50 p-3">
          <div className="space-y-2">
            <div className="flex items-center justify-between">
              <h4 className="flex items-center gap-1.5 text-[11px] font-semibold uppercase tracking-wider text-zinc-600">
                <Bell className="h-3.5 w-3.5" />
                Webhook Alerts
              </h4>
              <span
                className={`rounded-full border px-2 py-0.5 text-[10px] font-medium ${
                  alertsStatus?.enabled
                    ? "border-emerald-200 bg-emerald-50 text-emerald-700"
                    : "border-zinc-200 bg-white text-zinc-500"
                }`}
              >
                {alertsStatus?.enabled ? `${alertsStatus.format}` : "disabled"}
              </span>
            </div>

            {alertsStatus?.enabled ? (
              <dl className="space-y-1 font-mono text-[11px]">
                <div className="flex justify-between gap-2">
                  <dt className="text-zinc-500">target host</dt>
                  <dd className="truncate text-zinc-900">
                    {alertsStatus.webhookHost ?? "configured"}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-zinc-500">sent / failed</dt>
                  <dd className="text-zinc-900">
                    {alertsStatus.sentCount} / {alertsStatus.failedCount}
                  </dd>
                </div>
                <div className="flex justify-between gap-2">
                  <dt className="text-zinc-500">cooldown</dt>
                  <dd className="text-zinc-900">{Math.round(alertsStatus.cooldownMs / 1_000)}s</dd>
                </div>
                {alertsStatus.lastError && (
                  <p className="truncate text-[10px] text-rose-600">{alertsStatus.lastError}</p>
                )}
              </dl>
            ) : (
              <p className="text-[11px] text-zinc-500">
                Set <code className="rounded bg-white px-1 py-0.5">ALERT_WEBHOOK_URL</code> in{" "}
                <code className="rounded bg-white px-1 py-0.5">.env</code> for Discord, Slack,
                Telegram, or generic JSON outage/security alerts.
              </p>
            )}
          </div>

          <div className="space-y-1.5 pt-2">
            {testResult && (
              <div
                className={`flex items-center gap-1.5 text-[11px] ${
                  testResult.ok ? "text-emerald-700" : "text-rose-700"
                }`}
              >
                {testResult.ok ? (
                  <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                ) : (
                  <XCircle className="h-3.5 w-3.5 shrink-0" />
                )}
                <span className="truncate">{testResult.message}</span>
              </div>
            )}
            <button
              type="button"
              disabled={!alertsStatus?.enabled || testingAlert}
              onClick={() => void handleTestAlert()}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-md border border-zinc-300 bg-white px-3 py-1.5 text-xs font-medium text-zinc-800 hover:bg-zinc-100 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              <span>{testingAlert ? "Sending..." : "Send Test Alert"}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Per-source policy table */}
      {config.sources.length > 0 && (
        <div className="border-t border-zinc-200 px-4 py-3">
          <h4 className="mb-2 text-[11px] font-semibold uppercase tracking-wider text-zinc-600">
            Per-Source Policies ({config.sources.length})
          </h4>
          <div className="overflow-x-auto">
            <table className="w-full text-left font-mono text-[11px]">
              <thead className="border-b border-zinc-200 text-zinc-500">
                <tr>
                  <th className="py-1.5 pr-3 font-medium">Source ID</th>
                  <th className="py-1.5 pr-3 font-medium">Profile</th>
                  <th className="py-1.5 pr-3 font-medium">AGY Model</th>
                  <th className="py-1.5 pr-3 font-medium">Claude Model</th>
                  <th className="py-1.5 pr-3 font-medium">Max Prompt</th>
                  <th className="py-1.5 font-medium">Rate Limits (user / fallback)</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-100 text-zinc-800">
                {config.sources.map((src) => (
                  <tr key={src.sourceId}>
                    <td className="py-1.5 pr-3 font-medium">{src.sourceId}</td>
                    <td className="py-1.5 pr-3">{src.profile}</td>
                    <td className="py-1.5 pr-3">{src.agyModel ?? "default"}</td>
                    <td className="py-1.5 pr-3">{src.claudeModel ?? "—"}</td>
                    <td className="py-1.5 pr-3">{src.maxPromptChars} chars</td>
                    <td className="py-1.5">
                      {src.userRateLimitMax} / {src.sourceFallbackRateLimitMax}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      )}
    </section>
  );
}
