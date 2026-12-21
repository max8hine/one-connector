import { useState } from "react";
import { Check, Copy, MessageSquareText, Shield, Terminal, Trash2, Volume2 } from "lucide-react";
import type { SessionSummary } from "@one-connector/contracts";
import { formatRelativeTime, formatTokens } from "../format";
import { getStatusSurface } from "./statusStyles";

interface SessionCardProps {
  session: SessionSummary;
  isSelected: boolean;
  isActive: boolean;
  isConfirmingDelete: boolean;
  isDeleting: boolean;
  nowMs: number;
  onSelect: () => void;
  onViewTranscript: () => void;
  onResume: () => void;
  onRequestDelete: () => void;
  onConfirmDelete: () => void;
  onCancelDelete: () => void;
}

export function SessionCard({
  session,
  isSelected,
  isActive,
  isConfirmingDelete,
  isDeleting,
  nowMs,
  onSelect,
  onViewTranscript,
  onResume,
  onRequestDelete,
  onConfirmDelete,
  onCancelDelete,
}: SessionCardProps) {
  const [copiedField, setCopiedField] = useState<"session" | "thread" | null>(null);
  const surface = getStatusSurface(session.last_status);
  const isTunnel = session.source_type === "tunnel";
  const isTts = session.provider_instance_id === "tts";
  const ttsMeta = session.tts_meta;
  const hasTokens = session.total_input_tokens + session.total_output_tokens > 0;

  const handleCopy = (field: "session" | "thread", value: string) => (e: React.MouseEvent) => {
    e.stopPropagation();
    void navigator.clipboard.writeText(value).then(() => {
      setCopiedField(field);
      setTimeout(() => setCopiedField((prev) => (prev === field ? null : prev)), 1200);
    });
  };

  return (
    <article
      role="button"
      tabIndex={0}
      onClick={onSelect}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") {
          e.preventDefault();
          onSelect();
        }
      }}
      title={`Last status: ${surface.label}`}
      className={`group relative cursor-pointer rounded-xl border p-3 transition ${
        isSelected ? surface.selectedCard : surface.card
      }`}
    >
      <div className="flex items-start gap-2.5">
        {/* Card Icon (TTS vs Tunnel vs Local source) */}
        <div
          title={
            isTts
              ? `TTS request (${isTunnel ? "Cloudflare Tunnel" : "Local"})`
              : isTunnel
                ? "Source type: Cloudflare Tunnel (external client app)"
                : "Source type: Local (Playground or localhost client)"
          }
          className={`mt-0.5 flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
            isTts
              ? "border-violet-200/90 bg-violet-100/75 text-violet-700"
              : isTunnel
                ? "border-sky-200/90 bg-sky-100/75 text-sky-700"
                : "border-zinc-200 bg-white/80 text-zinc-600"
          }`}
        >
          {isTts ? (
            <Volume2 className="h-4 w-4" />
          ) : isTunnel ? (
            <Shield className="h-4 w-4" />
          ) : (
            <Terminal className="h-4 w-4" />
          )}
        </div>

        {/* Title & Metadata */}
        <div className="min-w-0 flex-1">
          <div className="flex items-start justify-between gap-2">
            <div className="min-w-0">
              <div className="flex items-center gap-1.5">
                {isActive && (
                  <span
                    title="Active job running in this session"
                    className="h-2 w-2 shrink-0 animate-pulse rounded-full bg-emerald-500"
                  />
                )}
                <h3
                  title={`Source app: ${session.source_id} (${isTunnel ? "external tunnel client" : "local client"})`}
                  className="truncate text-sm font-semibold tracking-tight text-zinc-900"
                >
                  {session.source_id}
                </h3>
              </div>

              <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[11px]">
                <span
                  title={
                    isTts
                      ? "Provider: tts — stateless speech synthesis request"
                      : `Provider: ${session.provider_instance_id} — AI CLI backend executing requests`
                  }
                  className={isTts ? "font-medium text-violet-700" : "text-zinc-500"}
                >
                  {session.provider_instance_id}
                </span>
                {isTts && ttsMeta?.voice && (
                  <span className="rounded border border-violet-200/80 bg-white/80 px-1.5 py-0.2 text-[10px] text-violet-700">
                    {ttsMeta.voice}
                  </span>
                )}
                {isTts && (
                  <span className="inline-flex items-center gap-0.5 text-[10px] text-zinc-500">
                    {isTunnel ? (
                      <Shield className="h-2.5 w-2.5 text-sky-600" />
                    ) : (
                      <Terminal className="h-2.5 w-2.5 text-zinc-400" />
                    )}
                    {isTunnel ? "tunnel" : "local"}
                  </span>
                )}
              </div>
            </div>

            {/* Delete action */}
            <div className="flex shrink-0 items-center gap-1" onClick={(e) => e.stopPropagation()}>
              {isConfirmingDelete ? (
                <div className="flex items-center gap-1">
                  <button
                    type="button"
                    disabled={isDeleting}
                    onClick={onConfirmDelete}
                    className="rounded border border-rose-300 bg-rose-600 px-1.5 py-0.5 text-[10px] font-medium text-white transition hover:bg-rose-700 disabled:opacity-50"
                  >
                    {isDeleting ? "..." : "Delete"}
                  </button>
                  <button
                    type="button"
                    disabled={isDeleting}
                    onClick={onCancelDelete}
                    className="rounded border border-zinc-200 bg-white px-1.5 py-0.5 text-[10px] font-medium text-zinc-600 transition hover:bg-zinc-100"
                  >
                    Cancel
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={isDeleting}
                  onClick={onRequestDelete}
                  title="Delete session"
                  aria-label={`Delete session ${session.session_id}`}
                  className="rounded p-1 text-zinc-400 opacity-75 transition hover:bg-rose-100/70 hover:text-rose-700 group-hover:opacity-100"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}
            </div>
          </div>

          {session.title && (
            <p className="mt-2 line-clamp-1 text-xs font-medium text-zinc-900">{session.title}</p>
          )}

          {/* Quick Actions: Session ID, Thread ID, Resume in Playground */}
          <div
            className="mt-2.5 flex flex-wrap items-center gap-1.5"
            onClick={(e) => e.stopPropagation()}
          >
            <button
              type="button"
              onClick={handleCopy("session", session.session_id)}
              title={`Copy Session ID: ${session.session_id}`}
              className="inline-flex items-center gap-1 rounded-md border border-zinc-200/90 bg-white/85 px-2 py-0.5 font-mono text-[11px] text-zinc-700 transition hover:border-zinc-300 hover:bg-white hover:text-zinc-900"
            >
              {copiedField === "session" ? (
                <Check className="h-3 w-3 text-emerald-600" />
              ) : (
                <Copy className="h-3 w-3 text-zinc-400" />
              )}
              <span>{copiedField === "session" ? "Copied" : "Session ID"}</span>
            </button>

            {session.provider_conversation_id && (
              <button
                type="button"
                onClick={handleCopy("thread", session.provider_conversation_id)}
                title={`Copy Thread ID (CLI conversation): ${session.provider_conversation_id}`}
                className="inline-flex items-center gap-1 rounded-md border border-violet-200/90 bg-white/85 px-2 py-0.5 font-mono text-[11px] text-violet-700 transition hover:border-violet-300 hover:bg-violet-50"
              >
                {copiedField === "thread" ? (
                  <Check className="h-3 w-3 text-emerald-600" />
                ) : (
                  <Copy className="h-3 w-3 text-violet-400" />
                )}
                <span>{copiedField === "thread" ? "Copied" : "Thread ID"}</span>
              </button>
            )}

            <button
              type="button"
              onClick={(e) => {
                e.stopPropagation();
                onViewTranscript();
              }}
              title={isTts ? "Open TTS request details and input text" : "Open full conversation transcript"}
              className={`inline-flex items-center gap-1 rounded-md border bg-white/85 px-2 py-0.5 text-[11px] font-medium transition ${
                isTts
                  ? "border-violet-200/90 text-violet-700 hover:border-violet-300 hover:bg-violet-50"
                  : "border-emerald-200/90 text-emerald-700 hover:border-emerald-300 hover:bg-emerald-50"
              }`}
            >
              {isTts ? <Volume2 className="h-3 w-3" /> : <MessageSquareText className="h-3 w-3" />}
              <span>{isTts ? "Details" : "Transcript"}</span>
            </button>

            {!isTts && (
              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onResume();
                }}
                title="Resume this session in Playground"
                className="inline-flex items-center gap-1 rounded-md border border-sky-200/90 bg-white/85 px-2 py-0.5 text-[11px] font-medium text-sky-700 transition hover:border-sky-300 hover:bg-sky-50"
              >
                <Terminal className="h-3 w-3" />
                <span>Playground</span>
              </button>
            )}
          </div>

          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 border-t border-black/5 pt-2 text-[11px] text-zinc-600">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono tabular-nums">
              {isTts ? (
                <span>
                  {ttsMeta?.inputChars !== undefined
                    ? `${ttsMeta.inputChars.toLocaleString()} chars`
                    : "speech"}
                </span>
              ) : (
                <span>
                  {session.request_count} {session.request_count === 1 ? "turn" : "turns"}
                </span>
              )}
              {hasTokens && (
                <span
                  title={`Input tokens (prompt/context): ${session.total_input_tokens.toLocaleString()} · Output tokens (model reply): ${session.total_output_tokens.toLocaleString()}`}
                  className="text-zinc-500"
                >
                  · {formatTokens(session.total_input_tokens)} in /{" "}
                  {formatTokens(session.total_output_tokens)} out
                </span>
              )}
            </div>

            <span title={`Updated at (UTC): ${session.updated_at}`} className="text-zinc-500">
              {formatRelativeTime(session.updated_at, nowMs)}
            </span>
          </div>
        </div>
      </div>
    </article>
  );
}
