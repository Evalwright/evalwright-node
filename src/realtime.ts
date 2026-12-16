import type { RealtimeGrant as Grant } from "./contracts.js";
import { EvalwrightApiError, retryAfterMs } from "./errors.js";
import type { Logger } from "./logger.js";

export type RealtimeGrant = Pick<Grant, "streamUrl" | "idToken">;

// A grant or destination that another attempt cannot fix, so realtime stops instead of retrying.
export class RealtimeSetupError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RealtimeSetupError";
  }
}

export class RealtimeRetryError extends Error {
  readonly delayMs: number;

  constructor(response: Response) {
    super("Realtime temporarily unavailable");
    // Larger timeouts fire immediately in Node.
    this.delayMs = Math.min(2 ** 31 - 1, retryAfterMs(response));
  }
}

interface RealtimeOptions {
  requestGrant: (signal: AbortSignal) => Promise<RealtimeGrant | null>;
  onChange: () => void;
  onAccessLost: (reason: Error) => void;
  logger: Logger;
  fetch?: typeof fetch;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

// Firebase events only trigger an API refresh. Ignore payloads and bound partial lines.
export const parseServerSentEvents = () => {
  let line = "";
  let event = "";
  let afterCR = false;
  return {
    push(chunk: string): string[] {
      const events: string[] = [];
      if (!chunk) return events;
      const text = afterCR && chunk.startsWith("\n") ? chunk.slice(1) : chunk;
      afterCR = chunk.endsWith("\r");
      const lines = text.split(/\r\n|[\r\n]/);
      lines[0] = line + lines[0];
      line = lines.pop() ?? "";
      if (line.startsWith("data:")) line = "data:";
      if (line.length > 65_536) throw new Error("Oversized realtime event line");
      for (const field of lines) {
        if (field.startsWith("event:")) event = field.slice(6).trim();
        else if (!field) {
          if (event) events.push(event);
          event = "";
        }
      }
      return events;
    },
  };
};

// A key has 20 grants per 15 minutes. Short connections must not reset the delay.
const MAX_BACKOFF_MS = 60_000;
const BACKOFF_MS = [1_000, 2_000, 4_000, 8_000, 16_000, 30_000];
const MAX_REDIRECTS = 3;

const defaultSleep = (ms: number, signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    if (signal.aborted) return resolve();
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, ms);
    (timer as unknown as { unref?: () => void }).unref?.();
    signal.addEventListener("abort", finish, { once: true });
  });

const firebaseHost = (url: URL): boolean =>
  !url.port && (url.hostname.endsWith(".firebaseio.com") || url.hostname.endsWith(".firebasedatabase.app"));

const streamUrl = (target: string, token: string, from?: URL): URL => {
  let url: URL;
  try {
    url = new URL(target, from);
  } catch {
    throw new RealtimeSetupError("Invalid realtime URL");
  }
  if (!target.trim()) throw new RealtimeSetupError("Invalid realtime URL");
  // Firebase can route a stream to a different database shard.
  if (url.protocol !== "https:" || url.username || url.password ||
      (from && url.origin !== from.origin && !(firebaseHost(from) && firebaseHost(url)))) {
    throw new RealtimeSetupError("Untrusted realtime destination");
  }
  url.searchParams.set("auth", token);
  return url;
};

export class RealtimeSubscription {
  private readonly controller = new AbortController();
  private readonly fetch: typeof fetch;
  private readonly sleep: NonNullable<RealtimeOptions["sleep"]>;
  private started = false;

  constructor(private readonly options: RealtimeOptions) {
    this.fetch = options.fetch ?? globalThis.fetch;
    this.sleep = options.sleep ?? defaultSleep;
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    void this.run();
  }

  close(): void {
    this.controller.abort();
  }

  private async run(): Promise<void> {
    const { logger } = this.options;
    const { signal } = this.controller;
    let attempt = 0;
    while (!signal.aborted) {
      let retryAfter = 0;
      try {
        const grant = await this.options.requestGrant(signal);
        if (signal.aborted) return;
        if (!grant) {
          logger.debug("realtime updates are not configured on this server; relying on the cache TTL");
          return;
        }
        if (await this.stream(grant, () => { attempt = 0; }) === "stop") return;
      } catch (err) {
        if (signal.aborted) return;
        if (err instanceof RealtimeSetupError) {
          logger.warn(`realtime updates stopped: ${err.message}`);
          return;
        }
        if (err instanceof EvalwrightApiError && (err.status === 401 || err.status === 403)) {
          this.options.onAccessLost(err);
          logger.warn(`realtime updates stopped: the key was refused (${String(err.status)})`);
          return;
        }
        if (err instanceof RealtimeRetryError) retryAfter = err.delayMs;
        // Transport errors may contain the authenticated stream URL.
        logger.debug("realtime connection failed; retrying");
      }
      if (signal.aborted) return;
      await this.sleep(Math.max(retryAfter, BACKOFF_MS[attempt++] ?? MAX_BACKOFF_MS), signal);
    }
  }

  private async stream(grant: RealtimeGrant, onStable: () => void): Promise<"retry" | "stop"> {
    const { signal } = this.controller;
    let url = streamUrl(grant.streamUrl, grant.idToken);
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const response = await this.fetch(url.href, {
        headers: { Accept: "text/event-stream" },
        redirect: "manual",
        signal,
      });
      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400) {
        await response.body?.cancel();
        url = streamUrl(location ?? "", grant.idToken, url);
        continue;
      }
      const type = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
      if (signal.aborted || !response.ok || !response.body || type !== "text/event-stream") {
        await response.body?.cancel();
        if (signal.aborted) return "stop";
        if (response.ok) {
          this.options.logger.warn("expected a text/event-stream response");
          return "retry";
        }
        this.options.logger.warn(`realtime stream refused with ${String(response.status)}`);
        throw new RealtimeRetryError(response);
      }
      const openedAt = Date.now();
      try {
        return await this.read(response.body);
      } finally {
        if (Date.now() - openedAt >= MAX_BACKOFF_MS) onStable();
      }
    }
    throw new RealtimeSetupError("Too many realtime redirects");
  }

  private async read(body: ReadableStream<Uint8Array>): Promise<"retry" | "stop"> {
    const { signal } = this.controller;
    const parser = parseServerSentEvents();
    const decoder = new TextDecoder();
    const reader = body.getReader();
    const cancel = () => { void reader.cancel().catch(() => undefined); };
    signal.addEventListener("abort", cancel, { once: true });
    try {
      while (!signal.aborted) {
        const { done, value } = await reader.read();
        if (done || signal.aborted) return "retry";
        for (const event of parser.push(decoder.decode(value, { stream: true }))) {
          if (event === "put" || event === "patch") this.options.onChange();
          else if (event === "auth_revoked") return "retry";
          else if (event === "cancel") {
            this.options.onAccessLost(new EvalwrightApiError(403, "ACCESS_REVOKED", "Realtime access was revoked for this key"));
            this.options.logger.warn("realtime stream cancelled by the database rules; updates stopped");
            return "stop";
          }
        }
      }
      return "stop";
    } finally {
      signal.removeEventListener("abort", cancel);
      cancel();
      reader.releaseLock();
    }
  }
}
