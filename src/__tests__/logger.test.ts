import { describe, expect, it, vi } from "vitest";
import { createLogger, type LogLevel, type Logger } from "../logger.js";

const spyLogger = () => {
  const calls: Array<[LogLevel, string]> = [];
  const record =
    (level: LogLevel) =>
    (message: string): void => {
      calls.push([level, message]);
    };
  const logger: Logger = {
    debug: record("debug"),
    warn: record("warn"),
  };
  return { logger, calls };
};

describe("createLogger — level threshold", () => {
  it.each([
    ["debug", ["debug", "warn"]],
    ["info", ["warn"]],
    ["warn", ["warn"]],
    ["error", []],
    ["silent", []],
  ] as const)("filters SDK events at level %s", (level, expected) => {
    const { logger, calls } = spyLogger();
    const log = createLogger({ level, logger });

    log.debug("d");
    log.warn("w");

    expect(calls.map(([severity]) => severity)).toEqual(expected);
  });

  it("defaults to warn, so routine calls print nothing", () => {
    const { logger, calls } = spyLogger();
    const log = createLogger({ logger });

    log.debug("d");
    log.warn("w");

    expect(calls).toEqual([["warn", "[Evalwright] w"]]);
  });
});

describe("createLogger — sink", () => {
  it("forwards extra arguments to the sink untouched", () => {
    const sink = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };
    const log = createLogger({ level: "debug", logger: sink });
    const detail = { status: 429 };

    log.warn("rate limited", detail, 3);

    expect(sink.warn).toHaveBeenCalledWith("[Evalwright] rate limited", detail, 3);
  });

  it("prefixes messages so a shared log says where the line came from", () => {
    const { logger, calls } = spyLogger();
    createLogger({ logger }).warn("boom");

    expect(calls[0]?.[1]).toBe("[Evalwright] boom");
  });

  it("honours a caller-supplied prefix", () => {
    const { logger, calls } = spyLogger();
    createLogger({ prefix: "[svc]", logger }).warn("boom");

    expect(calls[0]?.[1]).toBe("[svc] boom");
  });

  it("falls back to the console when no sink is given", () => {
    const spy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
    createLogger().warn("boom");

    expect(spy).toHaveBeenCalledWith("[Evalwright] boom");
    spy.mockRestore();
  });

  it("survives a sink that throws", () => {
    const log = createLogger({
      logger: {
        debug: () => undefined,
        warn: () => {
          throw new Error("transport down");
        },
      },
    });

    expect(() => {
      log.warn("boom");
    }).not.toThrow();
  });
});
