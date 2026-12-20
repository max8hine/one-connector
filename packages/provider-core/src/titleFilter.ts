import { ResponseMetadataFilter, sanitizeSessionTitle } from "./metadataFilter.ts";

export { sanitizeSessionTitle };

/**
 * Backward-compatible wrapper around {@link ResponseMetadataFilter} that only
 * extracts trailing `<session_title>...</session_title>` blocks.
 */
export class TitleStreamFilter {
  readonly #filter = new ResponseMetadataFilter({ extractTitle: true });

  push(chunk: string): string {
    return this.#filter.push(chunk);
  }

  flush(): { readonly trailingText: string; readonly title?: string } {
    const result = this.#filter.flush();
    return { trailingText: result.trailingText, title: result.title };
  }
}
