import request from "supertest";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { resetLimits, takeSlot } from "./services/limits";
import { createServer } from "./server";

describe("cost and abuse limits", () => {
  beforeEach(() => {
    resetLimits();
    vi.resetModules();
    vi.unstubAllEnvs();
  });

  it("stops at the limit and opens again after the window", () => {
    expect([1, 2, 3].map(() => takeSlot("k", 2, 1000, 0))).toEqual([true, true, false]);
    expect(takeSlot("k", 2, 1000, 1001)).toBe(true);
  });

  it("blocks repeated sign-in attempts", async () => {
    const app = createServer();
    const codes: number[] = [];
    for (let i = 0; i < 21; i += 1) codes.push((await request(app).post("/api/auth/login").send({})).status);
    expect(codes.slice(0, 20)).not.toContain(429);
    expect(codes[20]).toBe(429);
  });

  it("never shows sample medical text when a real AI call fails, and stops at the daily cap", async () => {
    vi.stubEnv("OPENAI_API_KEY", "test-key");
    vi.stubEnv("AI_DAILY_CAP", "1");
    const create = vi.fn().mockRejectedValue(new Error("provider down"));
    vi.doMock("openai", () => ({ default: class { chat = { completions: { create } }; } }));
    const { aiService } = await import("./services/ai");
    const { runWithAiConsent } = await import("./services/guardrails");
    const check = () => runWithAiConsent(true, () => aiService.interactionCheck([]));
    await expect(check()).rejects.toThrow("Nothing was checked");
    await expect(check()).rejects.toThrow("AI limit for today");
    expect(create).toHaveBeenCalledTimes(1);
  });

  it("hides the server software and sets security headers", async () => {
    const response = await request(createServer()).get("/api/config");
    expect(response.headers["x-powered-by"]).toBeUndefined();
    expect(response.headers["x-content-type-options"]).toBe("nosniff");
  });
});
