/**
 * Typed errors used across the pipeline.
 *
 * `FatalError` aborts the whole run (bad API key, no credits, user cancel).
 * Every other error is treated as recoverable: the failing unit of work is
 * recorded in the run report and the pipeline continues with the rest.
 */

export class AppError extends Error {
  constructor(
    message: string,
    public readonly code: string,
    options?: { cause?: unknown },
  ) {
    super(message, options);
    this.name = new.target.name;
  }
}

/** Unrecoverable error – the run must stop. */
export class FatalError extends AppError {}

/** Raised when the user (or a parent signal) cancels the run. */
export class CancelledError extends FatalError {
  constructor() {
    super('Операция отменена пользователем', 'cancelled');
  }
}

/** The model hit `max_tokens`; the caller should split the input and retry. */
export class TruncatedOutputError extends AppError {
  constructor() {
    super('Ответ модели обрезан по лимиту токенов', 'truncated');
  }
}

/** The model returned a payload that does not satisfy the schema. */
export class InvalidModelOutputError extends AppError {
  constructor(details: string) {
    super(`Модель вернула некорректный ответ: ${details}`, 'invalid_output');
  }
}

export class SourceLoadError extends AppError {}

export function isAbortError(e: unknown): boolean {
  return (
    e instanceof CancelledError || (e instanceof Error && (e.name === 'AbortError' || e.name === 'APIUserAbortError'))
  );
}

export function throwIfAborted(signal?: AbortSignal): void {
  if (signal?.aborted) throw new CancelledError();
}

export function errorMessage(e: unknown): string {
  if (e instanceof Error) return e.message;
  if (typeof e === 'string') return e;
  try {
    return JSON.stringify(e);
  } catch {
    return String(e);
  }
}
