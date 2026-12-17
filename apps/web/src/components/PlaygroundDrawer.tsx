import { useRef, useState } from "react";
import { Play, Square, Terminal, X } from "lucide-react";
import type { ProviderStatusSnapshot } from "@one-connector/contracts";
import { streamPlaygroundTurn } from "../api";

interface PlaygroundDrawerProps {
  open: boolean;
  onClose: () => void;
  profiles: string[];
  providers: ProviderStatusSnapshot[];
  initialSessionId?: string;
  initialProfileId?: string;
  initialProvider?: string;
  onSessionResolved?: (sessionId: string) => void;
}

export function PlaygroundDrawer({
  open,
  onClose,
  profiles,
  providers,
  initialSessionId = "",
  initialProfileId = "",
  initialProvider = "",
  onSessionResolved,
}: PlaygroundDrawerProps) {
  const defaultProfile = initialProfileId || profiles[0] || "example";
  const defaultProvider =
    initialProvider ||
    providers.find((p) => p.status === "ready")?.instanceId ||
    providers[0]?.instanceId ||
    "antigravity";

  const [profileId, setProfileId] = useState(defaultProfile);
  const [provider, setProvider] = useState(defaultProvider);
  const [sessionId, setSessionId] = useState(initialSessionId);
  const [userPrompt, setUserPrompt] = useState("");
  const [output, setOutput] = useState("");
  const [metaText, setMetaText] = useState<string | null>(null);
  const [errorText, setErrorText] = useState<string | null>(null);
  const [running, setRunning] = useState(false);
  const abortRef = useRef<AbortController | null>(null);

  if (!open) return null;

  const handleRun = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!userPrompt.trim() || running) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setRunning(true);
    setOutput("");
    setErrorText(null);
    setMetaText(null);

    try {
      await streamPlaygroundTurn(
        {
          profileId,
          provider,
          userPrompt: userPrompt.trim(),
          sessionId: sessionId.trim() || undefined,
        },
        {
          signal: controller.signal,
          onEvent: (event) => {
            if (event.type === "meta") {
              setSessionId(event.sessionId);
              setMetaText(`request=${event.requestId} • session=${event.sessionId}`);
              onSessionResolved?.(event.sessionId);
            } else if (event.type === "delta") {
              setOutput((prev) => prev + event.text);
            } else if (event.type === "done") {
              const usage = event.usage
                ? ` • tokens ${event.usage.inputTokens ?? 0} in / ${event.usage.outputTokens ?? 0} out`
                : "";
              setMetaText(`completed • session=${event.sessionId}${usage}`);
            } else if (event.type === "error") {
              setErrorText(`${event.code}: ${event.message}`);
            }
          },
        },
      );
    } catch (err: unknown) {
      if (!(err instanceof DOMException && err.name === "AbortError")) {
        setErrorText(err instanceof Error ? err.message : String(err));
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  };

  const handleStop = () => {
    abortRef.current?.abort();
  };

  return (
    <div className="fixed inset-0 z-50 flex justify-end bg-black/60 backdrop-blur-xs">
      <div className="flex h-full w-full max-w-xl flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl">
        <div className="flex items-center justify-between border-b border-zinc-800 px-5 py-3.5">
          <div className="flex items-center gap-2.5">
            <Terminal className="h-4 w-4 text-emerald-400" />
            <div>
              <h2 className="text-sm font-semibold text-zinc-100">Local Playground</h2>
              <p className="text-xs text-zinc-400">
                Calls <code className="text-zinc-300">POST /admin/playground/stream</code> (tagged{" "}
                <code className="text-zinc-300">local-playground</code>)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-md p-1.5 text-zinc-400 transition hover:bg-zinc-800 hover:text-zinc-100"
            aria-label="Close playground"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleRun} className="flex flex-col gap-3 border-b border-zinc-800 p-5">
          <div className="grid grid-cols-2 gap-3">
            <label className="flex flex-col gap-1 text-xs text-zinc-400">
              <span>Profile</span>
              <select
                value={profileId}
                onChange={(e) => setProfileId(e.target.value)}
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-emerald-500"
              >
                {(profiles.length > 0 ? profiles : ["example"]).map((p) => (
                  <option key={p} value={p}>
                    {p}
                  </option>
                ))}
              </select>
            </label>

            <label className="flex flex-col gap-1 text-xs text-zinc-400">
              <span>Provider</span>
              <select
                value={provider}
                onChange={(e) => setProvider(e.target.value)}
                className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 text-xs text-zinc-100 outline-none focus:border-emerald-500"
              >
                {(providers.length > 0
                  ? providers.map((p) => p.instanceId)
                  : ["antigravity", "mock"]
                ).map((id) => (
                  <option key={id} value={id}>
                    {id}
                  </option>
                ))}
              </select>
            </label>
          </div>

          <label className="flex flex-col gap-1 text-xs text-zinc-400">
            <div className="flex items-center justify-between">
              <span>Session ID (optional — keeps conversation context)</span>
              {sessionId && (
                <button
                  type="button"
                  onClick={() => setSessionId("")}
                  className="text-[11px] text-zinc-400 hover:text-zinc-200"
                >
                  New session
                </button>
              )}
            </div>
            <input
              type="text"
              value={sessionId}
              onChange={(e) => setSessionId(e.target.value)}
              placeholder="Leave empty to create a new session UUID"
              className="rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-1.5 font-mono text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-emerald-500"
            />
          </label>

          <label className="flex flex-col gap-1 text-xs text-zinc-400">
            <span>Prompt</span>
            <textarea
              rows={3}
              value={userPrompt}
              onChange={(e) => setUserPrompt(e.target.value)}
              placeholder="Send a prompt to watch live job + session + log updates..."
              className="resize-y rounded-md border border-zinc-800 bg-zinc-900 px-2.5 py-2 text-xs text-zinc-100 placeholder:text-zinc-600 outline-none focus:border-emerald-500"
            />
          </label>

          <div className="flex items-center justify-between">
            <span className="font-mono text-[11px] text-zinc-500">
              {metaText ?? "Ready to stream"}
            </span>
            <div className="flex items-center gap-2">
              {running ? (
                <button
                  type="button"
                  onClick={handleStop}
                  className="inline-flex items-center gap-1.5 rounded-md bg-rose-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-rose-500"
                >
                  <Square className="h-3.5 w-3.5" />
                  Stop
                </button>
              ) : (
                <button
                  type="submit"
                  disabled={!userPrompt.trim()}
                  className="inline-flex items-center gap-1.5 rounded-md bg-emerald-600 px-3 py-1.5 text-xs font-medium text-white transition hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-40"
                >
                  <Play className="h-3.5 w-3.5" />
                  Send Turn
                </button>
              )}
            </div>
          </div>
        </form>

        <div className="flex-1 overflow-auto p-5">
          <div className="mb-2 text-xs font-medium text-zinc-400">Stream Output</div>
          {errorText && (
            <div className="mb-3 rounded-md border border-rose-500/30 bg-rose-950/40 px-3 py-2 font-mono text-xs text-rose-200">
              {errorText}
            </div>
          )}
          <pre className="min-h-40 whitespace-pre-wrap rounded-lg border border-zinc-800 bg-zinc-900/70 p-3.5 font-mono text-xs leading-relaxed text-zinc-200">
            {output || (running ? "Waiting for stream deltas..." : "No output yet.")}
          </pre>
        </div>
      </div>
    </div>
  );
}
