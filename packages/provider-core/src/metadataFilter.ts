import {
  MAX_FOLLOW_UPS_COUNT,
  MAX_FOLLOW_UP_CHARS,
  MAX_SESSION_TITLE_CHARS,
} from "@one-connector/contracts";
import {
  FOLLOW_UPS_CLOSE_TAG,
  FOLLOW_UPS_OPEN_TAG,
  SESSION_TITLE_CLOSE_TAG,
  SESSION_TITLE_OPEN_TAG,
} from "./prompt.ts";

const MAX_METADATA_BUFFER_CHARS = 8_192;

interface MetadataTagSpec {
  readonly kind: "title" | "followUps";
  readonly open: string;
  readonly close: string;
}

const TITLE_TAG_SPEC: MetadataTagSpec = {
  kind: "title",
  open: SESSION_TITLE_OPEN_TAG,
  close: SESSION_TITLE_CLOSE_TAG,
};

const FOLLOW_UPS_TAG_SPEC: MetadataTagSpec = {
  kind: "followUps",
  open: FOLLOW_UPS_OPEN_TAG,
  close: FOLLOW_UPS_CLOSE_TAG,
};

function clampAtWordBoundary(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;

  const sliced = text.slice(0, maxChars).trimEnd();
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
  return clampAtWordBoundary(cleaned, maxChars);
}

function stripMatchingWrappers(text: string): string {
  let result = text.trim();
  const pairs: ReadonlyArray<readonly [string, string]> = [
    ["**", "**"],
    ["__", "__"],
    ['"', '"'],
    ["'", "'"],
    ["\u201C", "\u201D"],
    ["\u2018", "\u2019"],
    ["`", "`"],
    ["*", "*"],
    ["_", "_"],
  ];

  let changed = true;
  while (changed && result.length >= 2) {
    changed = false;
    for (const [open, close] of pairs) {
      if (
        result.length > open.length + close.length &&
        result.startsWith(open) &&
        result.endsWith(close)
      ) {
        result = result.slice(open.length, result.length - close.length).trim();
        changed = true;
        break;
      }
    }
  }
  return result;
}

function extractRawFollowUpCandidates(raw: string): string[] {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return [];

  // 1. JSON array fallback (e.g. ["Prompt 1", "Prompt 2"]).
  if (trimmed.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (Array.isArray(parsed)) {
        return parsed.filter((item): item is string => typeof item === "string");
      }
    } catch {
      // Fall through to tag / line parsing.
    }
  }

  // 2. Nested <follow_up>...</follow_up> or <item>...</item> tags fallback.
  const nestedMatches = [
    ...trimmed.matchAll(/<(?:follow_up|item)>([\s\S]*?)<\/(?:follow_up|item)>/gi),
  ];
  if (nestedMatches.length > 0) {
    return nestedMatches.map((m) => m[1] ?? "");
  }

  // 3. Primary newline-delimited format.
  return trimmed.split(/\r?\n/);
}

/**
 * Normalizes, deduplicates, clamps, and caps LLM-generated follow-up prompts.
 */
export function sanitizeFollowUps(
  raw: string,
  options?: { readonly maxCount?: number; readonly maxChars?: number },
): string[] | undefined {
  const maxCount = options?.maxCount ?? MAX_FOLLOW_UPS_COUNT;
  const maxChars = options?.maxChars ?? MAX_FOLLOW_UP_CHARS;
  const candidates = extractRawFollowUpCandidates(raw);

  const seen = new Set<string>();
  const results: string[] = [];

  for (const candidate of candidates) {
    if (results.length >= maxCount) break;

    let cleaned = candidate
      .replace(/[\r\n\t]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();

    // Strip leading bullets or list numbering (e.g. "- ", "* ", "• ", "1. ", "2) ").
    cleaned = cleaned.replace(/^(?:[-*•–—]\s+|\d+[.)]\s+)/, "").trim();
    cleaned = stripMatchingWrappers(cleaned);

    if (cleaned.length < 2) continue;

    cleaned = clampAtWordBoundary(cleaned, maxChars);
    if (cleaned.length < 2) continue;

    const dedupeKey = cleaned.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    results.push(cleaned);
  }

  return results.length > 0 ? results : undefined;
}

/**
 * Returns the length of the longest suffix of `text` that is a case-insensitive
 * prefix of `target`.
 */
function findPartialPrefixLength(textLower: string, targetLower: string): number {
  const maxCheck = Math.min(textLower.length, targetLower.length - 1);
  for (let len = maxCheck; len > 0; len--) {
    if (textLower.endsWith(targetLower.slice(0, len))) {
      return len;
    }
  }
  return 0;
}

export interface ResponseMetadataFilterOptions {
  readonly extractTitle?: boolean;
  readonly extractFollowUps?: boolean;
}

export interface ResponseMetadataFlushResult {
  readonly trailingText: string;
  readonly title?: string;
  readonly followUps?: string[];
}

/**
 * Incremental stream filter that passes answer deltas through immediately while
 * intercepting trailing `<session_title>...</session_title>` and/or
 * `<follow_ups>...</follow_ups>` metadata blocks (in either order) without
 * leaking raw tag markup to SSE clients.
 */
export class ResponseMetadataFilter {
  readonly #enabledTags: readonly MetadataTagSpec[];
  #state: "body" | "metadata" = "body";
  #bodyCarry = "";
  #metaBuffer = "";

  constructor(options: ResponseMetadataFilterOptions) {
    const tags: MetadataTagSpec[] = [];
    if (options.extractTitle) tags.push(TITLE_TAG_SPEC);
    if (options.extractFollowUps) tags.push(FOLLOW_UPS_TAG_SPEC);
    this.#enabledTags = tags;
  }

  push(chunk: string): string {
    if (chunk.length === 0) return "";
    if (this.#enabledTags.length === 0) return chunk;

    if (this.#state === "metadata") {
      if (this.#metaBuffer.length < MAX_METADATA_BUFFER_CHARS) {
        const remaining = MAX_METADATA_BUFFER_CHARS - this.#metaBuffer.length;
        this.#metaBuffer += chunk.slice(0, remaining);
      }
      return "";
    }

    const combined = this.#bodyCarry + chunk;
    const combinedLower = combined.toLowerCase();

    let earliestOpenIdx = -1;
    for (const tag of this.#enabledTags) {
      const idx = combinedLower.indexOf(tag.open);
      if (idx !== -1 && (earliestOpenIdx === -1 || idx < earliestOpenIdx)) {
        earliestOpenIdx = idx;
      }
    }

    if (earliestOpenIdx !== -1) {
      const visible = combined.slice(0, earliestOpenIdx).replace(/\s+$/, "");
      this.#bodyCarry = "";
      this.#state = "metadata";
      this.#metaBuffer = combined.slice(
        earliestOpenIdx,
        earliestOpenIdx + MAX_METADATA_BUFFER_CHARS,
      );
      return visible;
    }

    let partialLen = 0;
    for (const tag of this.#enabledTags) {
      partialLen = Math.max(partialLen, findPartialPrefixLength(combinedLower, tag.open));
    }

    let holdStart = combined.length - partialLen;

    // Also hold trailing newlines right before a partial tag or at the end of a chunk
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

  flush(): ResponseMetadataFlushResult {
    if (this.#enabledTags.length === 0) {
      return { trailingText: "" };
    }

    if (this.#state === "body") {
      const trailingText = this.#bodyCarry;
      this.#bodyCarry = "";
      return { trailingText };
    }

    const meta = this.#metaBuffer;
    const metaLower = meta.toLowerCase();
    this.#metaBuffer = "";

    let title: string | undefined;
    let followUps: string[] | undefined;

    for (const spec of this.#enabledTags) {
      const openIdx = metaLower.indexOf(spec.open);
      if (openIdx === -1) continue;

      const contentStart = openIdx + spec.open.length;
      let contentEnd = meta.length;

      const closeIdx = metaLower.indexOf(spec.close, contentStart);
      if (closeIdx !== -1) {
        contentEnd = closeIdx;
      }

      // Guard against an unclosed tag running straight into another enabled metadata tag.
      for (const other of this.#enabledTags) {
        if (other.kind === spec.kind) continue;
        const otherOpenIdx = metaLower.indexOf(other.open, contentStart);
        if (otherOpenIdx !== -1 && otherOpenIdx < contentEnd) {
          contentEnd = otherOpenIdx;
        }
      }

      const rawValue = meta.slice(contentStart, contentEnd);
      if (spec.kind === "title") {
        title = sanitizeSessionTitle(rawValue);
      } else if (spec.kind === "followUps") {
        followUps = sanitizeFollowUps(rawValue);
      }
    }

    return {
      trailingText: "",
      ...(title ? { title } : {}),
      ...(followUps ? { followUps } : {}),
    };
  }
}
