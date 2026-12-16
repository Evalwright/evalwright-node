import type { DeployedTemplate } from "./contracts.js";
import { EvalwrightApiError } from "./errors.js";
import type { Logger } from "./logger.js";

export type LoadResult =
  | { kind: "fresh"; etag: string | null; prompts: DeployedTemplate[] }
  | { kind: "unchanged" };

interface EnvironmentCacheOptions {
  load: (etag: string | null, access: AbortSignal) => Promise<LoadResult>;
  ttlMs: number;
  logger: Logger;
  now?: () => number;
  onRefusal: () => void;
}

// Beyond this age callers wait for a refresh before using the snapshot.
export const STALE_LIMIT_MS = 5 * 60_000;

// Allow recent deployments to appear early without fetching on every repeated miss.
export const MISS_REFRESH_FLOOR_MS = 1_000;

interface Snapshot {
  prompts: Map<string, DeployedTemplate>;
  etag: string | null;
  fetchedAt: number;
  // Back off after a failure to avoid one retry per caller during an outage.
  failure?: { retryAt: number; error: unknown };
}

export class EnvironmentCache {
  private snapshot: Snapshot | null = null;
  private inflight: Promise<Snapshot> | null = null;
  private queued = false;
  private throttled?: EvalwrightApiError;
  private access = new AbortController();
  private readonly staleLimitMs: number;
  private readonly now: () => number;

  constructor(private readonly options: EnvironmentCacheOptions) {
    this.staleLimitMs = Math.max(STALE_LIMIT_MS, options.ttlMs);
    this.now = options.now ?? Date.now;
  }

  async get(promptId: string): Promise<DeployedTemplate> {
    const { signal } = this.access;
    const initial = await this.current(promptId);
    signal.throwIfAborted();
    const cached = initial.prompts.get(promptId);
    if (cached) return cached;

    // Each deployment can queue another refresh while a missing prompt is being resolved.
    let snapshot = this.snapshot ?? initial;
    while (this.inflight && !snapshot.prompts.has(promptId)) {
      const refreshed = await this.inflight;
      signal.throwIfAborted();
      snapshot = this.snapshot ?? refreshed;
    }
    const found = snapshot.prompts.get(promptId);
    if (found) return found;
    const delay = this.activeThrottle();
    if (delay) throw delay;
    if (snapshot.failure) throw snapshot.failure.error;
    throw new EvalwrightApiError(
      404,
      "NOT_FOUND",
      `No prompt with id "${promptId}" is deployed in this key's environment. ` +
        "resolve() takes the prompt's id, which its page in Evalwright shows.",
    );
  }

  revalidate(): void {
    // A deployment can arrive after the server has already built the pending response.
    if (this.inflight) this.queued = true;
    else if (this.snapshot) this.fetch(this.snapshot).catch(() => undefined);
  }

  deny(reason: Error): void {
    this.access.abort(reason);
    this.access = new AbortController();
    this.throttled = undefined;
    this.invalidate();
  }

  invalidate(): void {
    this.snapshot = null;
    this.inflight = null;
    this.queued = false;
  }

  private async current(promptId: string): Promise<Snapshot> {
    const snapshot = this.snapshot;
    if (!snapshot) return this.fetch(null);
    const missing = !snapshot.prompts.has(promptId);
    if (missing && this.inflight) return this.inflight;
    const now = this.now();
    if (snapshot.failure && now < snapshot.failure.retryAt) return snapshot;

    const age = now - snapshot.fetchedAt;
    const refreshDue = age >= this.options.ttlMs;
    if (age >= this.staleLimitMs || (missing && (refreshDue || age >= MISS_REFRESH_FLOOR_MS))) {
      return this.fetch(snapshot);
    }
    if (refreshDue) {
      this.fetch(snapshot).catch(() => undefined);
    }
    return snapshot;
  }

  private activeThrottle(): EvalwrightApiError | undefined {
    return this.throttled?.retryAt && this.now() < this.throttled.retryAt ? this.throttled : undefined;
  }

  private fetch(held: Snapshot | null): Promise<Snapshot> {
    // Share the result, failure handling and retry window across concurrent callers.
    if (this.inflight) return this.inflight;
    const delay = this.activeThrottle();
    if (delay) return held ? Promise.resolve(held) : Promise.reject(delay);
    this.throttled = undefined;

    const { signal } = this.access;
    const loading = this.options.load(held?.etag ?? null, signal)
      .then((result): Snapshot => {
        let prompts: Snapshot["prompts"];
        if (result.kind === "fresh") {
          prompts = new Map(result.prompts.map(p => [p.promptId, p]));
          if (prompts.size !== result.prompts.length) {
            throw new EvalwrightApiError(200, "INVALID_RESPONSE", "The API returned duplicate prompt IDs");
          }
        } else {
          if (!held?.etag) throw new EvalwrightApiError(304, "INVALID_RESPONSE", "The API answered 304 without an ETag request");
          prompts = held.prompts;
        }
        const next = {
          prompts,
          etag: result.kind === "fresh" ? result.etag : held?.etag ?? null,
          fetchedAt: this.now(),
        };
        if (this.inflight === loading) this.snapshot = next;
        return next;
      })
      .catch((err: unknown) => {
        // Invalidation discards a snapshot. Refusals and retry delays still apply to this access session.
        signal.throwIfAborted();
        const reason = err instanceof EvalwrightApiError ? `${String(err.status)} ${err.code}` : "request failed";
        if (err instanceof EvalwrightApiError && (err.status === 401 || err.status === 403)) {
          this.deny(err);
          this.options.onRefusal();
          this.options.logger.warn(`environment access refused (${reason}); cache dropped`);
          throw err;
        }
        if (err instanceof EvalwrightApiError && err.retryAt && err.retryAt > (this.throttled?.retryAt ?? 0)) {
          this.throttled = err;
        }
        if (this.inflight !== loading) throw err;
        if (!held) {
          this.options.logger.warn(`fetching prompts failed: ${reason}`);
          throw err;
        }
        held.failure = { retryAt: this.now() + this.options.ttlMs, error: err };
        this.options.logger.warn(`environment refresh failed (${reason}); serving the cached snapshot`);
        return held;
      })
      .finally(() => {
        if (this.inflight !== loading) return;
        this.inflight = null;
        if (this.queued) {
          this.queued = false;
          this.revalidate();
        }
      });
    this.inflight = loading;
    return loading;
  }
}
