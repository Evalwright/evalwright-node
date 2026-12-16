import { describe, expect, it, vi } from "vitest";
import { EvalwrightApiError } from "../errors.js";
import type { Logger } from "../logger.js";
import { RealtimeSetupError, RealtimeSubscription, parseServerSentEvents, type RealtimeGrant } from "../realtime.js";

const flush = async (times = 5) => {
  for (let i = 0; i < times; i += 1) await new Promise((r) => setTimeout(r, 0));
};

describe("parseServerSentEvents", () => {
  it("splits a stream into named events, across chunk boundaries", () => {
    const parser = parseServerSentEvents();
    const events = [
      ...parser.push('event: put\ndata: {"path":"/","da'),
      ...parser.push('ta":null}\n\nevent: keep-alive\ndata: null\n\n'),
    ];

    expect(events).toEqual(["put", "keep-alive"]);
  });

  it("accepts CRLF line endings", () => {
    const events = parseServerSentEvents().push("event: patch\r\ndata: {}\r\n\r\n");
    expect(events).toEqual(["patch"]);
  });
});

const openStream = () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
  const encoder = new TextEncoder();
  return {
    response: () => new Response(body, { status: 200, headers: { "Content-Type": "text/event-stream" } }),
    send: (event: string, data = "null") => controller.enqueue(encoder.encode(`event: ${event}\ndata: ${data}\n\n`)),
    end: () => controller.close(),
  };
};

const harness = (grants: Array<RealtimeGrant | null | Error>) => {
  const requested: string[] = [];
  const streams: Array<ReturnType<typeof openStream>> = [];
  const extraResponses: Array<(url: string) => Response> = [];
  const changes: number[] = [];
  const denials: Error[] = [];
  const sleeps: number[] = [];
  const logs: string[] = [];
  const logger: Logger = {
    debug: (m) => logs.push(`debug ${m}`),
    info: (m) => logs.push(`info ${m}`),
    warn: (m) => logs.push(`warn ${m}`),
    error: (m) => logs.push(`error ${m}`),
  };
  const subscription = new RealtimeSubscription({
    requestGrant: async () => {
      const next = grants.shift();
      if (next instanceof Error) throw next;
      if (next === undefined) throw new Error("no more grants");
      return next;
    },
    onAccessLost: reason => denials.push(reason),
    onChange: () => changes.push(Date.now()),
    logger,
    fetch: async (input, init) => {
      const url = String(input instanceof Request ? input.url : input);
      requested.push(`${init?.redirect ?? "follow"} ${new Headers(init?.headers).get("accept")} ${url}`);
      const override = extraResponses.shift();
      if (override) return override(url);
      const stream = openStream();
      streams.push(stream);
      return stream.response();
    },
    sleep: async (ms) => {
      sleeps.push(ms);
    },
  });
  return { subscription, requested, streams, extraResponses, changes, sleeps, logs, denials };
};

const grant = (token = "id-1"): RealtimeGrant => ({
  streamUrl: "https://db.example/orgs/o/staging.json",
  idToken: token,
});

describe("RealtimeSubscription", () => {
  it("opens the stream with the granted token and asks for server-sent events", async () => {
    const h = harness([grant("tok")]);
    h.subscription.start();
    await flush();

    expect(h.requested).toEqual(["manual text/event-stream https://db.example/orgs/o/staging.json?auth=tok"]);
    h.subscription.close();
  });

  it("reports a change for every put or patch, and ignores keep-alives", async () => {
    const h = harness([grant()]);
    h.subscription.start();
    await flush();

    h.streams[0]!.send("put", '{"path":"/","data":null}');
    h.streams[0]!.send("keep-alive");
    h.streams[0]!.send("patch", '{"path":"/p","data":{}}');
    await flush();

    expect(h.changes).toHaveLength(2);
    h.subscription.close();
  });

  it("stays off when the server has no realtime configured", async () => {
    const h = harness([null]);
    h.subscription.start();
    await flush();

    expect(h.requested).toEqual([]);
    expect(h.sleeps).toEqual([]);
  });

  it("stops for good when the key is refused", async () => {
    const h = harness([new EvalwrightApiError(401, "UNAUTHORIZED", "revoked")]);
    h.subscription.start();
    await flush();

    expect(h.requested).toEqual([]);
    expect(h.logs.some((l) => l.startsWith("warn"))).toBe(true);
    expect(h.denials).toHaveLength(1);
  });

  it("reconnects with a new token when the old one is revoked", async () => {
    const h = harness([grant("first"), grant("second")]);
    h.subscription.start();
    await flush();

    h.streams[0]!.send("auth_revoked", '"credential is no longer valid"');
    await flush();

    expect(h.requested.at(-1)).toContain("auth=second");
    h.subscription.close();
  });

  // Asking for another at once would spend the project's sign-in budget in a tight loop.
  it("waits before asking for another token when the stream refuses one", async () => {
    const h = harness([grant("first"), grant("second")]);
    h.extraResponses.push(() => new Response(null, { status: 401 }));
    h.subscription.start();
    await flush();

    expect(h.sleeps).toHaveLength(1);
    expect(h.requested.at(-1)).toContain("auth=second");
    h.subscription.close();
  });

  it("reconnects with backoff when the stream ends", async () => {
    const h = harness([grant(), grant()]);
    h.subscription.start();
    await flush();

    h.streams[0]!.end();
    await flush();

    expect(h.sleeps.length).toBeGreaterThan(0);
    expect(h.requested).toHaveLength(2);
    h.subscription.close();
  });

  it.each(["text/event-stream", "text/html"])("backs off on repeated short %s responses", async type => {
    const h = harness([...Array.from({ length: 20 }, () => grant()), null]);
    for (let i = 0; i < 20; i++) {
      h.extraResponses.push(() => new Response("", { headers: { "Content-Type": type } }));
    }
    h.subscription.start();
    await flush();
    expect(h.sleeps.slice(0, 4)).toEqual([1_000, 2_000, 4_000, 8_000]);
    expect(h.sleeps).toHaveLength(20);
    expect(h.sleeps.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThanOrEqual(900_000);
  });

  it("ignores event-like text in a non-stream response", async () => {
    const h = harness([grant(), null]);
    h.extraResponses.push(() => new Response("event: cancel\n\n"));
    h.subscription.start();
    await flush();
    expect(h.denials).toEqual([]);
    expect(h.sleeps).toEqual([1_000]);
    expect(h.logs).toContain("warn expected a text/event-stream response");
  });

  it("resets backoff only after a stable stream", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    const h = harness([new Error("offline"), grant(), grant(), null]);
    try {
      h.subscription.start();
      await flush();
      h.streams[0]!.end();
      await flush();
      now.mockReturnValue(60_000);
      h.streams[1]!.end();
      await flush();
      expect(h.sleeps).toEqual([1_000, 2_000, 1_000]);
    } finally {
      now.mockRestore();
      h.subscription.close();
    }
  });

  it("respects HTTP dates on stream refusal without shortening backoff", async () => {
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.UTC(2026, 0, 1));
    const h = harness([grant(), grant(), grant(), grant(), null]);
    try {
      for (const value of [new Date(Date.now() + 90_000).toUTCString(), "1", "invalid", "9999-01-01"]) {
        h.extraResponses.push(() => new Response(null, { status: 503, headers: { "Retry-After": value } }));
      }
      h.subscription.start();
      await flush();
      expect(h.sleeps).toEqual([90_000, 2_000, 4_000, 8_000]);
    } finally {
      now.mockRestore();
      h.subscription.close();
    }
  });

  it.each(["", "   ", "bad-url", "https://["])("stops on an invalid stream URL %j", async streamUrl => {
    const h = harness([{ ...grant(), streamUrl }, null]);
    h.subscription.start();
    await flush();
    expect(h.requested).toEqual([]);
    expect(h.sleeps).toEqual([]);
    expect(h.logs).toContain("warn realtime updates stopped: Invalid realtime URL");
  });

  it.each(["", "https://["])("stops on an invalid redirect %j", async location => {
    const h = harness([grant(), null]);
    h.extraResponses.push(() => new Response(null, { status: 307, headers: { location } }));
    h.subscription.start();
    await flush();
    expect(h.requested).toHaveLength(1);
    expect(h.sleeps).toEqual([]);
    expect(h.logs).toContain("warn realtime updates stopped: Invalid realtime URL");
  });

  it("follows a 307 and keeps the token on the new location", async () => {
    const h = harness([{ ...grant("tok"), streamUrl: "https://project.firebaseio.com/orgs/o/staging.json" }]);
    h.extraResponses.push(() => new Response(null, { status: 307, headers: { Location: "https://s2.firebaseio.com/orgs/o/staging.json" } }));
    h.subscription.start();
    await flush();

    expect(h.requested.at(-1)).toBe("manual text/event-stream https://s2.firebaseio.com/orgs/o/staging.json?auth=tok");
    h.subscription.close();
  });

  // The database cancels a stream when its rules stop allowing the read.
  it("stops when the database cancels the stream", async () => {
    const h = harness([grant(), grant()]);
    h.subscription.start();
    await flush();

    h.streams[0]!.send("cancel");
    await flush();
    expect(h.denials).toHaveLength(1);
    expect(h.denials[0]).toBeInstanceOf(EvalwrightApiError);
    expect(h.denials[0]).toMatchObject({ status: 403, code: "ACCESS_REVOKED" });

    expect(h.requested).toHaveLength(1);
  });

  it("stops with a warning instead of retrying an unusable grant", async () => {
    const h = harness([new RealtimeSetupError("Invalid realtime grant"), grant()]);
    h.subscription.start();
    await flush();

    expect(h.requested).toHaveLength(0);
    expect(h.sleeps).toHaveLength(0);
    expect(h.logs).toContain("warn realtime updates stopped: Invalid realtime grant");
  });

  it("stops with a warning after too many redirects", async () => {
    const h = harness([grant(), grant()]);
    for (let i = 0; i < 4; i += 1) {
      h.extraResponses.push(() => new Response(null, { status: 307, headers: { location: "https://db.example/next.json" } }));
    }
    h.subscription.start();
    await flush();

    expect(h.requested).toHaveLength(4);
    expect(h.sleeps).toHaveLength(0);
    expect(h.logs).toContain("warn realtime updates stopped: Too many realtime redirects");
  });

  it("does not reconnect after close", async () => {
    const h = harness([grant(), grant()]);
    h.subscription.start();
    await flush();

    h.subscription.close();
    await flush();

    expect(h.requested).toHaveLength(1);
  });
});

describe("realtime boundaries", () => {
  it("handles an event boundary split at every byte", () => {
    const parser = parseServerSentEvents();
    const events = [..."event: patch\r\ndata: {}\r\n\r\n"].flatMap(c => parser.push(c));
    expect(events).toHaveLength(1);
  });

  it.each(["http://db.example/events", "https://other.example/events", "https://db.example:8443/events"])(
    "does not forward a credential to %s", async (location) => {
      const h = harness([grant(), grant()]);
      h.extraResponses.push(() => new Response(null, { status: 307, headers: { location } }));
      h.subscription.start();
      await flush();
      h.subscription.close();
      expect(h.requested).toHaveLength(1);
      expect(h.sleeps).toHaveLength(0);
      expect(h.logs).toContain("warn realtime updates stopped: Untrusted realtime destination");
    });

  it("does not log transport errors containing credentials", async () => {
    const h = harness([new Error("secret"), grant(), null]);
    h.extraResponses.push(() => { throw new Error("secret"); });
    h.subscription.start();
    await flush();
    h.subscription.close();
    expect(h.logs.join(" ")).not.toContain("secret");
  });
});

describe("connection cleanup", () => {
  it("removes each reconnect listener before requesting a new grant", async () => {
    vi.useFakeTimers();
    const added = vi.spyOn(AbortSignal.prototype, "addEventListener");
    const removed = vi.spyOn(AbortSignal.prototype, "removeEventListener");
    const counts: number[] = [];
    const subscription = new RealtimeSubscription({
      requestGrant: async signal => {
        counts.push(added.mock.contexts.filter(target => target === signal).length -
          removed.mock.contexts.filter(target => target === signal).length);
        if (counts.length === 16) return null;
        throw new Error("offline");
      },
      onAccessLost: () => {},
      onChange: () => {},
      logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
    });
    try {
      subscription.start();
      await vi.advanceTimersByTimeAsync(900_000);
      expect(counts).toEqual(Array(16).fill(0));
    } finally {
      subscription.close();
      added.mockRestore();
      removed.mockRestore();
      vi.useRealTimers();
    }
  });

  it.each(["cancel", "auth_revoked"])("cancels the stream reader on %s", async event => {
    const h = harness([grant(), null]);
    const cancel = vi.fn();
    const body = new ReadableStream({
      start(ctrl) { ctrl.enqueue(new TextEncoder().encode(`event: ${event}\ndata: null\n\n`)); },
      cancel,
    });
    h.extraResponses.push(() => new Response(body, { headers: { "Content-Type": "text/event-stream; charset=utf-8" } }));
    h.subscription.start();
    await flush();
    h.subscription.close();
    expect(cancel).toHaveBeenCalledTimes(1);
    expect(body.locked).toBe(false);
  });

  it("rejects oversized partial lines", () => {
    const parser = parseServerSentEvents();
    expect(() => parser.push("x".repeat(65_537))).toThrow();
  });

  it("ignores large Firebase data fields without losing the deployment event", () => {
    const parser = parseServerSentEvents();
    parser.push("event: put\ndata: ");
    parser.push("x".repeat(70_000));
    expect(parser.push("\n\n")).toEqual(["put"]);
  });
});
