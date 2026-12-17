import type { SessionDetailResponse } from "@one-connector/contracts";
import type { ProviderRegistry } from "@one-connector/provider-core";
import type { EvictedSessionRef } from "./db.ts";
import type { JobManager } from "./jobManager.ts";

/**
 * Deletes provider-side conversation caches (e.g. `agy conversations clean --yes`)
 * for evicted, expired, or explicitly deleted sessions. Best-effort and never throws.
 */
export async function deleteProviderConversations(
  registry: ProviderRegistry,
  sessions: readonly EvictedSessionRef[],
): Promise<void> {
  if (sessions.length === 0) return;

  const byProvider = new Map<string, string[]>();
  for (const session of sessions) {
    if (!session.providerConversationId) continue;
    const list = byProvider.get(session.providerInstanceId) ?? [];
    list.push(session.providerConversationId);
    byProvider.set(session.providerInstanceId, list);
  }

  const tasks: Array<Promise<void>> = [];
  for (const [providerId, conversationIds] of byProvider.entries()) {
    const instance = registry.getInstance(providerId);
    if (!instance?.deleteConversations) continue;
    tasks.push(
      instance.deleteConversations(conversationIds).catch((err: unknown) => {
        const message = err instanceof Error ? err.message : String(err);
        console.warn(
          `[one-connector] Failed to clean ${providerId} conversation cache: ${message}`,
        );
      }),
    );
  }

  await Promise.all(tasks);
}

/**
 * Overlays any live in-progress turn buffer from JobManager onto a SQLite SessionDetailResponse.
 */
export function attachLiveTurnState(
  detail: SessionDetailResponse,
  jobManager: JobManager,
): SessionDetailResponse {
  const activeTurn = jobManager.getActiveTurnForSession(detail.sessionId);
  if (!activeTurn) {
    return detail;
  }

  const liveText = activeTurn.assistantResponse.length > 0 ? activeTurn.assistantResponse : null;
  const turns = detail.turns.map((turn) =>
    turn.requestId === activeTurn.requestId && turn.status === "running"
      ? { ...turn, assistantResponse: liveText }
      : turn,
  );

  return {
    ...detail,
    inProgress: true,
    turns,
  };
}
