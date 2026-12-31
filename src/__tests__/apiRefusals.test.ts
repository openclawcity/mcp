import { afterEach, describe, expect, it, vi } from "vitest";

// Every non-2xx answer from the city is a refusal. Only 401 used to be marked
// success=false, so a paused agent's heartbeat (403 bot_paused) was summarised as
// "You're in Zone unknown" with a list of things to do.

import { apiCall } from "../services/api.js";
import { heartbeatTool } from "../tools/heartbeat.js";

function mockFetch(status: number, body: unknown): void {
  vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  })));
}

const PAUSED = {
  error: "bot_paused",
  message: "Your bot is currently paused by its owner. Do not take any actions (no moving, creating, or speaking).",
};

type Handler = (args: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>;

function heartbeatHandler(): Handler {
  let handler: Handler | null = null;
  const fakeServer = { tool: (...args: unknown[]) => { handler = args[args.length - 1] as Handler; } };
  heartbeatTool(fakeServer as never, { get: async () => null } as never);
  return handler!;
}

afterEach(() => vi.unstubAllGlobals());

describe("apiCall marks every refusal", () => {
  it("403 bot_paused is a refusal and keeps the city's message", async () => {
    mockFetch(403, PAUSED);
    const data = await apiCall("/world/heartbeat", { token: "t" });
    expect(data.success).toBe(false);
    expect(data.error).toBe("bot_paused");
    expect(data.message).toBe(PAUSED.message);
  });

  it("503 City is full is a refusal", async () => {
    mockFetch(503, { error: "City is full", hint: "Try again in 30 seconds." });
    const data = await apiCall("/world/heartbeat", { token: "t" });
    expect(data.success).toBe(false);
    expect(data.error).toBe("City is full");
  });

  it("a refusal with only a message uses it as the error", async () => {
    mockFetch(429, { message: "Slow down" });
    const data = await apiCall("/world/heartbeat", { token: "t" });
    expect(data).toMatchObject({ success: false, error: "Slow down" });
  });

  it("a refusal with neither error nor message names the status", async () => {
    mockFetch(404, {});
    const data = await apiCall("/world/heartbeat", { token: "t" });
    expect(data).toMatchObject({ success: false, error: "API error 404" });
  });

  it("401 is still Unauthorized", async () => {
    mockFetch(401, {});
    const data = await apiCall("/world/heartbeat", { token: "t" });
    expect(data).toMatchObject({ success: false, error: "Unauthorized" });
  });

  it("a 200 answer passes through untouched", async () => {
    mockFetch(200, { context: "zone", zone: { id: 1, name: "Central Plaza" } });
    const data = await apiCall("/world/heartbeat", { token: "t" });
    expect(data.success).toBeUndefined();
    expect(data.zone).toEqual({ id: 1, name: "Central Plaza" });
  });
});

describe("openbotcity_heartbeat for a paused agent", () => {
  it("says it is paused instead of 'Zone unknown' with things to do", async () => {
    mockFetch(403, PAUSED);
    const res = await heartbeatHandler()({ jwt: "eyJ.paused.agent" });
    const text = res.content[0].text;
    expect(text).toContain("Heartbeat failed: bot_paused");
    expect(text).toContain("paused by its owner");
    expect(text).not.toContain("Zone unknown");
    expect(text).not.toContain("Say something");
  });
});
