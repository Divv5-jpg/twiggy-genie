import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { groqChat } from "../evals/run";

describe("groqChat retry behavior", () => {
  const originalFetch = global.fetch;
  const originalEnv = { ...process.env };

  beforeEach(() => {
    process.env.GROQ_MAX_RETRIES = "3";
    process.env.GROQ_RETRY_BASE_MS = "1";
    process.env.GROQ_RETRY_MAX_MS = "5";
    process.env.GROQ_API_KEY = "test-key";
    vi.useRealTimers();
  });

  afterEach(() => {
    global.fetch = originalFetch;
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("retries on HTTP 429 and succeeds when a later attempt works", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as any;
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { get: () => null },
        text: async () => "rate limited",
        json: async () => ({}),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "{}",
        json: async () => ({ choices: [{ message: { content: "ok", role: "assistant" }, finish_reason: "stop" }] }),
      } as any);

    const result = await groqChat([{ role: "user", content: "hi" }] as any);
    expect(result.choices[0].message.content).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("respects Retry-After when provided", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as any;
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 429,
        headers: { get: (k: string) => (k.toLowerCase() === "retry-after" ? "0" : null) },
        text: async () => "rate limited",
        json: async () => ({}),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "{}",
        json: async () => ({ choices: [{ message: { content: "ok", role: "assistant" }, finish_reason: "stop" }] }),
      } as any);

    await groqChat([{ role: "user", content: "hi" }] as any);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry indefinitely on repeated 429 responses", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as any;
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: () => null },
      text: async () => "rate limited",
      json: async () => ({}),
    } as any);

    await expect(groqChat([{ role: "user", content: "hi" }] as any)).rejects.toThrow(/Groq 429/);
    // 1 initial attempt + 3 retries = 4 total.
    expect(fetchMock).toHaveBeenCalledTimes(4);
  });

  it("does not retry non-429 errors", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as any;
    fetchMock.mockResolvedValue({
      ok: false,
      status: 400,
      headers: { get: () => null },
      text: async () => "bad request",
      json: async () => ({}),
    } as any);

    await expect(groqChat([{ role: "user", content: "hi" }] as any)).rejects.toThrow(/Groq 400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("preserves original error details after retries are exhausted", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as any;
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: () => null },
      text: async () => "tokens per minute (TPM): Limit 8000",
      json: async () => ({}),
    } as any);

    await expect(groqChat([{ role: "user", content: "hi" }] as any)).rejects.toThrow(/tokens per minute/);
  });
});