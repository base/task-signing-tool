export function createAbortError(message: string, options?: ErrorOptions): Error {
  const err = new Error(message, options);
  err.name = 'AbortError';
  return err;
}

export function isAbortError(err: unknown): boolean {
  const seen = new Set<unknown>();
  let current: unknown = err;
  while (typeof current === 'object' && current !== null && !seen.has(current)) {
    seen.add(current);
    if ((current as { name?: unknown }).name === 'AbortError') {
      return true;
    }
    current = (current as { cause?: unknown }).cause;
  }
  return false;
}

export function throwIfAborted(signal?: AbortSignal, message = 'Operation was aborted.'): void {
  if (signal?.aborted) {
    throw createAbortError(
      message,
      signal.reason !== undefined ? { cause: signal.reason } : undefined
    );
  }
}
