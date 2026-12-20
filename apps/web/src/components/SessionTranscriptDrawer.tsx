import { useCallback, useEffect, useState } from "react";
import {
  Check,
  Copy,
  Loader2,
  MessageSquareText,
  RefreshCw,
  Terminal,
  Trash2,
  X,
} from "lucide-react";
import type { SessionDetailResponse } from "@one-connector/contracts";
import { deleteSession, getSessionDetail } from "../api";
import { formatTokens, shortId } from "../format";

interface SessionTranscriptDrawerProps {
  sessionId: string | null;
  onClose: () => void;
  onOpenPlayground: (sessionId: string) => void;
  onDeleted: (sessionId: string) => void;
}

function buildMarkdownTranscript(detail: SessionDetailResponse): string {
  const lines = [
    `# ${detail.title ?? `Session ${detail.sessionId}`}`,
    "",
    `- **Session ID:** \`${detail.sessionId}\``,
    `- **Provider:** \`${detail.provider}\``,
    `- **Turns:** ${detail.turns.length}`,
    `- **Tokens:** ${detail.totalInputTokens} in / ${detail.totalOutputTokens} out`,
    "",
    "---",
    "",
  ];

  for (const turn of detail.turns) {
    lines.push(`### User (${turn.createdAt})`, "", turn.userPrompt, "");
    lines.push(
      `### Assistant (\`${turn.status}\`)`,
      "",
      turn.assistantResponse ?? "_(no response)_",
      "",
    );
    if (turn.followUps && turn.followUps.length > 0) {
      lines.push("**Suggested follow-ups:**", "");
      for (const prompt of turn.followUps) {
        lines.push(`- ${prompt}`);
      }
      lines.push("");
    }
    lines.push("---", "");
  }

  return lines.join("\n").trimEnd() + "\n";
}

export function SessionTranscriptDrawer({
  sessionId,
  onClose,
  onOpenPlayground,
  onDeleted,
}: SessionTranscriptDrawerProps) {
  const [detail, setDetail] = useState<SessionDetailResponse | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [deleting, setDeleting] = useState(false);

  const load = useCallback(async (sid: string, silent = false) => {
    if (!silent) setLoading(true);
    try {
      const res = await getSessionDetail(sid);
      setDetail(res);
      setError(null);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load session transcript");
    } finally {
      if (!silent) setLoading(false);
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

  // Poll live partial output while an active detached turn is running.
  useEffect(() => {
    if (!sessionId || !detail?.inProgress) return;
    const timer = setInterval(() => {
      void load(sessionId, true);
    }, 1_500);
    return () => clearInterval(timer);
  }, [sessionId, detail?.inProgress, load]);

  if (!sessionId) return null;

  const handleCopyMarkdown = () => {
    if (!detail) return;
    void navigator.clipboard.writeText(buildMarkdownTranscript(detail)).then(() => {
      setCopied(true);
      setTimeout(() => setCopied(false), 1_500);
    });
  };

  const handleDelete = async () => {
    setDeleting(true);
    try {
      await deleteSession(sessionId);
      onDeleted(sessionId);
      onClose();
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to delete session");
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
            <div className="flex items-center gap-2">
              <MessageSquareText className="h-4 w-4 shrink-0 text-sky-600" />
              <h2 className="truncate text-sm font-semibold text-zinc-900">
                {detail?.title ?? `Session ${shortId(sessionId)}`}
              </h2>
              {detail?.inProgress && (
                <span className="inline-flex items-center gap-1 rounded-full border border-emerald-200 bg-emerald-50 px-2 py-0.5 text-[10px] font-medium text-emerald-700">
                  <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                  Live
                </span>
              )}
            </div>
            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 font-mono text-[11px] text-zinc-500">
              <span>{sessionId}</span>
              {detail && (
                <>
                  <span>· {detail.provider}</span>
                  <span>
                    · {formatTokens(detail.totalInputTokens)} in /{" "}
                    {formatTokens(detail.totalOutputTokens)} out
                  </span>
                </>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              onClick={() => void load(sessionId)}
              title="Refresh transcript"
              className="rounded-md border border-zinc-200 bg-white p-1.5 text-zinc-600 hover:bg-zinc-100"
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={handleCopyMarkdown}
              disabled={!detail}
              title="Copy transcript as Markdown"
              className="inline-flex items-center gap-1 rounded-md border border-zinc-200 bg-white px-2.5 py-1.5 text-xs font-medium text-zinc-700 hover:bg-zinc-100 disabled:opacity-50"
            >
              {copied ? (
                <Check className="h-3.5 w-3.5 text-emerald-600" />
              ) : (
                <Copy className="h-3.5 w-3.5 text-zinc-500" />
              )}
              <span>{copied ? "Copied" : "Markdown"}</span>
            </button>
            <button
              type="button"
              onClick={onClose}
              aria-label="Close transcript drawer"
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
              Loading conversation...
            </div>
          ) : detail && detail.turns.length === 0 ? (
            <div className="py-12 text-center text-xs text-zinc-500">
              No turns recorded for this session yet.
            </div>
          ) : (
            detail?.turns.map((turn) => (
              <div key={turn.requestId} className="space-y-2.5">
                {/* User bubble */}
                <div className="flex justify-end">
                  <div className="max-w-[85%] rounded-2xl rounded-tr-sm border border-sky-200 bg-sky-50 px-3.5 py-2.5 text-xs text-zinc-900 shadow-xs">
                    <div className="mb-1 flex items-center justify-between gap-3 text-[10px] font-medium uppercase tracking-wider text-sky-700">
                      <span>User</span>
                      <span className="font-mono normal-case text-sky-600/80">
                        {turn.createdAt}
                      </span>
                    </div>
                    <p className="whitespace-pre-wrap break-words leading-relaxed">
                      {turn.userPrompt}
                    </p>
                  </div>
                </div>

                {/* Assistant bubble */}
                <div className="flex justify-start">
                  <div className="max-w-[90%] rounded-2xl rounded-tl-sm border border-zinc-200 bg-white px-3.5 py-2.5 text-xs text-zinc-900 shadow-xs">
                    <div className="mb-1 flex items-center justify-between gap-3 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                      <span>Assistant</span>
                      <span
                        className={`rounded px-1.5 py-0.5 font-mono text-[10px] normal-case ${
                          turn.status === "success"
                            ? "bg-emerald-50 text-emerald-700"
                            : turn.status === "running"
                              ? "bg-sky-50 text-sky-700"
                              : "bg-rose-50 text-rose-700"
                        }`}
                      >
                        {turn.status}
                      </span>
                    </div>
                    {turn.assistantResponse ? (
                      <p className="whitespace-pre-wrap break-words leading-relaxed">
                        {turn.assistantResponse}
                      </p>
                    ) : turn.status === "running" ? (
                      <p className="flex items-center gap-1.5 italic text-zinc-500">
                        <Loader2 className="h-3 w-3 animate-spin" />
                        Generating response...
                      </p>
                    ) : (
                      <p className="italic text-zinc-400">No assistant output recorded.</p>
                    )}
                    {turn.followUps && turn.followUps.length > 0 && (
                      <div className="mt-2.5 flex flex-wrap gap-1.5 border-t border-zinc-100 pt-2">
                        {turn.followUps.map((prompt) => (
                          <span
                            key={prompt}
                            className="rounded-full border border-zinc-200 bg-zinc-50 px-2 py-0.5 text-[11px] text-zinc-600"
                          >
                            {prompt}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                </div>
              </div>
            ))
          )}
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
            onClick={() => {
              onOpenPlayground(sessionId);
              onClose();
            }}
            className="inline-flex items-center gap-1.5 rounded-md border border-sky-200 bg-sky-600 px-3 py-1.5 text-xs font-medium text-white hover:bg-sky-700"
          >
            <Terminal className="h-3.5 w-3.5" />
            <span>Continue in Playground</span>
          </button>
        </div>
      </div>
    </div>
  );
}
