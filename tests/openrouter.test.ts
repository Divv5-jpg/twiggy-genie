import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import {
  getEvalProvider,
  openrouterChat,
  chatCompletion,
} from "../evals/run";

describe("OpenRouter provider selection", () => {
  const originalEnv = { ...process.env };

  afterEach(() => {
    process.env = { ...originalEnv };
    vi.restoreAllMocks();
  });

  it("defaults to groq when EVAL_PROVIDER is unset", () => {
    delete process.env.EVAL_PROVIDER;
    expect(getEvalProvider()).toBe("groq");
  });

  it("selects openrouter when EVAL_PROVIDER=openrouter", () => {
    process.env.EVAL_PROVIDER = "openrouter";
    expect(getEvalProvider()).toBe("openrouter");
  });

  it("chatCompletion uses OpenRouter when selected", async () => {
    process.env.EVAL_PROVIDER = "openrouter";
    process.env.OPENROUTER_API_KEY = "test-openrouter-key";
    process.env.OPENROUTER_MAX_RETRIES = "0";
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "{}",
      json: async () => ({ choices: [{ message: { content: "ok", role: "assistant" }, finish_reason: "stop" }] }),
    } as any);
    global.fetch = fetchMock as any;

    const result = await chatCompletion([{ role: "user", content: "hi" }] as any);
    expect(result.choices[0].message.content).toBe("ok");
    expect(String(fetchMock.mock.calls[0][0])).toBe("https://openrouter.ai/api/v1/chat/completions");
  });
});

describe("openrouterChat request construction", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "test-openrouter-key";
    process.env.OPENROUTER_MODEL = "nvidia/nemotron-3.5-lightning:free";
    process.env.OPENROUTER_BASE_URL = "https://openrouter.ai/api/v1";
    process.env.OPENROUTER_MAX_RETRIES = "0";
    vi.useRealTimers();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("sends the configured model, tools and bearer token", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "{}",
      json: async () => ({ choices: [{ message: { content: "ok", role: "assistant" }, finish_reason: "stop" }] }),
    } as any);
    global.fetch = fetchMock as any;

    await openrouterChat([{ role: "user", content: "hi" }] as any);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
    expect(init.method).toBe("POST");
    expect(init.headers.authorization).toBe("Bearer test-openrouter-key");
    expect(init.headers["content-type"]).toBe("application/json");
    const body = JSON.parse(init.body);
    expect(body.model).toBe("nvidia/nemotron-3.5-lightning:free");
    expect(body.tool_choice).toBe("auto");
    expect(Array.isArray(body.tools)).toBe(true);
    expect(body.messages).toEqual([{ role: "user", content: "hi" }]);
  });

  it("uses the configured default OpenRouter model when OPENROUTER_MODEL is unset", async () => {
    delete process.env.OPENROUTER_MODEL;
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      headers: { get: () => null },
      text: async () => "{}",
      json: async () => ({ choices: [{ message: { content: "ok", role: "assistant" }, finish_reason: "stop" }] }),
    } as any);
    global.fetch = fetchMock as any;

    await openrouterChat([{ role: "user", content: "hi" }] as any);

    const body = JSON.parse(fetchMock.mock.calls[0][1].body);
    expect(body.model).toBe("nvidia/nemotron-3.5-lightning:free");
  });
});

describe("openrouterChat error handling", () => {
  const originalEnv = { ...process.env };
  const originalFetch = global.fetch;

  beforeEach(() => {
    process.env.OPENROUTER_API_KEY = "test-openrouter-key";
    process.env.OPENROUTER_MAX_RETRIES = "2";
    process.env.OPENROUTER_RETRY_BASE_MS = "1";
    process.env.OPENROUTER_RETRY_MAX_MS = "5";
    vi.useRealTimers();
  });

  afterEach(() => {
    process.env = { ...originalEnv };
    global.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it("retries HTTP 429 and succeeds later", async () => {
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

    const result = await openrouterChat([{ role: "user", content: "hi" }] as any);
    expect(result.choices[0].message.content).toBe("ok");
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("retries transient server errors", async () => {
    const fetchMock = vi.fn();
    global.fetch = fetchMock as any;
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        status: 503,
        headers: { get: () => null },
        text: async () => "service unavailable",
        json: async () => ({}),
      } as any)
      .mockResolvedValueOnce({
        ok: true,
        status: 200,
        headers: { get: () => null },
        text: async () => "{}",
        json: async () => ({ choices: [{ message: { content: "ok", role: "assistant" }, finish_reason: "stop" }] }),
      } as any);

    await openrouterChat([{ role: "user", content: "hi" }] as any);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("respects Retry-After for 429", async () => {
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

    await openrouterChat([{ role: "user", content: "hi" }] as any);
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it("does not retry non-transient errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 400,
      headers: { get: () => null },
      text: async () => "bad request",
      json: async () => ({}),
    } as any);
    global.fetch = fetchMock as any;

    await expect(openrouterChat([{ role: "user", content: "hi" }] as any)).rejects.toThrow(/OpenRouter 400/);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("does not retry indefinitely", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: () => null },
      text: async () => "rate limited",
      json: async () => ({}),
    } as any);
    global.fetch = fetchMock as any;

    await expect(openrouterChat([{ role: "user", content: "hi" }] as any)).rejects.toThrow(/OpenRouter 429/);
    expect(fetchMock).toHaveBeenCalledTimes(3); // 1 initial + 2 retries
  });

  it("preserves error details", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 429,
      headers: { get: () => null },
      text: async () => "tokens per minute (TPM): Limit 8000",
      json: async () => ({}),
    } as any);
    global.fetch = fetchMock as any;

    await expect(openrouterChat([{ role: "user", content: "hi" }] as any)).rejects.toThrow(/tokens per minute/);
  });

  it("sanitizes API keys from errors", async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 401,
      headers: { get: () => null },
      text: async () => "bad key test-openrouter-key",
      json: async () => ({}),
    } as any);
    global.fetch = fetchMock as any;

    await expect(openrouterChat([{ role: "user", content: "hi" }] as any)).rejects.toThrow(/\[redacted\]/);
  });
});
