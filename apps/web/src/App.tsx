import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Activity,
  AlertTriangle,
  Check,
  Clock,
  Copy,
  Cpu,
  EyeOff,
  Filter,
  Layers,
  MessageSquare,
  Pause,
  Play,
  Power,
  Radio,
  RefreshCw,
  Search,
  Server,
  Shield,
  ShieldAlert,
  ShieldCheck,
  Square,
  Terminal,
  X,
} from "lucide-react";
import type {
  AdminEvent,
  AdminStatusResponse,
  LiveJobSnapshot,
  RequestLogRow,
  RequestStatus,
  SecurityEventRow,
  SecurityState,
  SessionSummary,
  SummaryMetricsResponse,
} from "@one-connector/contracts";
import {
  cancelJob,
  getAdminStatus,
  getJobs,
  getLogs,
  getSecurity,
  getSessions,
  getSummary,
  probeProvider,
  resumeSecurityCutoff,
  subscribeAdminEvents,
  tripSecurityCutoff,
} from "./api";
import { PlaygroundDrawer } from "./components/PlaygroundDrawer";
import {
  formatClockTime,
  formatDurationMs,
  formatRelativeTime,
  formatTokens,
  formatUptime,
  shortId,
} from "./format";

function StatusBadge({ status }: { status: RequestStatus | null | undefined }) {
  if (!status) {
    return (
      <span className="inline-flex items-center rounded-full border border-zinc-700 bg-zinc-800/80 px-2 py-0.5 text-[11px] font-medium text-zinc-400">
        pending
      </span>
    );
  }
  const styles: Record<RequestStatus, string> = {
    success: "border-emerald-500/30 bg-emerald-500/10 text-emerald-300",
    error: "border-rose-500/30 bg-rose-500/10 text-rose-300",
    busy: "border-amber-500/30 bg-amber-500/10 text-amber-300",
    aborted: "border-orange-500/30 bg-orange-500/10 text-orange-300",
    blocked: "border-fuchsia-500/40 bg-fuchsia-500/15 text-fuchsia-200",
  };
  return (
    <span
      className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${styles[status]}`}
    >
      {status}
    </span>
  );
}

function SourceBadge({
  sourceId,
  sourceType,
}: {
  sourceId: string;
  sourceType: "tunnel" | "local" | null | undefined;
}) {
  const isTunnel = sourceType === "tunnel";
  return (
    <span
      className={`inline-flex items-center gap-1 rounded-md border px-1.5 py-0.5 font-mono text-[11px] ${
        isTunnel
          ? "border-sky-500/30 bg-sky-500/10 text-sky-300"
          : "border-zinc-700/80 bg-zinc-800/80 text-zinc-300"
      }`}
    >
      {isTunnel ? <Shield className="h-3 w-3 text-sky-400" /> : <Terminal className="h-3 w-3" />}
      {sourceId}
    </span>
  );
}

function CopyButton({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const onCopy = (e: React.MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1200);
    });
  };

  return (
    <button
      type="button"
      onClick={onCopy}
      title={`Copy ${label ?? value}`}
      className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
      {label ? <span>{label}</span> : null}
    </button>
  );
}

export function App() {
  const [status, setStatus] = useState<AdminStatusResponse | null>(null);
  const [summary, setSummary] = useState<SummaryMetricsResponse | null>(null);
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  const [logs, setLogs] = useState<RequestLogRow[]>([]);
  const [liveJobs, setLiveJobs] = useState<LiveJobSnapshot[]>([]);
  const [securityState, setSecurityState] = useState<SecurityState | null>(null);
  const [securityEvents, setSecurityEvents] = useState<SecurityEventRow[]>([]);
  const [showSecurityEvents, setShowSecurityEvents] = useState(false);
  const [securityBusy, setSecurityBusy] = useState(false);
  const [sseConnected, setSseConnected] = useState(false);
  const [loading, setLoading] = useState(true);
  const [errorBanner, setErrorBanner] = useState<string | null>(null);

  // Filters & view state
  const [windowRange, setWindowRange] = useState<"24h" | "7d">("24h");
  const [sourceFilter, setSourceFilter] = useState<string>("");
  const [profileFilter, setProfileFilter] = useState<string>("");
  const [statusFilter, setStatusFilter] = useState<RequestStatus | "">("");
  const [hideLocal, setHideLocal] = useState(false);
  const [selectedSessionId, setSelectedSessionId] = useState<string | null>(null);
  const [selectedLogId, setSelectedLogId] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState("");
  const [liveTail, setLiveTail] = useState(true);
  const [freshLogIds, setFreshLogIds] = useState<Record<string, boolean>>({});
  const [probingId, setProbingId] = useState<string | null>(null);
  const [nowMs, setNowMs] = useState(() => Date.now());

  // Playground drawer state
  const [playgroundOpen, setPlaygroundOpen] = useState(false);
  const [playgroundSessionPrefill, setPlaygroundSessionPrefill] = useState<string>("");

  const liveTailRef = useRef(liveTail);
  liveTailRef.current = liveTail;

  const filtersRef = useRef({
    sourceFilter,
    profileFilter,
    statusFilter,
    hideLocal,
    selectedSessionId,
  });
  filtersRef.current = {
    sourceFilter,
    profileFilter,
    statusFilter,
    hideLocal,
    selectedSessionId,
  };

  const refreshData = useCallback(async () => {
    try {
      const [statusRes, summaryRes, sessionsRes, logsRes, jobsRes, securityRes] = await Promise.all(
        [
          getAdminStatus(),
          getSummary({
            window: windowRange,
            source: sourceFilter || undefined,
            hideLocal,
          }),
          getSessions({
            source: sourceFilter || undefined,
            profile: profileFilter || undefined,
            hideLocal,
            limit: 120,
          }),
          getLogs({
            source: sourceFilter || undefined,
            profile: profileFilter || undefined,
            status: statusFilter || undefined,
            sessionId: selectedSessionId || undefined,
            hideLocal,
            limit: 150,
          }),
          getJobs(),
          getSecurity(50),
        ],
      );

      setStatus(statusRes);
      setSummary(summaryRes);
      setSessions(sessionsRes.sessions);
      setLogs(logsRes.logs);
      setLiveJobs(jobsRes.jobs);
      setSecurityState(securityRes.state);
      setSecurityEvents(securityRes.events);
      setErrorBanner(null);
    } catch (err: unknown) {
      setErrorBanner(err instanceof Error ? err.message : "Failed to load admin telemetry");
    } finally {
      setLoading(false);
    }
  }, [windowRange, sourceFilter, profileFilter, statusFilter, hideLocal, selectedSessionId]);

  useEffect(() => {
    void refreshData();
  }, [refreshData]);

  // Tick every second while live jobs are active (or every 15s to keep relative times fresh).
  useEffect(() => {
    const interval = setInterval(
      () => {
        setNowMs(Date.now());
      },
      liveJobs.length > 0 ? 500 : 15_000,
    );
    return () => clearInterval(interval);
  }, [liveJobs.length]);

  // Live SSE stream on /admin/events
  useEffect(() => {
    const unsubscribe = subscribeAdminEvents({
      onOpen: () => {
        setSseConnected(true);
        void getJobs().then((res) => setLiveJobs(res.jobs));
      },
      onError: () => {
        setSseConnected(false);
      },
      onEvent: (event: AdminEvent) => {
        if (event.type === "job.updated") {
          setLiveJobs((prev) => {
            const idx = prev.findIndex((j) => j.id === event.job.id);
            if (idx === -1) return [event.job, ...prev];
            const next = [...prev];
            next[idx] = event.job;
            return next;
          });
          return;
        }

        if (event.type === "job.removed") {
          setLiveJobs((prev) => prev.filter((j) => j.id !== event.jobId));
          return;
        }

        if (event.type === "security.updated") {
          setSecurityState(event.state);
          const secEvent = event.event;
          if (secEvent) {
            setSecurityEvents((prev) => {
              if (prev.some((e) => e.id === secEvent.id)) return prev;
              return [secEvent, ...prev].slice(0, 100);
            });
          }
          return;
        }

        if (event.type === "log.created") {
          const newLog = event.log;
          const f = filtersRef.current;

          const matchesFilters =
            (!f.sourceFilter || newLog.source_id === f.sourceFilter) &&
            (!f.profileFilter || newLog.profile_id === f.profileFilter) &&
            (!f.statusFilter || newLog.status === f.statusFilter) &&
            (!f.selectedSessionId || newLog.session_id === f.selectedSessionId) &&
            (!f.hideLocal || newLog.source_type !== "local");

          if (liveTailRef.current && matchesFilters) {
            setLogs((prev) => {
              if (prev.some((row) => row.id === newLog.id)) return prev;
              return [newLog, ...prev].slice(0, 200);
            });
            setFreshLogIds((prev) => ({ ...prev, [newLog.id]: true }));
            setTimeout(() => {
              setFreshLogIds((prev) => {
                if (!prev[newLog.id]) return prev;
                const next = { ...prev };
                delete next[newLog.id];
                return next;
              });
            }, 2_200);
          }

          // Re-sync aggregated session list + KPI summary cleanly.
          void Promise.all([
            getSessions({
              source: f.sourceFilter || undefined,
              profile: f.profileFilter || undefined,
              hideLocal: f.hideLocal,
              limit: 120,
            }),
            getSummary({
              window: windowRange,
              source: f.sourceFilter || undefined,
              hideLocal: f.hideLocal,
            }),
            getAdminStatus(),
          ])
            .then(([sessionsRes, summaryRes, statusRes]) => {
              setSessions(sessionsRes.sessions);
              setSummary(summaryRes);
              setStatus(statusRes);
            })
            .catch(() => {});
        }
      },
    });

    return unsubscribe;
  }, [windowRange]);

  const availableSources = useMemo(() => {
    const set = new Set<string>();
    for (const s of summary?.bySource ?? []) set.add(s.sourceId);
    for (const sess of sessions) set.add(sess.source_id);
    for (const log of logs) set.add(log.source_id);
    return [...set].sort();
  }, [summary, sessions, logs]);

  const availableProfiles = useMemo(() => {
    const set = new Set<string>();
    for (const sess of sessions) set.add(sess.profile_id);
    for (const log of logs) set.add(log.profile_id);
    return [...set].sort();
  }, [sessions, logs]);

  const activeSessionIds = useMemo(() => {
    const set = new Set<string>();
    for (const job of liveJobs) {
      if (job.sessionId) set.add(job.sessionId);
    }
    return set;
  }, [liveJobs]);

  const filteredSessions = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return sessions;
    return sessions.filter(
      (s) =>
        s.session_id.toLowerCase().includes(q) ||
        (s.provider_conversation_id?.toLowerCase().includes(q) ?? false) ||
        s.source_id.toLowerCase().includes(q) ||
        s.profile_id.toLowerCase().includes(q) ||
        (s.title?.toLowerCase().includes(q) ?? false) ||
        (s.last_prompt_preview?.toLowerCase().includes(q) ?? false),
    );
  }, [sessions, searchQuery]);

  const filteredLogs = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return logs;
    return logs.filter(
      (l) =>
        l.id.toLowerCase().includes(q) ||
        (l.session_id?.toLowerCase().includes(q) ?? false) ||
        (l.provider_conversation_id?.toLowerCase().includes(q) ?? false) ||
        (l.actor_key?.toLowerCase().includes(q) ?? false) ||
        l.source_id.toLowerCase().includes(q) ||
        l.profile_id.toLowerCase().includes(q) ||
        (l.prompt_preview?.toLowerCase().includes(q) ?? false) ||
        (l.error_message?.toLowerCase().includes(q) ?? false),
    );
  }, [logs, searchQuery]);

  const selectedSession = useMemo(
    () => sessions.find((s) => s.session_id === selectedSessionId) ?? null,
    [sessions, selectedSessionId],
  );

  const selectedLog = useMemo(
    () =>
      filteredLogs.find((l) => l.id === selectedLogId) ??
      logs.find((l) => l.id === selectedLogId) ??
      null,
    [filteredLogs, logs, selectedLogId],
  );

  const handleProbe = async (providerId: string) => {
    setProbingId(providerId);
    try {
      const updated = await probeProvider(providerId, availableProfiles[0] ?? "example");
      setStatus((prev) => {
        if (!prev) return prev;
        return {
          ...prev,
          providers: prev.providers.map((p) => (p.instanceId === updated.instanceId ? updated : p)),
        };
      });
    } finally {
      setProbingId(null);
    }
  };

  const handleCancelJob = async (jobId: string) => {
    await cancelJob(jobId).catch(() => {});
  };

  const handleEmergencyCutoff = async () => {
    setSecurityBusy(true);
    try {
      const res = await tripSecurityCutoff("Manual emergency cutoff from Dashboard");
      setSecurityState(res.state);
    } finally {
      setSecurityBusy(false);
    }
  };

  const handleResumeTunnel = async () => {
    setSecurityBusy(true);
    try {
      const res = await resumeSecurityCutoff();
      setSecurityState(res.state);
    } finally {
      setSecurityBusy(false);
    }
  };

  const successRate =
    summary && summary.totalRequests > 0
      ? Math.round((summary.successCount / summary.totalRequests) * 100)
      : null;

  return (
    <div className="flex min-h-screen flex-col bg-zinc-950 text-zinc-100">
      {/* Top Bar */}
      <header className="sticky top-0 z-30 border-b border-zinc-800/90 bg-zinc-950/90 backdrop-blur-md">
        <div className="mx-auto flex max-w-[1600px] flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg border border-emerald-500/30 bg-emerald-500/10 text-emerald-400">
              <Radio className="h-4 w-4" />
            </div>
            <div>
              <div className="flex items-center gap-2.5">
                <h1 className="text-sm font-semibold tracking-tight text-zinc-100">OneConnector</h1>
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                    sseConnected
                      ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                      : "border-amber-500/30 bg-amber-500/10 text-amber-300"
                  }`}
                >
                  <span
                    className={`h-1.5 w-1.5 rounded-full ${
                      sseConnected ? "animate-pulse bg-emerald-400" : "bg-amber-400"
                    }`}
                  />
                  {sseConnected ? "Live SSE" : "Reconnecting"}
                </span>
                {status && (
                  <span className="hidden font-mono text-[11px] text-zinc-500 sm:inline">
                    uptime {formatUptime(status.uptimeSeconds)}
                  </span>
                )}
              </div>
              <p className="text-xs text-zinc-400">
                Tunnel reaction monitor — live sessions &amp; execution logs on{" "}
                <code className="text-zinc-300">127.0.0.1:4311</code>
              </p>
            </div>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Provider health badges */}
            {status?.providers.map((provider) => {
              const color =
                provider.status === "ready"
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-300"
                  : provider.status === "degraded"
                    ? "border-amber-500/30 bg-amber-500/10 text-amber-300"
                    : "border-rose-500/30 bg-rose-500/10 text-rose-300";
              return (
                <button
                  key={provider.instanceId}
                  type="button"
                  onClick={() => void handleProbe(provider.instanceId)}
                  title={
                    provider.detail
                      ? `${provider.instanceId}: ${provider.detail} (click to probe)`
                      : `Probe ${provider.instanceId}`
                  }
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition hover:brightness-110 ${color}`}
                >
                  <Cpu
                    className={`h-3.5 w-3.5 ${probingId === provider.instanceId ? "animate-spin" : ""}`}
                  />
                  <span>{provider.instanceId}</span>
                  <span className="opacity-75">· {provider.status}</span>
                </button>
              );
            })}

            <button
              type="button"
              onClick={() => setShowSecurityEvents((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
                securityState?.status === "cutoff"
                  ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                  : "border-zinc-800 bg-zinc-900 text-zinc-300 hover:border-zinc-700 hover:bg-zinc-800"
              }`}
            >
              {securityState?.status === "cutoff" ? (
                <ShieldAlert className="h-3.5 w-3.5 text-rose-400" />
              ) : (
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-400" />
              )}
              <span>Security</span>
              <span className="rounded bg-zinc-800 px-1.5 py-0.2 font-mono text-[10px] text-zinc-300">
                {securityEvents.length}
              </span>
            </button>

            {securityState?.status !== "cutoff" && (
              <button
                type="button"
                disabled={securityBusy}
                onClick={() => void handleEmergencyCutoff()}
                title="Immediately cut off all tunnel traffic and cancel active tunnel jobs"
                className="inline-flex items-center gap-1.5 rounded-md border border-rose-500/40 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-200 transition hover:bg-rose-500/20 disabled:opacity-50"
              >
                <Power className="h-3.5 w-3.5" />
                Cutoff
              </button>
            )}

            <button
              type="button"
              onClick={() => void refreshData()}
              className="inline-flex items-center gap-1.5 rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs font-medium text-zinc-300 transition hover:border-zinc-700 hover:bg-zinc-800"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              Refresh
            </button>

            <button
              type="button"
              onClick={() => {
                setPlaygroundSessionPrefill(selectedSessionId ?? "");
                setPlaygroundOpen(true);
              }}
              className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500"
            >
              <Terminal className="h-3.5 w-3.5" />
              Playground
            </button>
          </div>
        </div>
      </header>

      <main className="mx-auto flex w-full max-w-[1600px] flex-1 flex-col gap-4 px-4 py-4 sm:px-6">
        {securityState?.status === "cutoff" && (
          <section className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-rose-500/50 bg-rose-950/40 px-4 py-3.5">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2 text-xs font-semibold text-rose-200">
                <ShieldAlert className="h-4 w-4 text-rose-400" />
                <span>TUNNEL CUTOFF ACTIVE — External /v1/* traffic is blocked (503)</span>
                {securityState.trippedBy && (
                  <span className="rounded border border-rose-500/40 bg-rose-500/20 px-1.5 py-0.5 font-mono text-[10px] uppercase">
                    {securityState.trippedBy}
                  </span>
                )}
              </div>
              <p className="mt-1 text-xs text-rose-200/90">
                {securityState.trippedReason ?? "Cut off for safety review."}
              </p>
              <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-rose-300/80">
                {securityState.trippedAt && (
                  <span>tripped: {formatClockTime(securityState.trippedAt)}</span>
                )}
                {securityState.trippedSourceId && (
                  <span>source: {securityState.trippedSourceId}</span>
                )}
                {securityState.trippedActorKey && (
                  <span>actor: {securityState.trippedActorKey}</span>
                )}
                {securityState.trippedRequestId && (
                  <span>req: {securityState.trippedRequestId}</span>
                )}
              </div>
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                onClick={() => setShowSecurityEvents(true)}
                className="rounded-md border border-rose-400/40 bg-rose-950/70 px-3 py-1.5 text-xs font-medium text-rose-100 hover:bg-rose-900/60"
              >
                Inspect Security Log
              </button>
              <button
                type="button"
                disabled={securityBusy}
                onClick={() => void handleResumeTunnel()}
                className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white transition hover:bg-emerald-500 disabled:opacity-50"
              >
                <ShieldCheck className="h-3.5 w-3.5" />
                {securityBusy ? "Resuming..." : "Resume Tunnel"}
              </button>
            </div>
          </section>
        )}

        {showSecurityEvents && (
          <section className="rounded-xl border border-zinc-800 bg-zinc-900/60 p-4">
            <div className="mb-3 flex items-center justify-between">
              <div className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 text-amber-400" />
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-200">
                  Security Audit Events ({securityEvents.length})
                </h2>
              </div>
              <button
                type="button"
                onClick={() => setShowSecurityEvents(false)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                aria-label="Close security events"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {securityEvents.length === 0 ? (
              <p className="text-xs text-zinc-500">No security events recorded.</p>
            ) : (
              <div className="max-h-56 divide-y divide-zinc-800/70 overflow-auto rounded-lg border border-zinc-800 bg-zinc-950/60">
                {securityEvents.map((ev) => (
                  <div
                    key={ev.id}
                    className="flex flex-wrap items-start justify-between gap-2 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <span
                          className={`rounded border px-1.5 py-0.5 font-mono text-[10px] ${
                            ev.severity === "critical"
                              ? "border-rose-500/40 bg-rose-500/15 text-rose-200"
                              : ev.severity === "warn"
                                ? "border-amber-500/40 bg-amber-500/15 text-amber-200"
                                : "border-zinc-700 bg-zinc-800 text-zinc-300"
                          }`}
                        >
                          {ev.kind}
                        </span>
                        <span className="text-zinc-200">{ev.reason}</span>
                      </div>
                      {(ev.actor_key || ev.source_id || ev.detail) && (
                        <div className="mt-1 flex flex-wrap gap-x-3 font-mono text-[11px] text-zinc-400">
                          {ev.source_id && <span>source={ev.source_id}</span>}
                          {ev.actor_key && <span>actor={ev.actor_key}</span>}
                          {ev.detail && <span className="truncate text-zinc-500">{ev.detail}</span>}
                        </div>
                      )}
                    </div>
                    <span
                      className="shrink-0 font-mono text-[11px] text-zinc-500"
                      title={ev.created_at}
                    >
                      {formatClockTime(ev.created_at)}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </section>
        )}

        {errorBanner && (
          <div className="flex items-center justify-between rounded-lg border border-rose-500/30 bg-rose-950/40 px-4 py-2.5 text-xs text-rose-200">
            <div className="flex items-center gap-2">
              <AlertTriangle className="h-4 w-4 text-rose-400" />
              <span>{errorBanner}</span>
            </div>
            <button
              type="button"
              onClick={() => void refreshData()}
              className="rounded border border-rose-500/30 px-2 py-0.5 text-rose-200 hover:bg-rose-900/50"
            >
              Retry
            </button>
          </div>
        )}

        {/* KPI Strip */}
        <section className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-6">
          <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
              <span>Live Jobs</span>
              <Activity
                className={`h-3.5 w-3.5 ${liveJobs.length > 0 ? "text-emerald-400" : "text-zinc-600"}`}
              />
            </div>
            <div className="mt-1.5 flex items-baseline gap-1.5 font-mono text-xl font-semibold tabular-nums">
              <span className={liveJobs.length > 0 ? "text-emerald-400" : "text-zinc-100"}>
                {liveJobs.length}
              </span>
              <span className="text-xs font-normal text-zinc-500">
                / {status?.maxConcurrentJobs ?? 2} slots
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
              <span>Requests</span>
              <div className="flex rounded border border-zinc-800 bg-zinc-950 p-0.5 text-[10px]">
                {(["24h", "7d"] as const).map((w) => (
                  <button
                    key={w}
                    type="button"
                    onClick={() => setWindowRange(w)}
                    className={`rounded px-1.5 py-0.5 transition ${
                      windowRange === w
                        ? "bg-zinc-800 text-zinc-100"
                        : "text-zinc-500 hover:text-zinc-300"
                    }`}
                  >
                    {w}
                  </button>
                ))}
              </div>
            </div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-zinc-100">
              {summary?.totalRequests ?? 0}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
              <span>Success Rate</span>
              <Server className="h-3.5 w-3.5 text-zinc-600" />
            </div>
            <div className="mt-1.5 flex items-baseline gap-2 font-mono text-xl font-semibold tabular-nums">
              <span className="text-zinc-100">
                {successRate === null ? "—" : `${successRate}%`}
              </span>
              {summary &&
                (summary.errorCount > 0 ||
                  summary.abortedCount > 0 ||
                  summary.blockedCount > 0) && (
                  <span className="text-xs font-normal text-rose-400">
                    {summary.errorCount} err · {summary.blockedCount} blocked
                  </span>
                )}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
              <span>Latency (p50 / p95)</span>
              <Clock className="h-3.5 w-3.5 text-zinc-600" />
            </div>
            <div className="mt-1.5 font-mono text-base font-semibold tabular-nums text-zinc-100">
              {formatDurationMs(summary?.medianLatencyMs)}{" "}
              <span className="text-xs font-normal text-zinc-500">
                / {formatDurationMs(summary?.p95LatencyMs)}
              </span>
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
              <span>Active Sessions</span>
              <Layers className="h-3.5 w-3.5 text-zinc-600" />
            </div>
            <div className="mt-1.5 font-mono text-xl font-semibold tabular-nums text-zinc-100">
              {sessions.length}
            </div>
          </div>

          <div className="rounded-xl border border-zinc-800/90 bg-zinc-900/50 p-3.5">
            <div className="flex items-center justify-between text-[11px] font-medium text-zinc-400">
              <span>Tokens (In / Out)</span>
              <MessageSquare className="h-3.5 w-3.5 text-zinc-600" />
            </div>
            <div className="mt-1.5 font-mono text-base font-semibold tabular-nums text-zinc-100">
              {formatTokens(summary?.inputTokens)}{" "}
              <span className="text-xs font-normal text-zinc-500">
                / {formatTokens(summary?.outputTokens)}
              </span>
            </div>
          </div>
        </section>

        {/* Live Active Jobs Banner */}
        {liveJobs.length > 0 && (
          <section className="rounded-xl border border-emerald-500/30 bg-emerald-950/20 p-3.5">
            <div className="mb-2 flex items-center justify-between">
              <div className="flex items-center gap-2 text-xs font-semibold text-emerald-300">
                <span className="h-2 w-2 animate-ping rounded-full bg-emerald-400" />
                Running Right Now ({liveJobs.length})
              </div>
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              {liveJobs.map((job) => {
                const elapsedMs = Math.max(0, nowMs - Date.parse(job.startedAt));
                return (
                  <div
                    key={job.id}
                    className="flex items-center justify-between gap-3 rounded-lg border border-emerald-500/20 bg-zinc-950/80 px-3 py-2"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <SourceBadge sourceId={job.sourceId} sourceType={job.sourceType} />
                        <span className="rounded bg-zinc-800 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                          {job.profileId}
                        </span>
                        <span className="font-mono text-[11px] text-emerald-300">{job.state}</span>
                        <span className="font-mono text-[11px] tabular-nums text-zinc-400">
                          {formatDurationMs(elapsedMs)}
                        </span>
                        {job.pid && (
                          <span className="font-mono text-[11px] text-zinc-500">pid {job.pid}</span>
                        )}
                      </div>
                      <div className="mt-1 flex items-center gap-2 text-[11px] text-zinc-400">
                        {job.sessionId ? (
                          <button
                            type="button"
                            onClick={() => setSelectedSessionId(job.sessionId)}
                            className="font-mono text-sky-300 hover:underline"
                          >
                            session {shortId(job.sessionId)}
                          </button>
                        ) : (
                          <span>no session</span>
                        )}
                        <span className="text-zinc-600">•</span>
                        <span className="truncate font-mono text-zinc-500">req {job.id}</span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => void handleCancelJob(job.id)}
                      disabled={job.state === "cancelling"}
                      className="inline-flex shrink-0 items-center gap-1 rounded-md border border-rose-500/40 bg-rose-500/10 px-2.5 py-1 text-xs font-medium text-rose-200 transition hover:bg-rose-500/20 disabled:opacity-50"
                    >
                      <Square className="h-3 w-3" />
                      {job.state === "cancelling" ? "Stopping..." : "Cancel"}
                    </button>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {/* Filter Bar */}
        <section className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-zinc-800/90 bg-zinc-900/40 px-3.5 py-2.5">
          <div className="flex flex-wrap items-center gap-2">
            <div className="relative">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-zinc-500" />
              <input
                type="text"
                value={searchQuery}
                onChange={(e) => setSearchQuery(e.target.value)}
                placeholder="Search session, prompt, conversation..."
                className="w-64 rounded-md border border-zinc-800 bg-zinc-950 py-1.5 pr-7 pl-8 text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-emerald-500"
              />
              {searchQuery && (
                <button
                  type="button"
                  onClick={() => setSearchQuery("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 text-zinc-500 hover:text-zinc-200"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-1.5 text-xs text-zinc-400">
              <Filter className="h-3.5 w-3.5 text-zinc-500" />
              <select
                value={sourceFilter}
                onChange={(e) => setSourceFilter(e.target.value)}
                aria-label="Filter by source"
                className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-emerald-500"
              >
                <option value="">All sources</option>
                {availableSources.map((src) => (
                  <option key={src} value={src}>
                    {src}
                  </option>
                ))}
              </select>

              <select
                value={profileFilter}
                onChange={(e) => setProfileFilter(e.target.value)}
                aria-label="Filter by profile"
                className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-emerald-500"
              >
                <option value="">All profiles</option>
                {availableProfiles.map((prof) => (
                  <option key={prof} value={prof}>
                    {prof}
                  </option>
                ))}
              </select>

              <select
                value={statusFilter}
                onChange={(e) => setStatusFilter(e.target.value as RequestStatus | "")}
                aria-label="Filter by status"
                className="rounded-md border border-zinc-800 bg-zinc-950 px-2 py-1.5 text-xs text-zinc-200 outline-none focus:border-emerald-500"
              >
                <option value="">All statuses</option>
                <option value="success">success</option>
                <option value="error">error</option>
                <option value="blocked">blocked</option>
                <option value="aborted">aborted</option>
                <option value="busy">busy</option>
              </select>
            </div>
          </div>

          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setHideLocal((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
                hideLocal
                  ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                  : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
              }`}
            >
              <EyeOff className="h-3.5 w-3.5" />
              Hide local
            </button>

            <button
              type="button"
              onClick={() => setLiveTail((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1.5 text-xs font-medium transition ${
                liveTail
                  ? "border-emerald-500/40 bg-emerald-500/15 text-emerald-200"
                  : "border-zinc-800 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
              }`}
            >
              {liveTail ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
              {liveTail ? "Live tailing" : "Tail paused"}
            </button>

            {selectedSessionId && (
              <button
                type="button"
                onClick={() => setSelectedSessionId(null)}
                className="inline-flex items-center gap-1 rounded-md border border-zinc-700 bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"
              >
                <X className="h-3.5 w-3.5" />
                Clear session filter
              </button>
            )}
          </div>
        </section>

        {/* Main Split View: Sessions (Left) + Execution Logs & Inspector (Right) */}
        <section className="grid min-h-[540px] flex-1 grid-cols-1 gap-4 lg:grid-cols-12">
          {/* Left Pane: Sessions */}
          <div className="flex flex-col overflow-hidden rounded-xl border border-zinc-800/90 bg-zinc-900/30 lg:col-span-4">
            <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
              <div className="flex items-center gap-2">
                <Layers className="h-4 w-4 text-sky-400" />
                <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                  Sessions ({filteredSessions.length})
                </h2>
              </div>
              {selectedSessionId && (
                <button
                  type="button"
                  onClick={() => setSelectedSessionId(null)}
                  className="text-xs text-sky-400 hover:underline"
                >
                  All sessions
                </button>
              )}
            </div>

            <div className="flex-1 divide-y divide-zinc-800/70 overflow-y-auto">
              {loading && filteredSessions.length === 0 ? (
                <div className="p-6 text-center text-xs text-zinc-500">Loading sessions...</div>
              ) : filteredSessions.length === 0 ? (
                <div className="p-8 text-center text-xs text-zinc-500">
                  No sessions recorded yet. Traffic over the tunnel or Playground will appear here
                  live.
                </div>
              ) : (
                filteredSessions.map((sess) => {
                  const isSelected = selectedSessionId === sess.session_id;
                  const isActive = activeSessionIds.has(sess.session_id);
                  return (
                    <div
                      key={sess.session_id}
                      role="button"
                      tabIndex={0}
                      onClick={() => {
                        setSelectedSessionId((prev) =>
                          prev === sess.session_id ? null : sess.session_id,
                        );
                        setSelectedLogId(null);
                      }}
                      onKeyDown={(e) => {
                        if (e.key === "Enter" || e.key === " ") {
                          e.preventDefault();
                          setSelectedSessionId((prev) =>
                            prev === sess.session_id ? null : sess.session_id,
                          );
                          setSelectedLogId(null);
                        }
                      }}
                      className={`cursor-pointer px-4 py-3 transition ${
                        isSelected
                          ? "bg-sky-500/10 ring-1 ring-inset ring-sky-500/40"
                          : "hover:bg-zinc-800/40"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-2">
                        <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                          {isActive && (
                            <span
                              title="Active job running in this session"
                              className="h-2 w-2 animate-pulse rounded-full bg-emerald-400"
                            />
                          )}
                          <SourceBadge sourceId={sess.source_id} sourceType={sess.source_type} />
                          <span className="rounded bg-zinc-800/90 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                            {sess.profile_id}
                          </span>
                          <span className="font-mono text-[11px] text-zinc-500">
                            {sess.provider_instance_id}
                          </span>
                        </div>
                        <StatusBadge status={sess.last_status} />
                      </div>

                      <div className="mt-2 flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px]">
                        <span className="text-zinc-200" title={sess.session_id}>
                          sid: {shortId(sess.session_id, 10, 6)}
                        </span>
                        <CopyButton value={sess.session_id} label="copy" />
                        {sess.provider_conversation_id && (
                          <span
                            className="rounded border border-violet-500/30 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-violet-300"
                            title={`Provider conversation ID: ${sess.provider_conversation_id}`}
                          >
                            conv: {shortId(sess.provider_conversation_id, 8, 4)}
                          </span>
                        )}
                      </div>

                      {sess.title && (
                        <p className="mt-1.5 line-clamp-1 text-xs font-medium text-zinc-100">
                          {sess.title}
                        </p>
                      )}

                      {sess.last_prompt_preview && (
                        <p className="mt-1 line-clamp-2 text-xs text-zinc-400">
                          {sess.last_prompt_preview}
                        </p>
                      )}

                      <div className="mt-2 flex items-center justify-between text-[11px] text-zinc-500">
                        <span className="font-mono tabular-nums">
                          {sess.request_count} {sess.request_count === 1 ? "turn" : "turns"}
                          {sess.total_input_tokens + sess.total_output_tokens > 0 &&
                            ` · ${formatTokens(sess.total_input_tokens)}/${formatTokens(sess.total_output_tokens)} tok`}
                        </span>
                        <span title={sess.updated_at}>
                          {formatRelativeTime(sess.updated_at, nowMs)}
                        </span>
                      </div>
                    </div>
                  );
                })
              )}
            </div>
          </div>

          {/* Right Pane: Live Logs + Log Inspector */}
          <div className="flex flex-col gap-4 lg:col-span-8">
            {selectedSession && (
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-sky-500/30 bg-sky-950/20 px-4 py-3">
                <div className="min-w-0">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-semibold text-sky-200">
                      {selectedSession.title ?? "Session Timeline"}
                    </span>
                    <SourceBadge
                      sourceId={selectedSession.source_id}
                      sourceType={selectedSession.source_type}
                    />
                    <span className="rounded bg-zinc-900 px-1.5 py-0.5 font-mono text-[11px] text-zinc-300">
                      {selectedSession.profile_id} · {selectedSession.provider_instance_id}
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-x-4 gap-y-1 font-mono text-[11px] text-zinc-300">
                    <span className="inline-flex items-center gap-1">
                      session_id: {selectedSession.session_id}
                      <CopyButton value={selectedSession.session_id} />
                    </span>
                    {selectedSession.provider_conversation_id && (
                      <span className="inline-flex items-center gap-1 text-violet-300">
                        provider_conversation_id: {selectedSession.provider_conversation_id}
                        <CopyButton value={selectedSession.provider_conversation_id} />
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={() => {
                    setPlaygroundSessionPrefill(selectedSession.session_id);
                    setPlaygroundOpen(true);
                  }}
                  className="inline-flex items-center gap-1.5 rounded-md border border-sky-500/40 bg-sky-500/15 px-2.5 py-1 text-xs font-medium text-sky-100 hover:bg-sky-500/25"
                >
                  <Terminal className="h-3.5 w-3.5" />
                  Resume in Playground
                </button>
              </div>
            )}

            <div className="flex flex-1 flex-col overflow-hidden rounded-xl border border-zinc-800/90 bg-zinc-900/30">
              <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-2.5">
                <div className="flex items-center gap-2">
                  <Activity className="h-4 w-4 text-emerald-400" />
                  <h2 className="text-xs font-semibold uppercase tracking-wider text-zinc-300">
                    Execution Logs ({filteredLogs.length})
                  </h2>
                </div>
                <span className="text-[11px] text-zinc-500">
                  Click any row to inspect prompt, session IDs, and stderr
                </span>
              </div>

              <div className="flex-1 overflow-auto">
                {loading && filteredLogs.length === 0 ? (
                  <div className="p-8 text-center text-xs text-zinc-500">Loading logs...</div>
                ) : filteredLogs.length === 0 ? (
                  <div className="p-10 text-center text-xs text-zinc-500">
                    No matching logs yet. Requests hitting{" "}
                    <code className="text-zinc-300">/v1/chat/stream</code> or{" "}
                    <code className="text-zinc-300">Playground</code> stream here automatically.
                  </div>
                ) : (
                  <table className="w-full border-collapse text-left text-xs">
                    <thead className="sticky top-0 z-10 border-b border-zinc-800 bg-zinc-950/95 text-[11px] font-medium text-zinc-400">
                      <tr>
                        <th className="px-3.5 py-2.5">Time</th>
                        <th className="px-3 py-2.5">Status</th>
                        <th className="px-3 py-2.5">Source / Profile</th>
                        <th className="px-3 py-2.5">Session</th>
                        <th className="px-3 py-2.5">Prompt / Error</th>
                        <th className="px-3 py-2.5 text-right">Duration</th>
                        <th className="px-3.5 py-2.5 text-right">Tokens</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/60">
                      {filteredLogs.map((log) => {
                        const isSelected = selectedLogId === log.id;
                        const isFresh = Boolean(freshLogIds[log.id]);
                        return (
                          <tr
                            key={log.id}
                            onClick={() =>
                              setSelectedLogId((prev) => (prev === log.id ? null : log.id))
                            }
                            className={`cursor-pointer transition ${
                              isFresh ? "animate-row-flash" : ""
                            } ${isSelected ? "bg-zinc-800/70" : "hover:bg-zinc-800/35"}`}
                          >
                            <td
                              className="whitespace-nowrap px-3.5 py-2.5 font-mono text-[11px] text-zinc-400"
                              title={log.created_at}
                            >
                              {formatClockTime(log.created_at)}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5">
                              <StatusBadge status={log.status} />
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5">
                              <div className="flex items-center gap-1.5">
                                <SourceBadge
                                  sourceId={log.source_id}
                                  sourceType={log.source_type}
                                />
                                <span className="font-mono text-[11px] text-zinc-300">
                                  {log.profile_id}
                                </span>
                                {log.source_feature && (
                                  <span className="rounded bg-zinc-800 px-1 py-0.5 text-[10px] text-zinc-400">
                                    {log.source_feature}
                                  </span>
                                )}
                              </div>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px]">
                              {log.session_id ? (
                                <button
                                  type="button"
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setSelectedSessionId(log.session_id);
                                  }}
                                  className="text-sky-300 hover:underline"
                                  title={`Filter session ${log.session_id}`}
                                >
                                  {shortId(log.session_id, 8, 4)}
                                </button>
                              ) : (
                                <span className="text-zinc-600">—</span>
                              )}
                              {log.provider_conversation_id && (
                                <div
                                  className="text-[10px] text-violet-300/90"
                                  title={`Provider conversation ID: ${log.provider_conversation_id}`}
                                >
                                  conv:{shortId(log.provider_conversation_id, 6, 4)}
                                </div>
                              )}
                            </td>
                            <td className="max-w-xs px-3 py-2.5">
                              <div className="truncate text-zinc-200">
                                {log.prompt_preview || <span className="text-zinc-500">—</span>}
                              </div>
                              {log.error_message && (
                                <div className="mt-0.5 truncate font-mono text-[11px] text-rose-300">
                                  {log.error_message}
                                </div>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 text-right font-mono text-[11px] tabular-nums text-zinc-300">
                              {formatDurationMs(log.duration_ms)}
                            </td>
                            <td className="whitespace-nowrap px-3.5 py-2.5 text-right font-mono text-[11px] tabular-nums text-zinc-400">
                              {log.input_tokens !== null || log.output_tokens !== null
                                ? `${formatTokens(log.input_tokens)} / ${formatTokens(log.output_tokens)}`
                                : "—"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                )}
              </div>
            </div>

            {/* Selected Log Inspector */}
            {selectedLog && (
              <div className="rounded-xl border border-zinc-800 bg-zinc-900/70 p-4">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 pb-3">
                  <div className="flex flex-wrap items-center gap-2">
                    <StatusBadge status={selectedLog.status} />
                    <span className="font-mono text-xs text-zinc-200">req: {selectedLog.id}</span>
                    <CopyButton value={selectedLog.id} label="copy id" />
                    <span className="font-mono text-[11px] text-zinc-400">
                      {selectedLog.provider_instance_id} · exit {selectedLog.exit_code ?? "—"} ·{" "}
                      {formatDurationMs(selectedLog.duration_ms)}
                    </span>
                  </div>
                  <div className="flex items-center gap-2">
                    {selectedLog.session_id && (
                      <button
                        type="button"
                        onClick={() => setSelectedSessionId(selectedLog.session_id)}
                        className="rounded border border-sky-500/30 bg-sky-500/10 px-2 py-1 text-[11px] text-sky-200 hover:bg-sky-500/20"
                      >
                        Filter session
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setSelectedLogId(null)}
                      className="rounded p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-100"
                      aria-label="Close log inspector"
                    >
                      <X className="h-4 w-4" />
                    </button>
                  </div>
                </div>

                <div className="mt-3 grid gap-3 sm:grid-cols-2">
                  <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
                    <div className="text-[11px] font-medium text-zinc-400">Session Identifiers</div>
                    <div className="mt-1.5 space-y-1 font-mono text-[11px]">
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-zinc-500">session_id:</span>
                        <span className="truncate text-sky-300">
                          {selectedLog.session_id ?? "—"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-zinc-500">provider_conversation_id:</span>
                        <span className="truncate text-violet-300">
                          {selectedLog.provider_conversation_id ?? "—"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-zinc-500">actor_key:</span>
                        <span className="truncate text-amber-300">
                          {selectedLog.actor_key ?? "—"}
                        </span>
                      </div>
                      <div className="flex items-center justify-between gap-2">
                        <span className="text-zinc-500">created_at (UTC):</span>
                        <span className="text-zinc-300">{selectedLog.created_at}</span>
                      </div>
                    </div>
                  </div>

                  <div className="rounded-lg border border-zinc-800 bg-zinc-950/70 p-3">
                    <div className="text-[11px] font-medium text-zinc-400">Prompt Preview</div>
                    <pre className="mt-1.5 max-h-24 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-zinc-200">
                      {selectedLog.prompt_preview ?? "—"}
                    </pre>
                  </div>
                </div>

                {(selectedLog.error_message || selectedLog.stderr_tail) && (
                  <div className="mt-3 rounded-lg border border-rose-500/30 bg-rose-950/30 p-3">
                    <div className="text-[11px] font-medium text-rose-300">Error &amp; Stderr</div>
                    {selectedLog.error_message && (
                      <p className="mt-1 font-mono text-xs text-rose-200">
                        {selectedLog.error_message}
                      </p>
                    )}
                    {selectedLog.stderr_tail && (
                      <pre className="mt-2 max-h-36 overflow-auto whitespace-pre-wrap rounded bg-zinc-950/80 p-2.5 font-mono text-[11px] text-zinc-300">
                        {selectedLog.stderr_tail}
                      </pre>
                    )}
                  </div>
                )}
              </div>
            )}
          </div>
        </section>
      </main>

      <PlaygroundDrawer
        key={`${playgroundOpen}-${playgroundSessionPrefill}`}
        open={playgroundOpen}
        onClose={() => setPlaygroundOpen(false)}
        providers={status?.providers ?? []}
        initialSessionId={playgroundSessionPrefill}
        onSessionResolved={(sid) => setSelectedSessionId(sid)}
      />
    </div>
  );
}
export default App;
