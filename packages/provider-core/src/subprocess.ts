import fs from "node:fs";
import path from "node:path";

export const DEFAULT_STDERR_TAIL_MAX_CHARS = 4_096;

export function isExecutableFile(filePath: string): boolean {
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

export function resolveExecutableOnPath(
  command: string,
  pathEnv: string | undefined,
): string | undefined {
  if (command.includes(path.sep) || command.startsWith(".")) {
    const resolved = path.resolve(command);
    return isExecutableFile(resolved) ? resolved : undefined;
  }

  if (!pathEnv) return undefined;
  const dirs = pathEnv.split(path.delimiter).filter(Boolean);
  for (const dir of dirs) {
    const candidate = path.join(dir, command);
    if (isExecutableFile(candidate)) {
      return candidate;
    }
  }
  return undefined;
}

export function appendTail(
  current: string,
  chunk: string,
  maxChars = DEFAULT_STDERR_TAIL_MAX_CHARS,
): string {
  const combined = current + chunk;
  return combined.length > maxChars ? combined.slice(-maxChars) : combined;
}

export class AsyncEventQueue<T> implements AsyncIterable<T> {
  readonly #items: T[] = [];
  readonly #waiters: Array<(result: IteratorResult<T>) => void> = [];
  #closed = false;

  push(item: T): void {
    if (this.#closed) return;
    const waiter = this.#waiters.shift();
    if (waiter) {
      waiter({ value: item, done: false });
      return;
    }
    this.#items.push(item);
  }

  close(): void {
    if (this.#closed) return;
    this.#closed = true;
    while (this.#waiters.length > 0) {
      const waiter = this.#waiters.shift();
      waiter?.({ value: undefined as unknown as T, done: true });
    }
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        if (this.#items.length > 0) {
          const item = this.#items.shift()!;
          return Promise.resolve({ value: item, done: false });
        }
        if (this.#closed) {
          return Promise.resolve({ value: undefined as unknown as T, done: true });
        }
        return new Promise((resolve) => {
          this.#waiters.push(resolve);
        });
      },
    };
  }
}
