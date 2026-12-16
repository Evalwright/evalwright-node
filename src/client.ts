import { EvalwrightClientError } from "./errors.js";
import { createLogger, type LoggingOptions } from "./logger.js";
import { EnvironmentCache } from "./environment-cache.js";
import { RealtimeSubscription } from "./realtime.js";
import { CachedPrompts, type PromptsResource } from "./prompts.js";
import { apiBaseUrl, PromptTransport } from "./transport.js";

const DEFAULT_BASE_URL = "https://api.evalwright.com";
const DEFAULT_TTL_MS = 30_000;
const DEFAULT_TIMEOUT_MS = 10_000;
// Node schedules oversized timeouts after just one millisecond.
const MAX_TIMEOUT_MS = 2 ** 31 - 1;

/** How the SDK keeps prompts in memory. */
export interface CacheOptions {
  /** Serve cached prompts for this many milliseconds before refreshing. Defaults to 30,000. */
  ttlMs?: number;
}

/** Construction options for {@link EvalwrightClient}. */
export interface EvalwrightClientOptions {
  /** Server-side key with read access to every deployed prompt in one project environment. */
  apiKey: string;
  /**
   * API address without the `/v1` suffix. Defaults to `https://api.evalwright.com`; set it only to
   * reach another deployment, such as a local one, where loopback HTTP is allowed.
   */
  baseUrl?: string;
  /** Diagnostics use the console at `warn` level by default. */
  logging?: LoggingOptions;
  /** In-memory caching of prompts — see {@link CacheOptions}. */
  cache?: CacheOptions;
  /** Request timeout in whole milliseconds from 1 to 2,147,483,647. Defaults to 10,000. */
  timeoutMs?: number;
  /** Refresh on deployment events. Disabled by default. Call {@link EvalwrightClient.close} on shutdown. */
  realtime?: boolean;
}

/**
 * Resolves deployed prompts locally for use with your own model provider.
 *
 * @example
 * ```ts
 * import { EvalwrightClient } from "@evalwright/sdk";
 *
 * const client = new EvalwrightClient({ apiKey: process.env.EVALWRIGHT_API_KEY! });
 * const id = process.env.EVALWRIGHT_PROMPT_ID!;
 * const { prompt } = await client.prompts.resolve(id, {
 *   vars: { name: "Ada", topic: "billing" },
 * });
 * ```
 *
 * @throws {EvalwrightClientError} If the key is missing, the URL is invalid or a duration is invalid.
 */
export class EvalwrightClient {
  /** Prompt operations. */
  readonly prompts: PromptsResource;

  readonly #realtime: RealtimeSubscription | null = null;

  /** Create a client for the project and environment identified by the supplied key. */
  constructor(options: EvalwrightClientOptions) {
    if (typeof options.apiKey !== "string" || !/^[!-~]+$/.test(options.apiKey)) {
      throw new EvalwrightClientError("EvalwrightClient requires `apiKey`");
    }
    const baseUrl = apiBaseUrl(options.baseUrl ?? DEFAULT_BASE_URL);
    const ttlMs = options.cache?.ttlMs ?? DEFAULT_TTL_MS;
    if (!Number.isFinite(ttlMs) || ttlMs < 0) {
      throw new EvalwrightClientError("`cache.ttlMs` must be a non-negative number");
    }
    // A stalled fetch would block every caller sharing the same refresh.
    const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0 || timeoutMs > MAX_TIMEOUT_MS) {
      throw new EvalwrightClientError(`\`timeoutMs\` must be a whole number of milliseconds from 1 to ${MAX_TIMEOUT_MS}`);
    }
    const logger = createLogger(options.logging);
    const transport = new PromptTransport(options.apiKey, baseUrl, timeoutMs);
    const cache = new EnvironmentCache({
      ttlMs,
      logger,
      onRefusal: () => this.close(),
      load: (etag, access) => transport.fetchEnvironment(etag, access),
    });
    this.prompts = new CachedPrompts(cache, logger);
    if (options.realtime) {
      this.#realtime = new RealtimeSubscription({
        requestGrant: (signal) => transport.requestRealtimeGrant(signal),
        onAccessLost: (reason) => cache.deny(reason),
        onChange: () => cache.revalidate(),
        logger,
      });
      this.#realtime.start();
    }
  }

  /** Stop realtime updates. Repeated calls are safe and time-based refresh continues. */
  close(): void {
    this.#realtime?.close();
  }
}
