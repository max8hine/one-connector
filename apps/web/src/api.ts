import type {
  AdminEvent,
  AdminSecurityResponse,
  AdminStatusResponse,
  AlertsStatusResponse,
  EffectiveConfigResponse,
  LiveJobSnapshot,
  ProviderStatusSnapshot,
  RequestLogRow,
  RequestStatus,
  SecurityState,
  SessionDetailResponse,
  SessionSummary,
  StreamEvent,
  SummaryMetricsResponse,
  TimeSeriesResponse,
} from "@one-connector/contracts";

async function fetchJson<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, init);
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    throw new Error(text || `Request failed (${res.status})`);
  }
  return (await res.json()) as T;
}

export function getAdminStatus(): Promise<AdminStatusResponse> {
  return fetchJson<AdminStatusResponse>("/admin/status");
}

export function getSummary(params: {
  window: "24h" | "7d";
  source?: string;
  hideLocal?: boolean;
}): Promise<SummaryMetricsResponse> {
  const qs = new URLSearchParams({ window: params.window });
  if (params.source) qs.set("source", params.source);
  if (params.hideLocal) qs.set("hideLocal", "true");
  return fetchJson<SummaryMetricsResponse>(`/admin/summary?${qs.toString()}`);
}

export function getSessions(params: {
  source?: string;
  hideLocal?: boolean;
  limit?: number;
}): Promise<{ sessions: SessionSummary[]; limit: number; offset: number }> {
  const qs = new URLSearchParams();
  if (params.source) qs.set("source", params.source);
  if (params.hideLocal) qs.set("hideLocal", "true");
  qs.set("limit", String(params.limit ?? 100));
  return fetchJson(`/admin/sessions?${qs.toString()}`);
}

export function deleteSession(sessionId: string): Promise<{ ok: boolean; sessionId: string }> {
  return fetchJson(`/admin/sessions/${encodeURIComponent(sessionId)}`, {
    method: "DELETE",
  });
}

export function getSessionDetail(sessionId: string): Promise<SessionDetailResponse> {
  return fetchJson<SessionDetailResponse>(`/admin/sessions/${encodeURIComponent(sessionId)}`);
}

export function getTimeSeries(params: {
  window: "24h" | "7d";
  source?: string;
  hideLocal?: boolean;
}): Promise<TimeSeriesResponse> {
  const qs = new URLSearchParams({ window: params.window });
  if (params.source) qs.set("source", params.source);
  if (params.hideLocal) qs.set("hideLocal", "true");
  return fetchJson<TimeSeriesResponse>(`/admin/timeseries?${qs.toString()}`);
}

export function getEffectiveConfig(): Promise<EffectiveConfigResponse> {
  return fetchJson<EffectiveConfigResponse>("/admin/config");
}

export function getAlertsStatus(): Promise<AlertsStatusResponse> {
  return fetchJson<AlertsStatusResponse>("/admin/alerts/status");
}

export function sendTestAlert(): Promise<{
  ok: boolean;
  reason?: string;
  status: AlertsStatusResponse;
}> {
  return fetchJson("/admin/alerts/test", { method: "POST" });
}

export function getLogs(params: {
  source?: string;
  status?: RequestStatus;
  sessionId?: string;
  hideLocal?: boolean;
  limit?: number;
}): Promise<{ logs: RequestLogRow[]; limit: number; offset: number }> {
  const qs = new URLSearchParams();
  if (params.source) qs.set("source", params.source);
  if (params.status) qs.set("status", params.status);
  if (params.sessionId) qs.set("sessionId", params.sessionId);
  if (params.hideLocal) qs.set("hideLocal", "true");
  qs.set("limit", String(params.limit ?? 100));
  return fetchJson(`/admin/logs?${qs.toString()}`);
}

export function getJobs(): Promise<{
  activeCount: number;
  maxConcurrentJobs: number;
  jobs: LiveJobSnapshot[];
}> {
  return fetchJson("/admin/jobs");
}

export function cancelJob(jobId: string): Promise<{ ok: boolean; jobId: string }> {
  return fetchJson(`/admin/jobs/${encodeURIComponent(jobId)}/cancel`, { method: "POST" });
}

export function probeProvider(providerId: string): Promise<ProviderStatusSnapshot> {
  return fetchJson(`/admin/providers/${encodeURIComponent(providerId)}/probe`, {
    method: "POST",
  });
}

export function getSecurity(limit = 50): Promise<AdminSecurityResponse> {
  return fetchJson<AdminSecurityResponse>(`/admin/security?limit=${limit}`);
}

export function tripSecurityCutoff(
  reason?: string,
): Promise<{ ok: boolean; state: SecurityState }> {
  return fetchJson("/admin/security/cutoff", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(reason ? { reason } : {}),
  });
}

export function resumeSecurityCutoff(): Promise<{ ok: boolean; state: SecurityState }> {
  return fetchJson("/admin/security/resume", { method: "POST" });
}

export function subscribeAdminEvents(handlers: {
  onOpen?: () => void;
  onError?: () => void;
  onEvent: (event: AdminEvent) => void;
}): () => void {
  const es = new EventSource("/admin/events");
  es.onopen = () => handlers.onOpen?.();
  es.onerror = () => handlers.onError?.();
  es.onmessage = (msg) => {
    try {
      const parsed = JSON.parse(msg.data) as AdminEvent;
      handlers.onEvent(parsed);
    } catch {
      // Ignore malformed keepalive or partial frames.
    }
  };
  return () => {
    es.close();
  };
}

export async function streamPlaygroundTurn(
  input: {
    provider: string;
    userPrompt: string;
    sessionId?: string;
    generateTitle?: boolean;
    generateFollowUps?: boolean;
  },
  callbacks: {
    signal?: AbortSignal;
    onEvent: (event: StreamEvent) => void;
  },
): Promise<void> {
  const res = await fetch("/admin/playground/stream", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
    signal: callbacks.signal,
  });

  if (!res.ok || !res.body) {
    const text = await res.text().catch(() => "");
    throw new Error(text || `Playground request failed (${res.status})`);
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let newlineIndex = buffer.indexOf("\n");
    while (newlineIndex !== -1) {
      const line = buffer.slice(0, newlineIndex).trim();
      buffer = buffer.slice(newlineIndex + 1);

      if (line.startsWith("data:")) {
        const rawJson = line.slice(5).trim();
        if (rawJson.length > 0) {
          try {
            callbacks.onEvent(JSON.parse(rawJson) as StreamEvent);
          } catch {
            // Ignore partial JSON lines.
          }
        }
      }
      newlineIndex = buffer.indexOf("\n");
    }
  }
}
