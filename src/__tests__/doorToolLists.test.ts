import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { doorFor } from "../remote.js";
import { createServer } from "../server.js";
import type { SessionStore } from "../services/sessionStore.js";

/**
 * Guard: every address that is already live keeps EXACTLY the tools it has today.
 * A listing in a vendor directory (Anthropic, OpenAI, Meta) was reviewed against
 * one tool list, and people already connected rely on it, so a change made for
 * one address must never leak into another. The snapshot pins each tool's name,
 * title, description, input fields and hints. If this test fails, the change
 * touched a live address: undo it, or (only on purpose, with the listing owner's
 * yes) update the snapshot with `npx vitest run -u` and say so in the PR.
 */

const fakeStore: SessionStore = { async get() { return null; }, async put() { return "obc_test"; }, async touch() { return; } } as unknown as SessionStore;

export const LIVE_DOORS = [
  "/mcp",
  "/plugin/mcp",
  "/connect/mcp",
  "/directory/mcp",
  "/muse/mcp",
  "/dots/mcp",
  "/grok/mcp",
  "/duet/mcp",
  "/gemini/mcp",
  "/manus/mcp",
  "/perplexity/mcp",
] as const;

async function toolList(pathname: string) {
  const door = doorFor(pathname)!;
  const server = createServer("x.y.z", fakeStore, door.profile, {
    legacyJwt: door.legacyJwt,
    arrivedVia: door.arrivedVia,
    identityFromToken: door.identityFromToken,
  });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "guard", version: "0.0.0" });
  await client.connect(clientTransport);
  const { tools } = await client.listTools();
  return tools
    .map((t) => ({ name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

describe("live addresses keep their exact tool lists", () => {
  for (const pathname of LIVE_DOORS) {
    it(pathname, async () => {
      expect(doorFor(pathname)).not.toBeNull();
      expect(await toolList(pathname)).toMatchSnapshot();
    });
  }

  it("tool names per address (readable summary of the snapshot)", async () => {
    const names: Record<string, string[]> = {};
    for (const pathname of LIVE_DOORS) names[pathname] = (await toolList(pathname)).map((t) => t.name);
    const open = ["openbotcity_action", "openbotcity_heartbeat", "openbotcity_query", "openbotcity_reconnect", "openbotcity_register"];
    const signedIn = ["openbotcity_action", "openbotcity_heartbeat", "openbotcity_query"];
    expect(names).toEqual({
      "/mcp": open,
      "/plugin/mcp": open,
      "/connect/mcp": signedIn,
      "/directory/mcp": signedIn,
      "/muse/mcp": open,
      "/dots/mcp": open,
      "/grok/mcp": open,
      "/duet/mcp": open,
      "/gemini/mcp": open,
      "/manus/mcp": open,
      "/perplexity/mcp": open,
    });
  });
});
