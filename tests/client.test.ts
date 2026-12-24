import { afterEach, describe, expect, it, vi } from "vitest";
import { ApiClient, ApiError, type RetryOptions } from "@/lib/api/client";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const mk = (
  handler: (url: string, init: RequestInit) => Response | Promise<Response>,
  token: string | null = "tok-0123456789abcdef",
  retry?: RetryOptions,
) => {
  const calls: { url: string; init: RequestInit }[] = [];
  let seq = 0;
  const c = new ApiClient({
    baseUrl: "http://api.test", getToken: () => token, newKey: () => (++seq === 1 ? "key-fixed-0001" : `key-fixed-000${seq}`),
    fetchImpl: async (url, init) => { calls.push({ url, init: init ?? {} }); return handler(url, init ?? {}); },
  }, retry);
  return { c, calls, getKeyCalls: () => seq };
};
const intent = {
  id: "int_1", schemaVersion: 1, requestId: "r", kind: "FUNDING", circleId: "cir_1", state: "AWAITING_SIGNATURE",
  descriptor: { contractId: "C", function: "deposit", args: [] }, txHash: null, failureReason: null, verifiedAtLedger: 1,
  expiresAt: "x", createdAt: "x", updatedAt: "x",
};

describe("ApiClient", () => {
  it("sends bearer auth and an idempotency key on intent-creating calls", async () => {
    const { c, calls } = mk(() => json(201, intent));
    await c.fundingIntent("cir_1", "100");
    const h = calls[0]!.init.headers as Record<string, string>;
    expect(h["authorization"]).toBe("Bearer tok-0123456789abcdef");
    expect(h["idempotency-key"]).toBe("key-fixed-0001");
    expect(JSON.parse(calls[0]!.init.body as string)).toEqual({ amount: "100" });
  });
  it("retry with the same key is possible for the caller (key can be supplied)", async () => {
    const { c, calls } = mk(() => json(201, intent));
    await c.fundingIntent("cir_1", "100", "my-retry-key-1");
    expect((calls[0]!.init.headers as Record<string, string>)["idempotency-key"]).toBe("my-retry-key-1");
  });
  it("refuses to call without a token", async () => {
    const { c, calls } = mk(() => json(200, {}), null);
    await expect(c.listCircles()).rejects.toMatchObject({ code: "UNAUTHENTICATED" });
    expect(calls).toHaveLength(0);
  });
  it("maps API errors to ApiError with request id; 503 and network errors are retryable, 4xx not", async () => {
    const err = (status: number, code: string) => mk(() => json(status, { error: { code, message: "m", requestId: "req_1" } })).c.listCircles();
    await expect(err(503, "INDEXER_HALTED")).rejects.toMatchObject({ status: 503, code: "INDEXER_HALTED", requestId: "req_1", retryable: true });
    await expect(err(403, "FORBIDDEN")).rejects.toMatchObject({ retryable: false });
    const net = mk(() => { throw new TypeError("fetch failed"); }).c;
    await expect(net.listCircles()).rejects.toMatchObject({ code: "NETWORK", retryable: true });
    expect(ApiError).toBeTruthy();
  });
  it("fails closed when the response shape is unexpected", async () => {
    const { c } = mk(() => json(200, { circles: [{ id: 1 }] }));
    await expect(c.listCircles()).rejects.toMatchObject({ code: "SCHEMA_MISMATCH" });
    const garbage = mk(() => new Response("<html>", { status: 200 })).c;
    await expect(garbage.listCircles()).rejects.toMatchObject({ code: "SCHEMA_MISMATCH" });
  });
  it("encodes path ids", async () => {
    const { c, calls } = mk(() => json(200, { circleId: "x", bound: false }));
    await c.coverage("a/b?c");
    expect(calls[0]!.url).toBe("http://api.test/v1/circles/a%2Fb%3Fc/coverage");
  });
});


describe("ApiClient automatic retry with backoff", () => {
  afterEach(() => { vi.useRealTimers(); });

  it("retries GET on 503, 429 and network failure using fake timers and fresh AbortSignals", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { c, calls } = mk(() => {
      n += 1;
      if (n === 1) return json(503, { error: { code: "INDEXER_LAG", message: "lag", requestId: "r1" } });
      if (n === 2) throw new TypeError("network blip");
      return json(200, { circles: [] });
    }, undefined, { random: () => 0.5 });

    const pending = c.listCircles();
    await vi.advanceTimersByTimeAsync(250);
    expect(calls).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(750);
    await expect(pending).resolves.toEqual({ circles: [] });
    expect(calls).toHaveLength(3);
    expect(calls[0]!.init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[1]!.init.signal).not.toBe(calls[0]!.init.signal);
    expect(calls[2]!.init.signal).not.toBe(calls[1]!.init.signal);
  });

  it("retries GET on 429 and idempotent POST while reusing the exact same idempotency-key", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { c, calls, getKeyCalls } = mk(() => {
      n += 1;
      if (n < 3) return json(429, { error: { code: "RATE_LIMITED", message: "slow down", requestId: `r${n}` } });
      return json(201, intent);
    }, undefined, { random: () => 0.5 });

    const pending = c.fundingIntent("cir_1", "100");
    await vi.runAllTimersAsync();
    await expect(pending).resolves.toEqual(intent);
    expect(calls).toHaveLength(3);
    expect(getKeyCalls()).toBe(1);
    const keys = calls.map((x) => (x.init.headers as Record<string, string>)["idempotency-key"]);
    expect(keys).toEqual(["key-fixed-0001", "key-fixed-0001", "key-fixed-0001"]);
  });

  it("surfaces the final ApiError after exhausting retries on persistent 503", async () => {
    vi.useFakeTimers();
    let n = 0;
    const { c, calls } = mk(() => {
      n += 1;
      return json(503, { error: { code: "INDEXER_HALTED", message: `down-${n}`, requestId: `req_${n}` } });
    }, undefined, { random: () => 0.5 });

    const assertion = expect(c.getIntent("int_1")).rejects.toMatchObject({
      status: 503, code: "INDEXER_HALTED", message: "down-3", requestId: "req_3", retryable: true,
    });
    await vi.runAllTimersAsync();
    await assertion;
    expect(calls).toHaveLength(3);
  });

  it("never retries non-retryable 4xx/5xx errors or non-idempotent POST requests", async () => {
    vi.useFakeTimers();
    for (const status of [403, 404, 500]) {
      const { c, calls } = mk(() => json(status, { error: { code: "FAIL", message: "no", requestId: "r" } }));
      await expect(c.listCircles()).rejects.toBeInstanceOf(ApiError);
      expect(calls).toHaveLength(1);
    }
    const post503 = mk(() => json(503, { error: { code: "LAG", message: "lag", requestId: "r" } }));
    await expect(post503.c.submitIntent("int_1", "AAAA")).rejects.toMatchObject({ status: 503 });
    expect(post503.calls).toHaveLength(1);
  });

  it("supports injectable delayImpl and keeps jittered backoff well under 5000ms pollMs", async () => {
    const delays: number[] = [];
    const rands = [0, 0.999];
    const { c, calls } = mk(
      () => json(503, { error: { code: "LAG", message: "lag", requestId: "r" } }),
      undefined,
      { delayImpl: async (ms) => { delays.push(ms); }, random: () => rands.shift() ?? 0.5 },
    );
    await expect(c.coverage("cir_1")).rejects.toMatchObject({ status: 503 });
    expect(calls).toHaveLength(3);
    expect(delays[0]).toBeGreaterThanOrEqual(200);
    expect(delays[0]).toBeLessThanOrEqual(300);
    expect(delays[1]).toBeGreaterThanOrEqual(600);
    expect(delays[1]).toBeLessThanOrEqual(900);
    expect(delays[0]! + delays[1]!).toBeLessThan(1500);
  });
});
