import { renderTemplate } from "./template-render.js";
import { EvalwrightClientError } from "./errors.js";
import type { EnvironmentCache } from "./environment-cache.js";
import type { Logger } from "./logger.js";
import type { PromptResolveResult } from "./contracts.js";

/** Options for {@link PromptsResource.resolve}. */
export interface PromptResolveOptions {
  /** String values for template variables. Missing references fail and extra keys are ignored. */
  vars?: Record<string, string>;
  /** Abort this caller's wait while allowing other callers to finish the shared fetch. */
  signal?: AbortSignal;
}

/** Prompt operations available through {@link EvalwrightClient.prompts}. */
export interface PromptsResource {
  /**
   * Resolve the version deployed in the key's environment. Variables stay in this process.
   *
   * @param promptId - Prompt ID copied from the app.
   * @param options - Template values and an optional cancellation signal.
   * @returns Rendered system text, version ID and deployment label.
   * @throws {EvalwrightClientError} For an empty prompt ID, missing or invalid values, or malformed placeholders.
   * @throws {EvalwrightApiError} If access is refused, the prompt has no deployment, or an API failure prevents a lookup.
   * @throws `TimeoutError` If the request times out and the prompt is unavailable in the cache.
   *
   * @example
   * ```ts
   * const { prompt, version } = await client.prompts.resolve(id, {
   *   vars: { name: "Ada", topic: "billing" },
   * });
   * ```
   */
  resolve(promptId: string, options?: PromptResolveOptions): Promise<PromptResolveResult>;

  /** Drop the cached environment. The next resolution fetches a fresh snapshot once any server retry delay expires. */
  invalidate(): void;
}

export class CachedPrompts implements PromptsResource {
  readonly #cache: EnvironmentCache;
  readonly #logger: Logger;

  constructor(cache: EnvironmentCache, logger: Logger) {
    this.#cache = cache;
    this.#logger = logger;
  }

  async resolve(promptId: string, options: PromptResolveOptions = {}): Promise<PromptResolveResult> {
    // An aborted caller must not start a fetch that other callers would then share.
    options.signal?.throwIfAborted();
    if (typeof promptId !== "string" || promptId.trim() === "") {
      throw new EvalwrightClientError("`resolve` requires a prompt ID. Copy it from the prompt's page in Evalwright.");
    }
    const cached = await untilAborted(this.#cache.get(promptId), options.signal);
    const rendered = renderTemplate(cached.template, options.vars ?? {});
    if (!rendered.ok) throw new EvalwrightClientError(rendered.message);
    this.#logger.debug(`resolved "${promptId}" to ${cached.version}`);
    return {
      prompt: rendered.text,
      promptVersionId: cached.promptVersionId,
      version: cached.version,
    };
  }

  invalidate(): void {
    this.#cache.invalidate();
  }
}

// Cancelling one caller must leave the shared fetch available to other callers.
const untilAborted = <T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> => {
  if (!signal) return promise;
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", onAbort);
        resolve(value);
      },
      (err: unknown) => {
        signal.removeEventListener("abort", onAbort);
        reject(err);
      },
    );
  });
};
