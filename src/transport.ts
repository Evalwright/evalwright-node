import { EvalwrightApiError, EvalwrightClientError, toApiError } from "./errors.js";
import type { DeployedTemplate, PreparedTemplate } from "./contracts.js";
import type { LoadResult } from "./environment-cache.js";
import { RealtimeSetupError, RealtimeRetryError, type RealtimeGrant } from "./realtime.js";

export const apiBaseUrl = (value: string): string => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new EvalwrightClientError("EvalwrightClient requires a valid API base URL");
  }
  const local = ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  if ((url.protocol !== "https:" && !(local && url.protocol === "http:"))
      || url.username || url.password || /[?#]/.test(url.href)) {
    throw new EvalwrightClientError("Use HTTPS (HTTP only on localhost) without credentials, query or fragment");
  }
  // A doubled /v1 reaches no route, and its 404 would read as an undeployed prompt.
  if (/\/v1\/*$/i.test(url.pathname)) {
    throw new EvalwrightClientError("Use the API base URL without the /v1 suffix; the SDK adds it");
  }
  return url.href.replace(/\/+$/, "");
};

// Reading the body can still time out; only a body that is not JSON counts as malformed.
const jsonBody = async (response: Response): Promise<unknown> => {
  try {
    return await response.json();
  } catch (err) {
    if (err instanceof SyntaxError) return undefined;
    throw err;
  }
};

const nonBlank = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

const isTemplate = (value: unknown): value is PreparedTemplate => {
  if (!Array.isArray(value)) {
    return typeof value === "object" && value !== null && "error" in value && nonBlank(value.error);
  }
  return value.every(part => typeof part === "string" || (
    nonBlank(part?.name) && (part.escape === undefined || part.escape === "value")
  ));
};

const isPrompt = (value: Partial<DeployedTemplate> | null): value is DeployedTemplate =>
  nonBlank(value?.promptId) && isTemplate(value.template) &&
  nonBlank(value.version) && nonBlank(value.promptVersionId);

export class PromptTransport {
  constructor(
    private readonly apiKey: string,
    private readonly baseUrl: string,
    private readonly timeoutMs: number,
  ) {}

  private request(path: string, method: "GET" | "POST", signal: AbortSignal, etag?: string | null) {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.apiKey}`,
      Accept: "application/json",
    };
    if (etag) headers["If-None-Match"] = etag;
    return fetch(`${this.baseUrl}/v1/${path}`, { method, headers, signal, redirect: "error" });
  }

  private async withDeadline<T>(stop: AbortSignal, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    stop.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort(stop.reason);
    stop.addEventListener("abort", abort, { once: true });
    const timer = setTimeout(() => controller.abort(new DOMException("Request timed out", "TimeoutError")), this.timeoutMs);
    try {
      return await run(controller.signal);
    } catch (err) {
      stop.throwIfAborted();
      // Keep an HTTP refusal even when the error body times out.
      if (!(err instanceof EvalwrightApiError)) controller.signal.throwIfAborted();
      throw err;
    } finally {
      clearTimeout(timer);
      stop.removeEventListener("abort", abort);
    }
  }

  requestRealtimeGrant(closed: AbortSignal): Promise<RealtimeGrant | null> {
    return this.withDeadline(closed, async signal => {
      const response = await this.request("realtime/token", "POST", signal);
      if (response.status === 404) {
        await response.body?.cancel();
        return null;
      }
      if (response.status === 429 || response.status === 503) {
        await response.body?.cancel();
        throw new RealtimeRetryError(response);
      }
      if (!response.ok) throw await toApiError(response);
      const grant = await jsonBody(response) as Partial<RealtimeGrant> | null | undefined;
      if (!nonBlank(grant?.streamUrl) || !nonBlank(grant.idToken)) {
        throw new RealtimeSetupError("Invalid realtime grant");
      }
      return { streamUrl: grant.streamUrl, idToken: grant.idToken };
    });
  }

  fetchEnvironment(etag: string | null, access: AbortSignal): Promise<LoadResult> {
    return this.withDeadline<LoadResult>(access, async signal => {
      const response = await this.request("prompts?format=parts-v1", "GET", signal, etag);
      const tag = response.headers.get("ETag");
      if (response.status === 304) {
        // If-None-Match uses weak comparison, so a proxy may add or remove W/.
        if (!etag || tag?.replace(/^W\//, "") !== etag.replace(/^W\//, "")) {
          throw new EvalwrightApiError(304, "INVALID_RESPONSE", "The API answered 304 without a matching ETag");
        }
        return { kind: "unchanged" };
      }
      if (!response.ok) throw await toApiError(response);
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new EvalwrightApiError(response.status, "INVALID_RESPONSE", "Expected a complete prompt snapshot");
      }
      const body = await jsonBody(response) as { prompts?: unknown } | null | undefined;
      if (!Array.isArray(body?.prompts) || !body.prompts.every(isPrompt)) {
        throw new EvalwrightApiError(response.status, "INVALID_RESPONSE", "The API returned an invalid prompt snapshot");
      }
      // A wildcard matches any deployment and cannot validate this particular snapshot.
      const validator = tag && /^(?:W\/)?"[!#-~\x80-\xff]*"$/.test(tag) ? tag : null;
      return { kind: "fresh", etag: validator, prompts: body.prompts };
    });
  }
}
