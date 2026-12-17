import { MAX_SESSION_TITLE_CHARS } from "@one-connector/contracts";
import { SESSION_TITLE_CLOSE_TAG, SESSION_TITLE_OPEN_TAG } from "./prompt.ts";

/**
 * Normalizes and clamps an LLM-generated session title to plain text within maxChars.
 */
export function sanitizeSessionTitle(
  raw: string,
  maxChars = MAX_SESSION_TITLE_CHARS,
): string | undefined {
  let cleaned = raw
    .replace(/[\r\n\t]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

  // Strip common markdown/quote wrappers models occasionally add.
  cleaned = cleaned.replace(/^[#*_`"'\u201C\u2018\s]+/, "").replace(/[*_`"'\u201D\u2019\s]+$/, "");
  cleaned = cleaned.trim();

  if (cleaned.length === 0) return undefined;
  if (cleaned.length <= maxChars) return cleaned;

  const sliced = cleaned.slice(0, maxChars).trimEnd();
  const lastSpace = sliced.lastIndexOf(" ");
  if (lastSpace > Math.floor(maxChars * 0.6)) {
    return sliced
      .slice(0, lastSpace)
      .replace(/[·,\-–—:;]+$/, "")
      .trim();
  }
  return sliced;
}

/**
 * Returns the length of the longest suffix of `text` that is a prefix of `target`.
 */
function findPartialPrefixLength(text: string, target: string): number {
  const maxCheck = Math.min(text.length, target.length - 1);
  for (let len = maxCheck; len > 0; len--) {
    if (text.endsWith(target.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

/**
 * Incremental stream filter that passes answer deltas through immediately while
 * intercepting a trailing `<session_title>...</session_title>` block without
 * leaking raw tag markup to SSE clients.
 */
export class TitleStreamFilter {
  #state: "body" | "in_title" | "after_title" = "body";
  #bodyCarry = "";
  #titleBuffer = "";
  #extractedTitle: string | undefined;

  push(chunk: string): string {
    if (chunk.length === 0) return "";

    if (this.#state === "after_title") {
      return "";
    }

    if (this.#state === "in_title") {
      this.#titleBuffer += chunk;
      this.#tryCloseTitle();
      return "";
    }

    const combined = this.#bodyCarry + chunk;
    const openIdx = combined.indexOf(SESSION_TITLE_OPEN_TAG);

    if (openIdx !== -1) {
      const visible = combined.slice(0, openIdx).replace(/\s+$/, "");
      this.#bodyCarry = "";
      this.#state = "in_title";
      this.#titleBuffer = combined.slice(openIdx + SESSION_TITLE_OPEN_TAG.length);
      this.#tryCloseTitle();
      return visible;
    }

    // Hold back any trailing whitespace + partial `<session_title>` prefix so
    // newlines right before `<session_title>` can be stripped cleanly if the tag follows.
    const partialLen = findPartialPrefixLength(combined, SESSION_TITLE_OPEN_TAG);
    let holdStart = combined.length - partialLen;

    // Also hold trailing newlines/spaces right before a partial tag or at the end of a chunk
    // (capped at 4 chars so normal streaming never stalls).
    let wsStart = holdStart;
    while (
      wsStart > 0 &&
      wsStart > holdStart - 4 &&
      (combined[wsStart - 1] === "\n" || combined[wsStart - 1] === "\r")
    ) {
      wsStart--;
    }
    holdStart = wsStart;

    const emit = combined.slice(0, holdStart);
    this.#bodyCarry = combined.slice(holdStart);
    return emit;
  }

  flush(): { readonly trailingText: string; readonly title?: string } {
    if (this.#state === "body") {
      const trailingText = this.#bodyCarry;
      this.#bodyCarry = "";
      return { trailingText, title: this.#extractedTitle };
    }

    if (this.#state === "in_title") {
      this.#tryCloseTitle();
      if (this.#extractedTitle === undefined) {
        // Model opened `<session_title>` but didn't close it before EOF: salvage text as title.
        this.#extractedTitle = sanitizeSessionTitle(this.#titleBuffer);
      }
      this.#titleBuffer = "";
      this.#state = "after_title";
    }

    return { trailingText: "", title: this.#extractedTitle };
  }

  #tryCloseTitle(): void {
    const closeIdx = this.#titleBuffer.indexOf(SESSION_TITLE_CLOSE_TAG);
    if (closeIdx !== -1) {
      const rawTitle = this.#titleBuffer.slice(0, closeIdx);
      this.#extractedTitle = sanitizeSessionTitle(rawTitle);
      this.#titleBuffer = "";
      this.#state = "after_title";
    }
  }
}
