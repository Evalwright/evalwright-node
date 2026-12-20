import type { DeployedTemplate } from "../contracts.js";
import { describe, expect, it } from "vitest";
import { EvalwrightApiError } from "../errors.js";
import type { Logger } from "../logger.js";
import {
  EnvironmentCache,
  MISS_REFRESH_FLOOR_MS,
  STALE_LIMIT_MS,
  type LoadResult,
} from "../environment-cache.js";

const TTL = 30_000;
const silent: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const prompt = (promptId: string, version: string): DeployedTemplate => ({
  promptId,
  template: [`${promptId} `, { name: "name" }, ` (${version})`],
  version,
  promptVersionId: `${promptId}-${version}`,
});
const fresh = (etag: string, ...prompts: DeployedTemplate[]): LoadResult => ({ kind: "fresh", etag, prompts });

const harness = (ttlMs = TTL) => {
  let clock = 1_000_000;
  const sentEtags: Array<string | null> = [];
  const queue: Array<() => Promise<LoadResult>> = [];
  const warnings: string[] = [];
  const cache = new EnvironmentCache({
    ttlMs,
    logger: { ...silent, warn: (m: string) => warnings.push(m) },
    now: () => clock,
    onRefusal: () => undefined,
    load: (etag) => {
      sentEtags.push(etag);
      const next = queue.shift();
      if (!next) throw new Error("unexpected load");
      return next();
    },
  });
  return {
    cache,
    sentEtags,
    warnings,
    answer: (result: LoadResult) => queue.push(() => Promise.resolve(result)),
    fail: (err: unknown) => queue.push(() => Promise.reject(err)),
    hold: () => {
      let release!: (result: LoadResult) => void;
      queue.push(() => new Promise<LoadResult>((resolve) => (release = resolve)));
      return (result: LoadResult) => release(result);
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
};

describe("EnvironmentCache — one snapshot for the whole environment", () => {
  it("loads every prompt in one call and serves each from memory", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1"), prompt("b", "v4")));

    expect((await h.cache.get("a")).version).toBe("v1");
    expect((await h.cache.get("b")).version).toBe("v4");
    expect(h.sentEtags).toEqual([null]);
  });

  it("shares one load between concurrent first calls for different prompts", async () => {
    const h = harness();
    const release = h.hold();

    const pending = Promise.all([h.cache.get("a"), h.cache.get("b"), h.cache.get("a")]);
    release(fresh('"e1"', prompt("a", "v1"), prompt("b", "v1")));
    await pending;

    expect(h.sentEtags).toHaveLength(1);
  });
});

describe("EnvironmentCache — freshness", () => {
  it("serves the stale snapshot at once past the TTL and refreshes behind the call", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    h.advance(TTL);
    h.answer(fresh('"e2"', prompt("a", "v2")));
    expect((await h.cache.get("a")).version).toBe("v1");
    await flush();

    expect((await h.cache.get("a")).version).toBe("v2");
  });

  it("revalidates with the ETag it holds and keeps the snapshot on 304", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    h.advance(TTL);
    h.answer({ kind: "unchanged" });
    await h.cache.get("a");
    await flush();

    expect(h.sentEtags).toEqual([null, '"e1"']);
    h.advance(TTL - 1);
    expect((await h.cache.get("a")).version).toBe("v1");
    expect(h.sentEtags).toHaveLength(2);
  });

  it("waits for a fresh snapshot once the held one is older than the stale limit", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    h.advance(STALE_LIMIT_MS);
    h.answer(fresh('"e2"', prompt("a", "v2")));
    expect((await h.cache.get("a")).version).toBe("v2");
  });
});

describe("EnvironmentCache — a prompt the snapshot does not have", () => {
  it("joins an active deployment refresh even for a new snapshot", async () => {
    const h = harness();
    h.answer(fresh("e1", prompt("a", "v1")));
    await h.cache.get("a");
    const release = h.hold();
    h.cache.revalidate();
    const read = h.cache.get("b");
    release(fresh("e2", prompt("b", "v2")));
    await expect(read).resolves.toMatchObject({ version: "v2" });
    expect(h.sentEtags).toEqual([null, "e1"]);
  });

  it.each([0, 250])("waits on a miss if the short TTL of %i ms already triggered a refresh", async ttl => {
    const h = harness(ttl);
    h.answer(fresh("e1", prompt("a", "v1")));
    await h.cache.get("a");
    h.advance(ttl);
    h.answer(fresh("e2", prompt("b", "v2")));
    await expect(h.cache.get("b")).resolves.toMatchObject({ version: "v2" });
    expect(h.sentEtags).toEqual([null, "e1"]);
  });

  it("rejects a 304 after a snapshot without a validator", async () => {
    const h = harness();
    h.answer({ kind: "fresh", etag: null, prompts: [prompt("a", "v1")] });
    await h.cache.get("a");
    h.advance(MISS_REFRESH_FLOOR_MS);
    h.answer({ kind: "unchanged" });
    await expect(h.cache.get("b")).rejects.toMatchObject({ status: 304, code: "INVALID_RESPONSE" });
    expect((await h.cache.get("a")).version).toBe("v1");
  });

  it("refreshes once before reporting it missing", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    h.advance(MISS_REFRESH_FLOOR_MS);
    h.answer(fresh('"e2"', prompt("a", "v1"), prompt("new", "v1")));
    expect((await h.cache.get("new")).version).toBe("v1");
  });

  it("reports NOT_FOUND when the refreshed snapshot still lacks it", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    h.advance(MISS_REFRESH_FLOOR_MS);
    h.answer({ kind: "unchanged" });
    const error = await h.cache.get("ghost").catch((err: unknown) => err);

    expect(error).toBeInstanceOf(EvalwrightApiError);
    expect((error as EvalwrightApiError).status).toBe(404);
  });

  // A misspelt id in a hot loop must not become a request per call.
  it("does not refresh again for a miss against a snapshot younger than the floor", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    await expect(h.cache.get("ghost")).rejects.toBeInstanceOf(EvalwrightApiError);
    await expect(h.cache.get("ghost")).rejects.toBeInstanceOf(EvalwrightApiError);
    expect(h.sentEtags).toHaveLength(1);
  });
});

describe("EnvironmentCache — failed refreshes", () => {
  it.each([401, 403])("drops the snapshot when a refresh is refused with %i", async (status) => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    h.advance(TTL);
    h.fail(new EvalwrightApiError(status, "REFUSED", "no"));
    await h.cache.get("a");
    await flush();

    h.fail(new EvalwrightApiError(status, "REFUSED", "no"));
    await expect(h.cache.get("a")).rejects.toBeInstanceOf(EvalwrightApiError);
  });

  it("keeps serving through a transient failure, warns, and backs off a TTL", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    h.advance(TTL);
    h.fail(new EvalwrightApiError(503, "UNAVAILABLE", "down"));
    expect((await h.cache.get("a")).version).toBe("v1");
    await flush();
    expect((await h.cache.get("a")).version).toBe("v1");

    expect(h.sentEtags).toHaveLength(2);
    expect(h.warnings.some((w) => w.includes("503"))).toBe(true);
  });

  it("propagates a failure when there is no snapshot to fall back on", async () => {
    const h = harness();
    h.fail(new TypeError("fetch failed"));

    await expect(h.cache.get("a")).rejects.toThrow("fetch failed");
  });
});

describe("EnvironmentCache — revalidate", () => {
  // A push signal says the environment changed. The cache refreshes behind the call with the ETag it
  // holds, without waiting out the TTL.
  it("refreshes a fresh snapshot behind the call, with its ETag", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    h.answer(fresh('"e2"', prompt("a", "v2")));
    h.cache.revalidate();
    await flush();

    expect(h.sentEtags).toEqual([null, '"e1"']);
    expect((await h.cache.get("a")).version).toBe("v2");
  });

  it("does nothing before there is a snapshot to revalidate", async () => {
    const h = harness();
    h.cache.revalidate();
    await flush();

    expect(h.sentEtags).toEqual([]);
  });
});

describe("EnvironmentCache — invalidate", () => {
  it("reloads the environment on the next call, without an ETag", async () => {
    const h = harness();
    h.answer(fresh('"e1"', prompt("a", "v1")));
    await h.cache.get("a");

    h.cache.invalidate();
    h.answer(fresh('"e2"', prompt("a", "v2")));

    expect((await h.cache.get("a")).version).toBe("v2");
    expect(h.sentEtags).toEqual([null, null]);
  });

  it("ignores late refusals from an access session that already ended", async () => {
    const h = harness();
    h.fail(new EvalwrightApiError(401, "REFUSED", "late"));
    const first = h.cache.get("a");
    h.cache.deny(new EvalwrightApiError(403, "REFUSED", "revoked"));
    h.answer(fresh("new", prompt("a", "v2")));
    const next = h.cache.get("a");

    await expect(first).rejects.toMatchObject({ status: 403 });
    await expect(next).resolves.toMatchObject({ version: "v2" });
    await expect(h.cache.get("a")).resolves.toMatchObject({ version: "v2" });
    expect(h.sentEtags).toEqual([null, null]);
  });

  it("does not store a load that was in flight when it was called", async () => {
    const h = harness();
    const release = h.hold();
    const first = h.cache.get("a");

    h.cache.invalidate();
    release(fresh('"e1"', prompt("a", "v1")));
    await first;

    h.answer(fresh('"e2"', prompt("a", "v2")));
    expect((await h.cache.get("a")).version).toBe("v2");
  });
});

describe("EnvironmentCache — overlapping events", () => {
  it("uses a queued deployment that finished before the original read resumed", async () => {
    const h = harness();
    const release = h.hold();
    const read = h.cache.get("new");
    h.cache.revalidate();
    h.answer(fresh("after", prompt("new", "v2")));
    release(fresh("before"));
    await expect(read).resolves.toMatchObject({ version: "v2" });
    expect(h.sentEtags).toEqual([null, "before"]);
  });

  it.each([1, 2, 5])("shares all %i queued refreshes before reporting a miss", async updates => {
    const h = harness();
    let release = h.hold();
    const reads = Promise.allSettled([h.cache.get("new"), h.cache.get("new"), h.cache.get("absent")]);
    const expected: Array<string | null> = [null];
    for (let i = 0; i < updates; i++) {
      const next = h.hold();
      h.cache.revalidate();
      h.cache.revalidate();
      const tag = `e${i}`;
      expected.push(tag);
      release(fresh(tag));
      await flush();
      release = next;
    }
    release(fresh("after", prompt("new", "v2")));
    expect(await reads).toMatchObject([
      { status: "fulfilled", value: { version: "v2" } },
      { status: "fulfilled", value: { version: "v2" } },
      { status: "rejected", reason: { status: 404, code: "NOT_FOUND" } },
    ]);
    expect(h.sentEtags).toEqual(expected);
  });

  it("reports a failed final refresh after successive deployments", async () => {
    const h = harness();
    const first = h.hold();
    const read = h.cache.get("missing").catch((error: unknown) => error);
    const second = h.hold();
    h.cache.revalidate();
    first(fresh("one"));
    await flush();
    h.cache.revalidate();
    const failure = new EvalwrightApiError(503, "UNAVAILABLE", "offline");
    h.fail(failure);
    second(fresh("two"));
    expect(await read).toBe(failure);
    expect(h.sentEtags).toEqual([null, "one", "two"]);
  });

  it.each([true, false])("keeps the longest overlapping retry delay (longer first: %s)", async longerFirst => {
    const h = harness();
    const longer = new EvalwrightApiError(429, "LIMIT", "slow down", undefined, 1_060_000);
    const shorter = new EvalwrightApiError(503, "UNAVAILABLE", "offline", undefined, 1_010_000);
    h.fail(longerFirst ? longer : shorter);
    h.fail(longerFirst ? shorter : longer);
    const a = h.cache.get("p");
    h.cache.invalidate();
    const b = h.cache.get("p");
    await Promise.allSettled([a, b]);
    h.advance(59_999);
    h.answer(fresh("ok", prompt("p", "v1")));
    await expect(h.cache.get("p")).rejects.toBe(longer);
    expect(h.sentEtags).toHaveLength(2);
    h.advance(1);
    await expect(h.cache.get("p")).resolves.toMatchObject({ version: "v1" });
  });

  it("honors a server delay without overwriting a newer snapshot after invalidation", async () => {
    const h = harness();
    const failure = new EvalwrightApiError(429, "LIMIT", "slow down", undefined, 1_060_000);
    h.fail(failure);
    const old = h.cache.get("p").catch((error: unknown) => error);
    h.cache.invalidate();
    h.answer(fresh("new", prompt("p", "v2")));
    const current = h.cache.get("p");
    expect(await old).toBe(failure);
    await expect(current).resolves.toMatchObject({ version: "v2" });
    h.advance(TTL);
    h.cache.revalidate();
    await expect(h.cache.get("p")).resolves.toMatchObject({ version: "v2" });
    await expect(h.cache.get("missing")).rejects.toBe(failure);
    expect(h.sentEtags).toEqual([null, null]);
    h.advance(TTL);
    h.answer(fresh("next", prompt("missing", "v3")));
    await expect(h.cache.get("missing")).resolves.toMatchObject({ version: "v3" });
    expect(h.sentEtags).toEqual([null, null, "new"]);
  });

  it.each([true, false])("queues one follow-up during a load (cold: %s)", async (cold) => {
    const h = harness();
    if (!cold) {
      h.answer(fresh("e1", prompt("a", "v1")));
      await h.cache.get("a");
    }
    const release = h.hold();
    const first = cold ? h.cache.get("a") : h.cache.revalidate();
    h.cache.revalidate();
    h.cache.revalidate();
    h.answer(fresh("e3", prompt("a", "v3")));
    release(fresh("e2", prompt("a", "v2")));
    await first;
    await flush();
    expect(h.sentEtags).toEqual(cold ? [null, "e2"] : [null, "e1", "e2"]);
    expect((await h.cache.get("a")).version).toBe("v3");
  });

  it("discards pending updates on invalidation", async () => {
    const h = harness();
    const release = h.hold();
    const first = h.cache.get("a");
    h.cache.revalidate();
    h.cache.invalidate();
    release(fresh("e1", prompt("a", "v1")));
    await first;
    await flush();
    expect(h.sentEtags).toEqual([null]);
  });

  it.each([429, 503])("preserves %i on concurrent misses and during backoff until revalidation", async status => {
    const h = harness();
    h.answer(fresh("e1", prompt("a", "v1")));
    await h.cache.get("a");
    h.advance(TTL);
    const failure = new EvalwrightApiError(status, "UNAVAILABLE", "down");
    h.fail(failure);
    await Promise.all(["x", "y"].map(id => expect(h.cache.get(id)).rejects.toBe(failure)));
    await expect(h.cache.get("z")).rejects.toBe(failure);
    expect((await h.cache.get("a")).version).toBe("v1");
    expect(h.sentEtags).toEqual([null, "e1"]);
    expect(h.warnings).toHaveLength(1);
    h.advance(TTL);
    h.answer({ kind: "unchanged" });
    await expect(h.cache.get("z")).rejects.toMatchObject({ status: 404, code: "NOT_FOUND" });
    h.advance(TTL);
    h.answer(fresh("e2", prompt("x", "v2")));
    expect((await h.cache.get("x")).version).toBe("v2");
  });
});
