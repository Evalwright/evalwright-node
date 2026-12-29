import { describe, expect, it, vi } from "vitest";
import { EvalwrightClient, EvalwrightApiError, EvalwrightClientError } from "../index.js";
import { client, environmentResponse, installFetch, recordingFetch, templateResponse } from "./fetch-stub.js";
import * as sdk from "../index.js";
import { RealtimeSetupError } from "../realtime.js";
import { PromptTransport } from "../transport.js";

describe("EvalwrightClient constructor", () => {
  it("exposes the prompt resource without its transport or realtime controls", () => {
    const { prompts } = client();
    expect(typeof prompts.resolve).toBe("function");
    expect(typeof prompts.invalidate).toBe("function");
    expect(Object.keys(prompts)).toEqual([]);
    expect(prompts).not.toHaveProperty("cache");
    expect(prompts).not.toHaveProperty("revalidate");
    expect(prompts).not.toHaveProperty("requestRealtimeGrant");
    expect(prompts).not.toHaveProperty("apiKey");
  });

  it("rejects construction without an apiKey", () => {
    expect(() => new EvalwrightClient({ apiKey: "", baseUrl: "https://x" })).toThrow(
      EvalwrightClientError,
    );
  });

  it("uses the Evalwright API when no baseUrl is given", async () => {
    const { requests, restore } = recordingFetch(() => templateResponse("Hi"));
    try {
      await new EvalwrightClient({ apiKey: "evw_test" }).prompts.resolve("p");
      expect(requests[0]?.url).toBe("https://api.evalwright.com/v1/prompts?format=parts-v1");
    } finally {
      restore();
    }
  });

  it("rejects an empty baseUrl instead of falling back to the default", () => {
    expect(() => new EvalwrightClient({ apiKey: "evw_test", baseUrl: "" })).toThrow(
      EvalwrightClientError,
    );
  });

  it("rejects a negative or non-finite cache TTL", () => {
    expect(() => client({ cache: { ttlMs: -1 } })).toThrow(EvalwrightClientError);
    expect(() => client({ cache: { ttlMs: Number.NaN } })).toThrow(EvalwrightClientError);
  });

  it.each(["https://api.example.com/", "https://api.example.com//"])(
    "strips trailing slashes from baseUrl so URLs don't double-slash (%s)",
    async (baseUrl) => {
      const { requests, restore } = recordingFetch(() => templateResponse("static"));
      try {
        await client({ baseUrl }).prompts.resolve("p");
        expect(requests[0]?.url).toBe("https://api.example.com/v1/prompts?format=parts-v1");
      } finally {
        restore();
      }
    },
  );
});

describe("prompts.resolve", () => {
  it("fetches the environment with the key and fills the variables locally", async () => {
    const { requests, restore } = recordingFetch(() =>
      templateResponse(["Hello ", { name: "name" }, ", re ", { name: "topic" }], "v3", "prompt-x"),
    );
    try {
      const result = await client().prompts.resolve("prompt-x", {
        vars: { name: "Ahmet", topic: "billing" },
      });

      expect(result).toEqual({
        prompt: "Hello Ahmet, re billing",
        promptVersionId: "ver-v3",
        version: "v3",
      });
      expect(requests).toHaveLength(1);
      expect(requests[0]?.method).toBe("GET");
      expect(requests[0]?.headers.get("authorization")).toBe("Bearer evw_secret");
    } finally {
      restore();
    }
  });

  it("refuses an empty prompt ID as a mistake in the call, before any request", async () => {
    const { requests, restore } = recordingFetch(() => templateResponse("Hi"));
    try {
      for (const id of ["", "  ", undefined as unknown as string]) {
        await expect(client().prompts.resolve(id)).rejects.toThrow(EvalwrightClientError);
      }
      expect(requests).toHaveLength(0);
    } finally {
      restore();
    }
  });

  // Variable values must stay in the caller's process.
  it("never sends variable values to the server", async () => {
    const { requests, restore } = recordingFetch(() => templateResponse(["Hi ", { name: "name" }]));
    try {
      await client().prompts.resolve("p", { vars: { name: "secret-customer-name" } });

      const request = requests[0];
      expect(request?.body).toBeNull();
      expect(request?.url).not.toContain("secret-customer-name");
      expect([...(request?.headers.values() ?? [])].join(" ")).not.toContain(
        "secret-customer-name",
      );
    } finally {
      restore();
    }
  });

  it("serves later calls from memory, with different values each time", async () => {
    const { requests, restore } = recordingFetch(() => templateResponse(["Hi ", { name: "name" }]));
    try {
      const c = client();
      const a = await c.prompts.resolve("p", { vars: { name: "Ada" } });
      const b = await c.prompts.resolve("p", { vars: { name: "Grace" } });

      expect([a.prompt, b.prompt]).toEqual(["Hi Ada", "Hi Grace"]);
      expect(requests).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("fetches again after the cache is invalidated", async () => {
    let version = "v1";
    const { requests, restore } = recordingFetch(() => templateResponse(`Hi (${version})`, version));
    try {
      const c = client();
      await c.prompts.resolve("p");
      version = "v2";
      c.prompts.invalidate();

      expect((await c.prompts.resolve("p")).version).toBe("v2");
      expect(requests).toHaveLength(2);
    } finally {
      restore();
    }
  });

  it("raises a client error naming every missing variable", async () => {
    const { restore } = recordingFetch(() => templateResponse([{ name: "a" }, " ", { name: "b" }, " ", { name: "c" }]));
    try {
      const error = await client()
        .prompts.resolve("p", { vars: { a: "1" } })
        .catch((err: unknown) => err);

      expect(error).toBeInstanceOf(EvalwrightClientError);
      expect((error as Error).message).toMatch(/b/);
      expect((error as Error).message).toMatch(/c/);
    } finally {
      restore();
    }
  });

  it("raises a client error for a malformed placeholder in the template", async () => {
    const { restore } = recordingFetch(() => templateResponse({ error: "Malformed template placeholder: {{ name }}" }));
    try {
      await expect(
        client().prompts.resolve("p", { vars: { name: "x" } }),
      ).rejects.toBeInstanceOf(EvalwrightClientError);
    } finally {
      restore();
    }
  });

  it("wraps a non-2xx response in EvalwrightApiError with structured fields", async () => {
    const { restore } = recordingFetch(
      () =>
        new Response(
          JSON.stringify({ error: { code: "NOT_FOUND", message: "no production version" } }),
          { status: 404, headers: { "Content-Type": "application/json" } },
        ),
    );
    try {
      const error = await client().prompts.resolve("p").catch((err: unknown) => err);

      expect(error).toBeInstanceOf(EvalwrightApiError);
      expect((error as EvalwrightApiError).status).toBe(404);
      expect((error as EvalwrightApiError).code).toBe("NOT_FOUND");
    } finally {
      restore();
    }
  });

  it("rejects at once without a request when the signal is already aborted", async () => {
    const { requests, restore } = recordingFetch(() => templateResponse("Hi"));
    try {
      const controller = new AbortController();
      controller.abort(new Error("stop"));

      await expect(
        client().prompts.resolve("p", { signal: controller.signal }),
      ).rejects.toThrow("stop");
      expect(requests).toHaveLength(0);
    } finally {
      restore();
    }
  });
});

describe("prompts.resolve — environment snapshot", () => {
  it("serves every prompt of the environment from one request", async () => {
    const { requests, restore } = recordingFetch(() =>
      environmentResponse([
        { promptId: "a", template: ["A ", { name: "x" }], version: "v1", promptVersionId: "a1" },
        { promptId: "b", template: ["B ", { name: "x" }], version: "v2", promptVersionId: "b2" },
      ]),
    );
    try {
      const c = client();
      const a = await c.prompts.resolve("a", { vars: { x: "1" } });
      const b = await c.prompts.resolve("b", { vars: { x: "2" } });

      expect([a.prompt, b.prompt]).toEqual(["A 1", "B 2"]);
      expect(requests).toHaveLength(1);
    } finally {
      restore();
    }
  });

  it("reports a prompt the environment does not serve as NOT_FOUND", async () => {
    const { restore } = recordingFetch(() => templateResponse("hi", "v1", "a"));
    try {
      const error = await client().prompts.resolve("ghost").catch((err: unknown) => err);

      expect(error).toBeInstanceOf(EvalwrightApiError);
      expect((error as EvalwrightApiError).status).toBe(404);
      expect((error as Error).message).toMatch(/id/);
    } finally {
      restore();
    }
  });

  // A refresh after the TTL names the snapshot it holds, so an unchanged environment costs a 304
  // instead of every template.
  it("revalidates with If-None-Match and keeps the snapshot on 304", async () => {
    const requests: Request[] = [];
    const restore = installFetch(async (input, init) => {
      const request = new Request(input as RequestInfo, init);
      requests.push(request);
      return requests.length === 1
        ? templateResponse(["Hi ", { name: "name" }], "v1")
        : new Response(null, { status: 304, headers: { ETag: '"etag-1"' } });
    });
    try {
      const c = client({ cache: { ttlMs: 0 } });
      await c.prompts.resolve("p", { vars: { name: "Ada" } });
      const again = await c.prompts.resolve("p", { vars: { name: "Grace" } });
      await new Promise((r) => setTimeout(r, 0));

      expect(again.prompt).toBe("Hi Grace");
      expect(requests[1]?.headers.get("if-none-match")).toBe('"etag-1"');
    } finally {
      restore();
    }
  });
});

describe("realtime", () => {
  const tick = async () => {
    for (let i = 0; i < 6; i += 1) await new Promise((r) => setTimeout(r, 0));
  };

  // A server stream the test can push events into.
  const stream = () => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => (controller = c) });
    return {
      body,
      put: () => controller.enqueue(new TextEncoder().encode('event: put\ndata: {"path":"/","data":{}}\n\n')),
    };
  };

  it("stays off unless asked for", async () => {
    const { requests, restore } = recordingFetch(() => templateResponse("Hi"));
    try {
      const c = client();
      await c.prompts.resolve("p");
      await tick();

      expect(requests.map((r) => r.url)).toEqual(["https://api.example.com/v1/prompts?format=parts-v1"]);
    } finally {
      restore();
    }
  });

  it("revalidates the environment when the stream reports a change", async () => {
    const server = stream();
    const seen: string[] = [];
    const restore = installFetch(async (input, init) => {
      const request = new Request(input as RequestInfo, init);
      seen.push(`${request.method} ${request.url} ${request.headers.get("if-none-match") ?? ""}`.trim());
      if (request.url.endsWith("/v1/realtime/token")) {
        return new Response(
          JSON.stringify({ streamUrl: "https://db.example/orgs/o/production.json", idToken: "t", expiresInSeconds: 3600 }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (request.url.startsWith("https://db.example/")) {
        return new Response(server.body, { status: 200, headers: { "Content-Type": "text/event-stream" } });
      }
      return seen.filter((line) => line.includes("/v1/prompts?format=parts-v1")).length === 1
        ? templateResponse("Hi (v1)", "v1")
        : templateResponse("Hi (v2)", "v2");
    });
    const c = client({ realtime: true, cache: { ttlMs: 3_600_000 } });
    try {
      expect((await c.prompts.resolve("p")).version).toBe("v1");
      await tick();

      server.put();
      await tick();

      expect((await c.prompts.resolve("p")).version).toBe("v2");
      expect(seen).toContain("POST https://api.example.com/v1/realtime/token");
      expect(seen).toContain('GET https://api.example.com/v1/prompts?format=parts-v1 "etag-1"');
    } finally {
      c.close();
      restore();
    }
  });

  it("honors Retry-After before requesting another realtime token", async () => {
    vi.useFakeTimers();
    const { requests, restore } = recordingFetch(() =>
      new Response(null, { status: 429, headers: { "Retry-After": "900" } }));
    const c = client({ realtime: true, logging: { level: "silent" } });
    try {
      await vi.advanceTimersByTimeAsync(899_999);
      expect(requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(requests).toHaveLength(2);
      c.close();
      await vi.advanceTimersByTimeAsync(900_000);
      expect(requests).toHaveLength(2);
    } finally {
      c.close();
      restore();
      vi.useRealTimers();
    }
  });

  it("falls back quietly when the server has no realtime configured", async () => {
    const seen: string[] = [];
    const restore = installFetch(async (input, init) => {
      const request = new Request(input as RequestInfo, init);
      seen.push(request.url);
      if (request.url.endsWith("/v1/realtime/token")) {
        return new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "not configured" } }), { status: 404 });
      }
      return templateResponse("Hi");
    });
    const c = client({ realtime: true });
    try {
      await c.prompts.resolve("p");
      await tick();

      expect(seen.filter((u) => u.endsWith("/v1/realtime/token"))).toHaveLength(1);
      expect(seen.some((u) => u.startsWith("https://db."))).toBe(false);
    } finally {
      c.close();
      restore();
    }
  });
});

describe("prompts.resolve — diagnostics", () => {
  const collect = () => {
    const lines: string[] = [];
    const push = (m: string) => lines.push(m);
    return { lines, sink: { debug: push, warn: push } };
  };

  it("says which prompt and which version answered, at debug", async () => {
    const { lines, sink } = collect();
    const { restore } = recordingFetch(() => templateResponse("hi", "v7", "support-reply"));
    try {
      await client({ logging: { level: "debug", logger: sink } }).prompts.resolve(
        "support-reply",
      );
      expect(lines.some((l) => l.includes('resolved "support-reply" to v7'))).toBe(true);
    } finally {
      restore();
    }
  });

  // The default exists so the SDK cannot chatter into a caller's logs. A successful resolve must
  // print nothing at all.
  it("prints nothing on a successful resolve at the default level", async () => {
    const { lines, sink } = collect();
    const { restore } = recordingFetch(() => templateResponse("hi"));
    try {
      await client({ logging: { logger: sink } }).prompts.resolve("p");
      expect(lines).toEqual([]);
    } finally {
      restore();
    }
  });

  it("warns with the status and code on a refusal, and still throws", async () => {
    const { lines, sink } = collect();
    const { restore } = recordingFetch(
      () =>
        new Response(JSON.stringify({ error: { code: "NOT_FOUND", message: "no such prompt" } }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        }),
    );
    try {
      await expect(
        client({ logging: { logger: sink } }).prompts.resolve("ghost"),
      ).rejects.toBeInstanceOf(EvalwrightApiError);
      expect(lines.some((l) => l.includes("404") && l.includes("NOT_FOUND"))).toBe(true);
    } finally {
      restore();
    }
  });
});

describe("request boundaries", () => {
  it("does not start a fetch for an already cancelled caller", async () => {
    const { requests, restore } = recordingFetch(() => templateResponse("hi"));
    try {
      await expect(client().prompts.resolve("p", { signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
      expect(requests).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it.each(["http://api.example.com", "https://user:password@example.com", "https://example.com/?key=value",
    "https://example.com/#fragment", "file:///tmp/test", "invalid"])("rejects unsafe API URL %s", (baseUrl) => {
    expect(() => client({ baseUrl })).toThrow(EvalwrightClientError);
  });

  it.each([
    "https://api.example.com/v1", "https://api.example.com/v1/", "http://localhost:4000/api/V1",
    "https://api.example.com/v1//", "https://api.example.com/proxy/V1///",
  ])(
    "rejects an API URL that already ends in /v1: %s", (baseUrl) => {
      expect(() => client({ baseUrl })).toThrow(/without the \/v1 suffix/);
    });

  it("allows local HTTP and disables redirects for authenticated API requests", async () => {
    const { requests, restore } = recordingFetch(url => url.endsWith("/token")
      ? new Response(null, { status: 404 }) : templateResponse("hi"));
    const c = client({ realtime: true, baseUrl: "http://127.0.0.1:3000/api" });
    try {
      await c.prompts.resolve("p");
      expect(requests.map(r => r.redirect)).toEqual(["error", "error"]);
      expect(requests[1]?.url).toBe("http://127.0.0.1:3000/api/v1/prompts?format=parts-v1");
    } finally {
      c.close();
      restore();
    }
  });

  it.each([401, 403])("cancels pending reads when a pre-invalidation request returns %i", async status => {
    let reads = 0;
    let pending!: AbortSignal;
    let release!: (response: Response) => void;
    const restore = installFetch(async (_, init) => {
      if (++reads === 1) return new Response(null, { status });
      if (reads > 2) return templateResponse("recovered");
      pending = init!.signal!;
      return new Promise<Response>((resolve, reject) => {
        release = resolve;
        pending.addEventListener("abort", () => reject(pending.reason), { once: true });
      });
    });
    const c = client({ logging: { level: "silent" } });
    try {
      const first = c.prompts.resolve("p");
      c.prompts.invalidate();
      const waiting = Promise.allSettled([c.prompts.resolve("p"), c.prompts.resolve("other")]);
      await expect(first).rejects.toMatchObject({ status });
      release(templateResponse("late"));

      expect(pending.aborted).toBe(true);
      for (const result of await waiting) {
        expect(result).toMatchObject({ status: "rejected", reason: { status } });
      }
      await expect(c.prompts.resolve("p")).resolves.toMatchObject({ prompt: "recovered" });
      expect(reads).toBe(3);
    } finally {
      restore();
    }
  });

  it.each([401, 403])("drops a replacement snapshot when a pre-invalidation request returns %i", async status => {
    let refuse!: (response: Response) => void;
    let reads = 0;
    const restore = installFetch(async () => {
      if (++reads === 1) return new Promise<Response>(resolve => { refuse = resolve; });
      return templateResponse(reads === 2 ? "replacement" : "recovered");
    });
    const c = client({ logging: { level: "silent" } });
    try {
      const first = c.prompts.resolve("p");
      c.prompts.invalidate();
      await expect(c.prompts.resolve("p")).resolves.toMatchObject({ prompt: "replacement" });
      refuse(new Response(null, { status }));
      await expect(first).rejects.toMatchObject({ status });

      await expect(c.prompts.resolve("p")).resolves.toMatchObject({ prompt: "recovered" });
      expect(reads).toBe(3);
    } finally {
      restore();
    }
  });

  it.each([401, 403])("drops cached prompts on realtime grant refusal %i", async (status) => {
    let deny!: (value: Response) => void;
    const token = new Promise<Response>(resolve => { deny = resolve; });
    let reads = 0;
    const restore = installFetch(async input => {
      if (String(input).endsWith("/token")) return token;
      return ++reads === 1 ? templateResponse("old") : new Response(null, { status });
    });
    const c = client({ realtime: true, logging: { level: "silent" } });
    try {
      await c.prompts.resolve("p");
      deny(new Response(null, { status }));
      await new Promise(resolve => setTimeout(resolve, 0));
      await expect(c.prompts.resolve("p")).rejects.toMatchObject({ status });
      expect(reads).toBe(2);
    } finally {
      c.close();
      restore();
    }
  });

  it("cancels a stalled snapshot and reports the realtime refusal to every waiting caller", async () => {
    let pending!: AbortSignal;
    let fail!: (error: Error) => void;
    const restore = installFetch(async (input, init) => {
      if (String(input).endsWith("/token")) return new Response(null, { status: 403 });
      pending = init!.signal!;
      return new Promise<Response>((_, reject) => {
        fail = reject;
        pending.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
      });
    });
    const c = client({ realtime: true, logging: { level: "silent" } });
    try {
      const reads = Promise.allSettled([c.prompts.resolve("a"), c.prompts.resolve("b")]);
      await new Promise(resolve => setTimeout(resolve, 0));
      fail(new Error("late network failure"));
      const results = await reads;
      expect(pending.aborted).toBe(true);
      for (const result of results) expect(result).toMatchObject({ status: "rejected", reason: { status: 403 } });
    } finally {
      c.close();
      restore();
    }
  });

  it("does not return a late snapshot after a realtime refusal", async () => {
    let release!: (value: Response) => void;
    const snapshot = new Promise<Response>(resolve => { release = resolve; });
    const restore = installFetch(async input => String(input).endsWith("/token")
      ? new Response(null, { status: 401 }) : snapshot);
    const c = client({ realtime: true, logging: { level: "silent" } });
    try {
      const read = c.prompts.resolve("p");
      await new Promise(resolve => setTimeout(resolve, 0));
      release(templateResponse("old"));
      await expect(read).rejects.toMatchObject({ status: 401 });
    } finally {
      c.close();
      restore();
    }
  });
});

describe("caller isolation", () => {
  it.each([
    { status: 200, expected: { name: "TimeoutError" } },
    { status: 401, expected: { name: "EvalwrightApiError", status: 401 } },
    { status: 403, expected: { name: "EvalwrightApiError", status: 403 } },
  ])("preserves the correct error when a $status response body stalls", async ({ status, expected }) => {
    vi.useFakeTimers();
    const restore = installFetch(async (_, init) => new Response(new ReadableStream({
      start(controller) {
        init?.signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
      },
    }), { status }));
    try {
      const c = client({ timeoutMs: 100, logging: { level: "silent" } });
      const read = c.prompts.resolve("p").catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      expect(await read).toMatchObject(expected);
    } finally {
      restore();
      vi.useRealTimers();
    }
  });

  it("keeps a shared read alive when one caller cancels", async () => {
    let release!: (value: Response) => void;
    let requests = 0;
    const restore = installFetch(() => {
      requests++;
      return new Promise<Response>(resolve => { release = resolve; });
    });
    try {
      const c = client();
      const controller = new AbortController();
      const first = c.prompts.resolve("p", { signal: controller.signal });
      const second = c.prompts.resolve("p");
      controller.abort();
      await expect(first).rejects.toMatchObject({ name: "AbortError" });
      release(templateResponse("hi"));
      await expect(second).resolves.toMatchObject({ prompt: "hi" });
      expect(requests).toBe(1);
    } finally {
      restore();
    }
  });

  it("aborts an outstanding grant when closed", async () => {
    let stopped = false;
    const restore = installFetch((_input, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        stopped = true;
        reject(init.signal?.reason);
      }, { once: true });
    }));
    try {
      const c = client({ realtime: true });
      c.close();
      c.close();
      await Promise.resolve();
      expect(stopped).toBe(true);
    } finally {
      restore();
    }
  });

  it("rejects malformed snapshots instead of caching them", async () => {
    let count = 0;
    const { restore } = recordingFetch(() => ++count === 1
      ? Response.json({ prompts: [{ promptId: "p" }] }) : templateResponse("valid"));
    try {
      const c = client({ logging: { level: "silent" } });
      await expect(c.prompts.resolve("p")).rejects.toSatisfy(
        (err: unknown) => err instanceof EvalwrightApiError && err.code === "INVALID_RESPONSE",
      );
      await expect(c.prompts.resolve("p")).resolves.toMatchObject({ prompt: "valid" });
    } finally {
      restore();
    }
  });

  it("does not log arbitrary server error content in diagnostic codes", async () => {
    const warnings: string[] = [];
    const { restore } = recordingFetch(() => Response.json({
      error: { code: "UNAUTHORIZED\nprivate text", message: "private text" },
    }, { status: 401 }));
    try {
      const c = client({ logging: { logger: { ...console, warn: (line: string) => warnings.push(line) } } });
      await expect(c.prompts.resolve("p")).rejects.toMatchObject({ status: 401 });
      expect(warnings).toHaveLength(1);
      expect(warnings.join("")).not.toContain("private text");
    } finally {
      restore();
    }
  });
});

describe("prompt request backoff", () => {
  it.each([
    { status: 429, during: false }, { status: 503, during: false },
    { status: 429, during: true }, { status: 503, during: true },
  ])("respects Retry-After on $status (invalidate during request: $during)", async ({ status, during }) => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    let reads = 0;
    const { requests, restore } = recordingFetch(() => ++reads === 1
      ? Response.json({ error: { code: "UNAVAILABLE" } }, { status, headers: { "Retry-After": "60" } })
      : templateResponse("recovered"));
    try {
      const c = client({ logging: { level: "silent" } });
      const first = c.prompts.resolve("p");
      if (during) c.prompts.invalidate();
      await expect(first).rejects.toMatchObject({ status, code: "UNAVAILABLE", retryAt: 160_000 });
      if (!during) c.prompts.invalidate();
      clock.mockReturnValue(159_999);
      await expect(c.prompts.resolve("p")).rejects.toMatchObject({ status });
      expect(requests).toHaveLength(1);
      clock.mockReturnValue(160_000);
      await expect(c.prompts.resolve("p")).resolves.toMatchObject({ prompt: "recovered" });
      expect(requests).toHaveLength(2);
    } finally {
      clock.mockRestore();
      restore();
    }
  });

  it("retains cached prompts while a server delay outlasts the TTL", async () => {
    const clock = vi.spyOn(Date, "now").mockReturnValue(100_000);
    let reads = 0;
    const { requests, restore } = recordingFetch(() => {
      if (++reads === 1) return templateResponse("old");
      if (reads === 2) return new Response(null, { status: 429, headers: { "Retry-After": new Date(200_000).toUTCString() } });
      return templateResponse("new", "v2", "new");
    });
    try {
      const c = client({ logging: { level: "silent" } });
      await c.prompts.resolve("p");
      clock.mockReturnValue(102_000);
      await expect(c.prompts.resolve("new")).rejects.toMatchObject({ status: 429 });
      clock.mockReturnValue(199_999);
      await expect(c.prompts.resolve("new")).rejects.toMatchObject({ status: 429 });
      await expect(c.prompts.resolve("p")).resolves.toMatchObject({ prompt: "old" });
      expect(requests).toHaveLength(2);
      clock.mockReturnValue(200_000);
      await expect(c.prompts.resolve("new")).resolves.toMatchObject({ prompt: "new" });
    } finally {
      clock.mockRestore();
      restore();
    }
  });
});

describe("server protocol errors", () => {
  const valid = { promptId: "p", template: ["hello"], version: "v1", promptVersionId: "1" };
  it.each([
    { reason: "unprepared template", prompts: [{ ...valid, template: "Hi {{name}}" }] },
    { reason: "invalid slot", prompts: [{ ...valid, template: [{ name: 123 }] }] },
    { reason: "unknown escaping", prompts: [{ ...valid, template: [{ name: "x", escape: "bad" }] }] },
    { reason: "conflicting IDs", prompts: [valid, { ...valid, version: "v2" }] },
    { reason: "empty prompt ID", prompts: [{ ...valid, promptId: "" }] },
    { reason: "empty version", prompts: [{ ...valid, version: "  " }] },
    { reason: "empty version ID", prompts: [{ ...valid, promptVersionId: "" }] },
    { reason: "partial snapshot", prompts: [valid], status: 206 },
  ])("discards a response with $reason and permits a new request", async ({ prompts, status = 200 }) => {
    let reads = 0;
    const { restore } = recordingFetch(() => ++reads === 1
      ? Response.json({ prompts }, { status }) : templateResponse("recovered"));
    try {
      const c = client({ logging: { level: "silent" } });
      await expect(c.prompts.resolve("p")).rejects.toMatchObject({ status, code: "INVALID_RESPONSE" });
      await expect(c.prompts.resolve("p")).resolves.toMatchObject({ prompt: "recovered" });
    } finally {
      restore();
    }
  });

  it.each([
    { etag: null, code: "INVALID_RESPONSE" },
    { etag: '"other"', code: "INVALID_RESPONSE" },
    { etag: '"etag-1"', code: "NOT_FOUND" },
    { etag: 'W/"etag-1"', code: "NOT_FOUND" },
  ])("validates a 304 response ETag of $etag against the request", async ({ etag, code }) => {
    let reads = 0;
    const { restore } = recordingFetch(() => ++reads === 1
      ? templateResponse("cached")
      : new Response(null, { status: 304, headers: etag ? { ETag: etag } : {} }));
    try {
      const c = client({ cache: { ttlMs: 0 }, logging: { level: "silent" } });
      await c.prompts.resolve("p");
      await expect(c.prompts.resolve("missing")).rejects.toMatchObject({ code });
    } finally {
      restore();
    }
  });

  it("does not send a wildcard as a validator for a specific snapshot", async () => {
    const { requests, restore } = recordingFetch(() => environmentResponse([valid], "*"));
    try {
      const c = client({ cache: { ttlMs: 0 } });
      await c.prompts.resolve("p");
      await expect(c.prompts.resolve("missing")).rejects.toMatchObject({ code: "NOT_FOUND" });
      expect(requests[1]!.headers.has("if-none-match")).toBe(false);
    } finally {
      restore();
    }
  });

  it("reports a 304 to a request without an ETag as an invalid response", async () => {
    const { restore } = recordingFetch(() => new Response(null, { status: 304 }));
    try {
      await expect(client({ logging: { level: "silent" } }).prompts.resolve("p")).rejects.toSatisfy(
        (err: unknown) => err instanceof EvalwrightApiError && err.code === "INVALID_RESPONSE",
      );
    } finally {
      restore();
    }
  });

  it.each([undefined, "", "   "])("rejects a realtime grant with token %j", async idToken => {
    const restore = installFetch(async () => Response.json({ streamUrl: "https://db.firebaseio.com/x.json", idToken }));
    try {
      const transport = new PromptTransport("evw_secret", "https://api.example.com", 1_000);
      await expect(transport.requestRealtimeGrant(new AbortController().signal)).rejects.toBeInstanceOf(RealtimeSetupError);
    } finally {
      restore();
    }
  });
});

describe("non-JSON answers", () => {
  it("reports a successful answer that is not JSON as an invalid response", async () => {
    const { restore } = recordingFetch(() => new Response("<html>proxy</html>", { status: 200 }));
    try {
      await expect(client({ logging: { level: "silent" } }).prompts.resolve("p")).rejects.toSatisfy(
        (err: unknown) => err instanceof EvalwrightApiError && err.code === "INVALID_RESPONSE",
      );
    } finally {
      restore();
    }
  });

  it("treats a realtime grant that is not JSON as a setup error", async () => {
    const restore = installFetch(async () => new Response("<html>proxy</html>", { status: 200 }));
    try {
      const transport = new PromptTransport("evw_secret", "https://api.example.com", 1_000);
      await expect(transport.requestRealtimeGrant(new AbortController().signal)).rejects.toBeInstanceOf(RealtimeSetupError);
    } finally {
      restore();
    }
  });
});

describe("public surface", () => {
  it("does not export the internal logger factory", () => {
    expect(sdk).not.toHaveProperty("createLogger");
  });
});
