/** An API request failed. Use {@link EvalwrightApiError.code} for stable error handling. */
export class EvalwrightApiError extends Error {
  constructor(
    /** HTTP status of the refusal. */
    public readonly status: number,
    /** Machine-readable code, e.g. `VALIDATION_ERROR`, `UNAUTHORIZED`. */
    public readonly code: string,
    message: string,
    /** Extra context the server attached to the error, if any. */
    public readonly details?: unknown,
    /** Earliest server-requested retry time in Unix milliseconds, when provided. */
    public readonly retryAt?: number,
  ) {
    super(message);
    this.name = "EvalwrightApiError";
  }
}

/** Invalid client settings or template values. Correct the input before retrying. */
export class EvalwrightClientError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "EvalwrightClientError";
  }
}

export const retryAfterMs = (response: Response): number => {
  const value = response.headers.get("retry-after")?.trim() ?? "";
  if (/^\d+$/.test(value)) return Number(value) * 1_000;
  if (!/^[A-Za-z]{3}.*\d{2}:\d{2}:\d{2}/.test(value)) return 0;
  return Math.max(0, Date.parse(value) - Date.now() || 0);
};

export const toApiError = async (response: Response): Promise<EvalwrightApiError> => {
  const delay = response.status === 429 || response.status === 503 ? retryAfterMs(response) : 0;
  const retryAt = delay > 0 && Number.isSafeInteger(delay) ? Date.now() + delay : undefined;
  let code = "UNKNOWN";
  let message = response.statusText;
  let details: unknown;
  try {
    const body = (await response.json()) as {
      error?: { code?: string; message?: string; details?: unknown };
    };
    if (body.error) {
      if (typeof body.error.code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(body.error.code)) {
        code = body.error.code;
      }
      if (typeof body.error.message === "string") message = body.error.message;
      details = body.error.details;
    }
  } catch {
    // Non-JSON responses retain the HTTP status text.
  }
  return new EvalwrightApiError(response.status, code, message, details, retryAt);
};
