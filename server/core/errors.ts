/** Postgres' code for a query cancelled by the statement timeout (8 s for signed-in users on Supabase). */
export const STATEMENT_TIMEOUT_CODE = "57014";

let timeoutListener: ((operation: string) => void) | null = null;

/** Tells `listener` the operation's name whenever a query fails on the statement timeout (one listener; the last set wins). */
export function onStatementTimeout(listener: ((operation: string) => void) | null): void {
  timeoutListener = listener;
}

/** A database call failed; the message names the operation and Postgres' reason. */
export class RepositoryError extends Error {
  constructor(
    operation: string,
    message: string,
    /** Postgres/PostgREST error code, e.g. `23505` for a unique violation. */
    readonly code?: string,
  ) {
    super(`${operation}: ${message}`);
    if (code === STATEMENT_TIMEOUT_CODE) {
      console.error(`[timeout] ${operation}`);
      try {
        timeoutListener?.(operation);
      } catch {
        // Recording a timeout never hides the error itself.
      }
    }
  }

  /** True when the failure was a unique-constraint violation. */
  get isDuplicate(): boolean {
    return this.code === "23505";
  }
}

type Result<T> = { data: T; error: { message: string; code?: string } | null };

/**
 * Returns a query's data or throws {@link RepositoryError}. Use for queries
 * that must return something (`.single()`, selects, RPCs with results).
 *
 * @param res - A Supabase query result.
 * @param operation - Short name for error messages, e.g. "list companies".
 */
export function unwrap<T>(res: Result<T>, operation: string): NonNullable<T> {
  if (res.error) throw new RepositoryError(operation, res.error.message, res.error.code);
  if (res.data == null) throw new RepositoryError(operation, "no data returned");
  return res.data as NonNullable<T>;
}

/**
 * Returns a query's data, or null when it found nothing (`.maybeSingle()`); throws {@link RepositoryError} when
 * it failed.
 */
export function maybe<T>(res: Result<T>, operation: string): NonNullable<T> | null {
  if (res.error) throw new RepositoryError(operation, res.error.message, res.error.code);
  return (res.data ?? null) as NonNullable<T> | null;
}

/**
 * Throws {@link RepositoryError} when a write failed. Use for updates and
 * deletes that return no rows.
 */
export function check(res: { error: { message: string; code?: string } | null }, operation: string): void {
  if (res.error) throw new RepositoryError(operation, res.error.message, res.error.code);
}

/**
 * Input the owner can fix (bad token, duplicate board, …). The message is
 * written for the UI and is safe to show as-is.
 */
export class ValidationError extends Error {}
