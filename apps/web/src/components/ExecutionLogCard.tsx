import { useState } from "react";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Clock,
  Copy,
  Shield,
  Terminal,
} from "lucide-react";
import type { RequestLogRow } from "@one-connector/contracts";
import { formatClockTime, formatDurationMs, formatTokens, shortId } from "../format";
import { getStatusSurface } from "./statusStyles";

interface ExecutionLogCardProps {
  log: RequestLogRow;
  isExpanded: boolean;
  isFresh: boolean;
  showSessionContext: boolean;
  onToggleExpand: () => void;
  onSelectSession: (sessionId: string) => void;
}

function InlineCopy({ value, label }: { value: string; label?: string }) {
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
      className="inline-flex items-center gap-1 rounded px-1 py-0.5 text-[11px] text-zinc-500 transition hover:bg-black/5 hover:text-zinc-900"
    >
      {copied ? <Check className="h-3 w-3 text-emerald-600" /> : <Copy className="h-3 w-3" />}
      {label ? <span>{label}</span> : null}
    </button>
  );
}

export function ExecutionLogCard({
  log,
  isExpanded,
  isFresh,
  showSessionContext,
  onToggleExpand,
  onSelectSession,
}: ExecutionLogCardProps) {
  const surface = getStatusSurface(log.status);
  const isTunnel = log.source_type === "tunnel";
  const hasTokens = log.input_tokens !== null || log.output_tokens !== null;

  return (
    <article
      className={`rounded-xl border transition ${isFresh ? "animate-row-flash" : ""} ${
        isExpanded ? surface.selectedCard : surface.card
      }`}
    >
      {/* Messenger-style main prompt body */}
      <div
        role="button"
        tabIndex={0}
        onClick={onToggleExpand}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault();
            onToggleExpand();
          }
        }}
        className="cursor-pointer px-4 py-3"
      >
        {/* Prompt focus */}
        <p
          className={`whitespace-pre-wrap break-words text-sm leading-relaxed text-zinc-900 ${
            isExpanded ? "" : "line-clamp-4"
          }`}
        >
          {(isExpanded && log.full_prompt) || log.prompt_preview || log.full_prompt || (
            <span className="italic text-zinc-400">No prompt preview</span>
          )}
        </p>

        {/* Inline error summary if failed */}
        {log.error_message && (
          <div className="mt-2 flex items-start gap-1.5 rounded-lg border border-rose-200/80 bg-white/75 px-2.5 py-1.5 font-mono text-xs text-rose-700">
            <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-600" />
            <span className={isExpanded ? "break-words" : "line-clamp-2"}>{log.error_message}</span>
          </div>
        )}

        {/* Compact messenger-style metadata footer */}
        <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-zinc-500">
          <div className="flex flex-wrap items-center gap-2 font-mono">
            <span title={`Timestamp (UTC): ${log.created_at}`}>
              {formatClockTime(log.created_at)}
            </span>
            <span className="text-zinc-300">·</span>
            <span
              title="Execution duration"
              className="inline-flex items-center gap-1 tabular-nums text-zinc-600"
            >
              <Clock className="h-3 w-3 text-zinc-400" />
              {formatDurationMs(log.duration_ms)}
            </span>

            {showSessionContext && (
              <>
                <span className="text-zinc-300">·</span>
                <span
                  title={`Source app: ${log.source_id} (${isTunnel ? "Cloudflare Tunnel" : "Local"})`}
                  className="inline-flex items-center gap-1 text-zinc-700"
                >
                  {isTunnel ? (
                    <Shield className="h-3 w-3 text-sky-600" />
                  ) : (
                    <Terminal className="h-3 w-3 text-zinc-500" />
                  )}
                  {log.source_id}
                </span>
                {log.session_id && (
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onSelectSession(log.session_id!);
                    }}
                    title={`Filter to session ${log.session_id}`}
                    className="font-medium text-sky-700 hover:underline"
                  >
                    {shortId(log.session_id, 6, 4)}
                  </button>
                )}
              </>
            )}
          </div>

          <span className="inline-flex items-center gap-1 text-[11px] font-medium text-zinc-500">
            <span>{isExpanded ? "Hide details" : "Details"}</span>
            {isExpanded ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </span>
        </div>
      </div>

      {/* Merged Details Section */}
      {isExpanded && (
        <div className="border-t border-black/10 bg-white/75 px-4 py-3 text-xs backdrop-blur-[1px]">
          <div className="flex flex-wrap items-center justify-between gap-2 pb-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-[11px] font-medium ${surface.badge}`}
              >
                <span className={`h-1.5 w-1.5 rounded-full ${surface.dot}`} />
                {log.status}
              </span>
              <span className="font-mono text-[11px] text-zinc-700">req: {log.id}</span>
              <InlineCopy value={log.id} label="copy" />
            </div>

            <div className="flex flex-wrap items-center gap-2 font-mono text-[11px] text-zinc-600">
              <span
                title={`Provider: ${log.provider_instance_id} — AI CLI backend`}
                className="rounded border border-zinc-200 bg-white px-1.5 py-0.5"
              >
                {log.provider_instance_id}
              </span>
              {log.source_feature && (
                <span
                  title="Feature tag sent by the calling application"
                  className="rounded border border-zinc-200 bg-white px-1.5 py-0.5"
                >
                  {log.source_feature}
                </span>
              )}
              <span title="Process exit code">exit {log.exit_code ?? "—"}</span>
            </div>
          </div>

          <div className="grid gap-2.5 sm:grid-cols-2">
            <div className="rounded-lg border border-zinc-200/90 bg-white p-2.5">
              <div className="text-[11px] font-medium text-zinc-500">Identifiers</div>
              <div className="mt-1.5 space-y-1 font-mono text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">session_id:</span>
                  <div className="flex min-w-0 items-center gap-1">
                    {log.session_id ? (
                      <>
                        <button
                          type="button"
                          onClick={() => onSelectSession(log.session_id!)}
                          title={`Filter session ${log.session_id}`}
                          className="truncate text-sky-700 hover:underline"
                        >
                          {log.session_id}
                        </button>
                        <InlineCopy value={log.session_id} />
                      </>
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">conversation_id:</span>
                  <div className="flex min-w-0 items-center gap-1">
                    {log.provider_conversation_id ? (
                      <>
                        <span className="truncate text-violet-700">
                          {log.provider_conversation_id}
                        </span>
                        <InlineCopy value={log.provider_conversation_id} />
                      </>
                    ) : (
                      <span className="text-zinc-400">—</span>
                    )}
                  </div>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">actor_key:</span>
                  <span className="truncate text-amber-700">{log.actor_key ?? "—"}</span>
                </div>
              </div>
            </div>

            <div className="rounded-lg border border-zinc-200/90 bg-white p-2.5">
              <div className="text-[11px] font-medium text-zinc-500">Usage &amp; Timing</div>
              <div className="mt-1.5 space-y-1 font-mono text-[11px]">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">tokens (in / out):</span>
                  <span
                    title={
                      hasTokens
                        ? `Input tokens (prompt/context): ${log.input_tokens?.toLocaleString() ?? "—"} · Output tokens (model reply): ${log.output_tokens?.toLocaleString() ?? "—"}`
                        : "No token usage reported"
                    }
                    className="tabular-nums text-zinc-800"
                  >
                    {hasTokens
                      ? `${formatTokens(log.input_tokens)} in / ${formatTokens(log.output_tokens)} out`
                      : "—"}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">duration:</span>
                  <span className="tabular-nums text-zinc-800">
                    {formatDurationMs(log.duration_ms)}
                  </span>
                </div>
                <div className="flex items-center justify-between gap-2">
                  <span className="text-zinc-500">created_at (UTC):</span>
                  <span className="text-zinc-700">{log.created_at}</span>
                </div>
              </div>
            </div>
          </div>

          {log.stderr_tail && (
            <div className="mt-2.5 rounded-lg border border-rose-200/90 bg-rose-50/70 p-2.5">
              <div className="text-[11px] font-medium text-rose-800">Stderr Tail</div>
              <pre className="mt-1.5 max-h-40 overflow-auto whitespace-pre-wrap rounded border border-rose-200/80 bg-white p-2 font-mono text-[11px] text-zinc-800">
                {log.stderr_tail}
              </pre>
            </div>
          )}
        </div>
      )}
    </article>
  );
}
