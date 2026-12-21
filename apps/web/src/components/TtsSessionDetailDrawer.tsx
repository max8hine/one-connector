import { useCallback, useEffect, useState } from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Loader2,
  RefreshCw,
  Shield,
  Terminal,
  Trash2,
  Volume2,
  X,
} from "lucide-react";
import type { SessionDetailResponse } from "@one-connector/contracts";
import { deleteSession, getSessionDetail } from "../api";
import { formatClockTime, formatDurationMs, formatTokens } from "../format";
import { getStatusSurface } from "./statusStyles";

interface TtsSessionDetailDrawerProps {
  sessionId: string | null;
  onClose: () => void;
  onDeleted: (sessionId: string) => void;
}

function formatBytes(bytes: number | null | undefined): string {
  if (bytes === null || bytes === undefined) return "—";
  if (bytes < 1_024) return `${bytes} B`;
  if (bytes < 1_024 * 1_024) return `${(bytes / 1_024).toFixed(1)} KB`;
  return `${(bytes / (1_024 * 1_024)).toFixed(2)} MB`;
}

function CopyButton({ value, label }: { value: string; label?: string }) {
  const [copied, setCopied] = useState(false);

  const handleCopy = () => {
    void navigator.clipboard.writeText(value).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    });
  };

  return (
    <button
      type="button"
      onClick={handleCopy}
      title={`Copy ${label ?? value}`}
      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-zinc-500 transition hover:bg-zinc-100 hover:text-zinc-900"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
      {label ? <span>{copied ? "Copied" : label}</span> : null}
    </button>
  );
}

export function TtsSessionDetailDrawer({
  sessionId,
  onClose,
  onDeleted,
}: TtsSessionDetailDrawerProps) {
  const [detail, setDetail] = useState<SessionDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [deleting, setDeleting] = useState(false);
  const [copiedText, setCopiedText] = useState(false);

  const load = useCallback(async (sid: string) => {
    setLoading(true);
    try {
      const res = await getSessionDetail(sid);
      setDetail(res);
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load TTS session details");
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!sessionId) {
      setDetail(null);
      setError(null);
      return;
    }
    void load(sessionId);
  }, [sessionId, load]);

  if (!sessionId) return null;

  const turn = detail?.turns[0];
  const spokenText = turn?.userPrompt ?? "";
  const wordCount = spokenText.trim().length > 0 ? spokenText.trim().split(/\s+/).length : 0;
  const charCount = detail?.tts?.inputChars ?? spokenText.length;
  const effectiveStatus =
    detail?.lastStatus ??
    (turn?.status && turn.status !== "running" ? turn.status : null);
  const surface = getStatusSurface(effectiveStatus);
  const isTunnel = detail?.sourceType === "tunnel";
  const hasTokens =
    detail !== null && (detail.totalInputTokens > 0 || detail.totalOutputTokens > 0);

  const handleCopyText = () => {
    if (!spokenText) return;
    void navigator.clipboard.writeText(spokenText).then(() => {
      setCopiedText(true);
      setTimeout(() => setCopiedText(false), 1_500);
    });
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await deleteSession(sessionId);
      onDeleted(sessionId);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to delete TTS session");
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-zinc-900/25 backdrop-blur-[1px]">
      <div className="flex h-full w-full max-w-2xl flex-col border-l border-zinc-200 bg-white shadow-2xl">
        {/* Header */}
        <div className="flex items-start justify-between gap-3 border-b border-zinc-200 bg-zinc-50/80 px-5 py-3.5">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-violet-200 bg-violet-100/80 text-violet-700">
                <Volume2 className="h-3.5 w-3.5" />
              </div>
              <h2 className="text-sm font-semibold text-zinc-900">TTS Request Details</h2>
              {effectiveStatus && (
                <span
                  className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${surface.badge}`}
                >
                  <span className={`h-1.5 w-1.5 rounded-full ${surface.dot}`} />
                  {surface.label}
                </span>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-zinc-500">
              {detail?.sourceId && (
                <span className="inline-flex items-center gap-1 text-zinc-700">
                  {isTunnel ? (
                    <Shield className="h-3 w-3 text-sky-600" />
                  ) : (
                    <Terminal className="h-3 w-3 text-zinc-500" />
                  )}
                  {detail.sourceId}
                </span>
              )}
              <span>· {sessionId}</span>
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void load(sessionId)}
              title="Refresh details"
              className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-600 hover:bg-zinc-100"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={handleCopyText}
              disabled={!spokenText}
              title="Copy full text sent to TTS"
              className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50"
            >
              {copiedText ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Copy className="h-3.5 w-3.5 text-zinc-500" />
              )}
              <span>{copiedText ? "Copied" : "Copy Text"}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close TTS session drawer"
              className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-600 hover:bg-zinc-100"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>

        {/* Body */}
        <div className="flex-1 space-y-4 overflow-y-auto bg-zinc-50/40 p-5">
          {error && (
            <div className="rounded-lg border border-rose-200 bg-rose-50 px-3 py-2 text-xs text-rose-800">
              {error}
            </div>
          )}

          {loading && !detail ? (
            <div className="flex items-center justify-center gap-2 py-12 text-xs text-zinc-500">
              <Loader2 className="h-4 w-4 animate-spin" />
              Loading TTS request...
            </div>
          ) : detail ? (
            <>
              {detail.errorMessage && (
                <div className="flex items-start gap-2 rounded-lg border border-rose-200 bg-rose-50 px-3.5 py-2.5 text-xs text-rose-800">
                  <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-600" />
                  <span className="break-words font-mono">{detail.errorMessage}</span>
                </div>
              )}

              {/* Summary metrics */}
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                <div className="rounded-lg border border-zinc-200 bg-white p-3">
                  <div className="text-[11px] font-medium text-zinc-500">Voice</div>
                  <div className="mt-1 font-mono text-sm font-semibold text-violet-700">
                    {detail.tts?.voice ?? "—"}
                  </div>
                </div>
                <div className="rounded-lg border border-zinc-200 bg-white p-3">
                  <div className="text-[11px] font-medium text-zinc-500">Model</div>
                  <div className="mt-1 truncate font-mono text-xs font-medium text-zinc-900">
                    {detail.tts?.model ?? "—"}
                  </div>
                </div>
                <div className="rounded-lg border border-zinc-200 bg-white p-3">
                  <div className="text-[11px] font-medium text-zinc-500">Format</div>
                  <div className="mt-1 font-mono text-sm font-semibold uppercase text-zinc-900">
                    {detail.tts?.format ?? "—"}
                  </div>
                </div>
                <div className="rounded-lg border border-zinc-200 bg-white p-3">
                  <div className="text-[11px] font-medium text-zinc-500">Duration</div>
                  <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-zinc-900">
                    {formatDurationMs(detail.durationMs)}
                  </div>
                </div>
                <div className="rounded-lg border border-zinc-200 bg-white p-3">
                  <div className="text-[11px] font-medium text-zinc-500">Input Length</div>
                  <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-zinc-900">
                    {charCount.toLocaleString()}{" "}
                    <span className="text-xs font-normal text-zinc-500">chars</span>
                  </div>
                </div>
                <div className="rounded-lg border border-zinc-200 bg-white p-3">
                  <div className="text-[11px] font-medium text-zinc-500">Audio Size</div>
                  <div className="mt-1 font-mono text-sm font-semibold tabular-nums text-zinc-900">
                    {formatBytes(detail.tts?.audioBytes)}
                  </div>
                </div>
              </div>

              {/* Spoken Text Hero Section */}
              <section className="rounded-xl border border-violet-200/80 bg-white shadow-xs">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-violet-100 bg-violet-50/50 px-4 py-2.5">
                  <div className="flex items-center gap-2">
                    <Volume2 className="h-3.5 w-3.5 text-violet-600" />
                    <h3 className="text-xs font-semibold uppercase tracking-wider text-violet-900">
                      Text Sent to TTS
                    </h3>
                  </div>
                  <div className="flex items-center gap-2 font-mono text-[11px] text-zinc-500">
                    <span>
                      {charCount.toLocaleString()} chars · {wordCount.toLocaleString()}{" "}
                      {wordCount === 1 ? "word" : "words"}
                    </span>
                    {spokenText && <CopyButton value={spokenText} label="Copy" />}
                  </div>
                </div>

                {detail.tts?.previewOnly && (
                  <div className="border-b border-amber-100 bg-amber-50/70 px-4 py-2 text-[11px] text-amber-800">
                    Historical request: only the 160-character preview was stored before full TTS
                    session tracking was enabled.
                  </div>
                )}

                <div className="p-4">
                  {spokenText ? (
                    <p className="whitespace-pre-wrap break-words text-sm leading-relaxed text-zinc-900">
                      {spokenText}
                    </p>
                  ) : (
                    <p className="text-xs italic text-zinc-400">No text recorded for this request.</p>
                  )}
                </div>
              </section>

              {/* Identifiers & Timing */}
              <section className="rounded-xl border border-zinc-200 bg-white p-4">
                <h3 className="text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
                  Request Metadata
                </h3>
                <div className="mt-2.5 space-y-1.5 font-mono text-[11px]">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-500">session_id:</span>
                    <div className="flex min-w-0 items-center gap-1">
                      <span className="truncate text-zinc-800">{detail.sessionId}</span>
                      <CopyButton value={detail.sessionId} />
                    </div>
                  </div>
                  {turn?.requestId && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-500">request_id:</span>
                      <div className="flex min-w-0 items-center gap-1">
                        <span className="truncate text-zinc-800">{turn.requestId}</span>
                        <CopyButton value={turn.requestId} />
                      </div>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-500">source_feature:</span>
                    <span className="truncate text-zinc-800">{detail.sourceFeature ?? "—"}</span>
                  </div>
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-500">actor_key:</span>
                    <span className="truncate text-amber-700">{detail.actorKey ?? "—"}</span>
                  </div>
                  {hasTokens && (
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-zinc-500">tokens (in / out):</span>
                      <span className="tabular-nums text-zinc-800">
                        {formatTokens(detail.totalInputTokens)} in /{" "}
                        {formatTokens(detail.totalOutputTokens)} out
                      </span>
                    </div>
                  )}
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-zinc-500">created_at:</span>
                    <span className="text-zinc-700">
                      {formatClockTime(detail.createdAt)} · {detail.createdAt} UTC
                    </span>
                  </div>
                </div>
              </section>
            </>
          ) : null}
        </div>

        {/* Footer */}
        <div className="flex items-center justify-between border-t border-zinc-200 bg-white px-5 py-3">
          <button
            type="button"
            disabled={deleting}
            onClick={() => void handleDelete()}
            className="inline-flex items-center gap-1.5 rounded-md border border-rose-200 bg-rose-50 px-3 py-1.5 text-xs font-medium text-rose-700 hover:bg-rose-100 disabled:opacity-50"
          >
            <Trash2 className="h-3.5 w-3.5" />
            <span>{deleting ? "Deleting..." : "Delete Session"}</span>
          </button>

          <button
            type="button"
            onClick={onClose}
            className="rounded-md border border-zinc-200 bg-white px-3 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100"
          >
            Close
          </button>
        </div>
      </div>
    </div>
  );
}
