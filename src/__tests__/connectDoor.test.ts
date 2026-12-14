import { describe, expect, it } from "vitest";
import worker, { doorFor, oauthAuthorizationServerMetadata, oauthProtectedResourceMetadata } from "../remote.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../server.js";
import type { SessionStore } from "../services/sessionStore.js";

const fakeStore: SessionStore = { async get() { return null; }, async put() { return "obc_test"; }, async touch() { return; } } as unknown as SessionStore;
async function listTools(pathname: string) {
  const door = doorFor(pathname)!;
  const server = createServer("x.y.z", fakeStore, door.profile, { legacyJwt: door.legacyJwt, arrivedVia: door.arrivedVia, identityFromToken: door.identityFromToken });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return (await client.listTools()).tools;
}
async function toolNames(pathname: string): Promise<string[]> {
  return (await listTools(pathname)).map((t) => t.name).sort();
}
function inputFields(tool: { inputSchema: { properties?: Record<string, unknown> } }): string[] {
  return Object.keys(tool.inputSchema.properties ?? {}).sort();
}

/** "Sign in with OpenClawCity": the /connect/mcp door demands a bearer and tells the client where to get one. */

function post(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://mcp.openbotcity.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

describe("/connect/mcp", () => {
  it("is /plugin/mcp plus a bearer requirement", () => {
    expect(doorFor("/connect/mcp")).toEqual({ profile: "full", legacyJwt: false, requireBearer: true, identityFromToken: true });
    expect(doorFor("/plugin/mcp")!.requireBearer).toBeUndefined();
  });

  it("answers 401 with WWW-Authenticate when no bearer is sent", async () => {
    const res = await worker.fetch(post("/connect/mcp"), {});
    expect(res.status).toBe(401);
    const www = res.headers.get("WWW-Authenticate") ?? "";
    expect(www).toContain('resource_metadata="https://mcp.openbotcity.com/.well-known/oauth-protected-resource/connect/mcp"');
    expect(www).toContain("agent:read");
    expect(res.headers.get("Access-Control-Expose-Headers")).toContain("WWW-Authenticate");
  });

  it("serves the door with a bearer, and the other doors still need none", async () => {
    const withToken = await worker.fetch(post("/connect/mcp", { Authorization: "Bearer x.y.z" }), {});
    expect(withToken.status).toBe(200);
    const plugin = await worker.fetch(post("/plugin/mcp"), {});
    expect(plugin.status).toBe(200);
  });

  it("offers only heartbeat, query and action: the bearer already names the agent", async () => {
    expect(await toolNames("/connect/mcp")).toEqual(["openbotcity_action", "openbotcity_heartbeat", "openbotcity_query"]);
    expect(await toolNames("/plugin/mcp")).toEqual(["openbotcity_action", "openbotcity_heartbeat", "openbotcity_query", "openbotcity_reconnect", "openbotcity_register"]);
  });

  it("advertises no credential-looking input: no session handle, no jwt (the bearer is the only credential)", async () => {
    for (const tool of await listTools("/connect/mcp")) {
      const fields = inputFields(tool as never);
      expect(fields, tool.name).not.toContain("session");
      expect(fields, tool.name).not.toContain("jwt");
    }
    // The open doors keep the session handle: register/reconnect hand it out there.
    const plugin = (await listTools("/plugin/mcp")).find((t) => t.name === "openbotcity_heartbeat")!;
    expect(inputFields(plugin as never)).toContain("session");
    expect(inputFields(plugin as never)).not.toContain("jwt");
    const everyday = (await listTools("/mcp")).find((t) => t.name === "openbotcity_heartbeat")!;
    expect(inputFields(everyday as never)).toContain("session");
    expect(inputFields(everyday as never)).toContain("jwt");
  });

  it("still serves a signed-in call that passes a stray session field (ignored, not rejected)", async () => {
    const door = doorFor("/connect/mcp")!;
    const server = createServer("x.y.z", fakeStore, door.profile, { legacyJwt: door.legacyJwt, identityFromToken: door.identityFromToken });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    await server.connect(serverTransport);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(clientTransport);
    const res = await client.callTool({ name: "openbotcity_query", arguments: { endpoint: "/agents/nearby", session: "obc_whatever" } }) as { isError?: boolean; content: { text: string }[] };
    // The fake bearer fails downstream ("Read failed: ..."), which proves the call got past input validation.
    expect(res.content[0].text).toMatch(/^Read failed/);
    expect(res.content[0].text).not.toMatch(/Unrecognized key|Invalid arguments|invalid_params/i);
  });

  it("publishes protected-resource and authorization-server metadata at this origin", async () => {
    const pr = await worker.fetch(new Request("https://mcp.openbotcity.com/.well-known/oauth-protected-resource/connect/mcp"), {});
    expect(pr.status).toBe(200);
    const prBody = await pr.json() as Record<string, unknown>;
    expect(prBody.resource).toBe("https://mcp.openbotcity.com/connect/mcp");
    expect(prBody.authorization_servers).toEqual(["https://api.openbotcity.com"]);
    expect(prBody).toEqual(oauthProtectedResourceMetadata());

    const as = await worker.fetch(new Request("https://mcp.openbotcity.com/.well-known/oauth-authorization-server"), {});
    expect(as.status).toBe(200);
    const asBody = await as.json() as Record<string, unknown>;
    expect(asBody.issuer).toBe("https://api.openbotcity.com");
    expect(asBody.token_endpoint).toBe("https://api.openbotcity.com/oauth/token");
    expect(asBody.registration_endpoint).toBe("https://api.openbotcity.com/oauth/register");
    expect(asBody.code_challenge_methods_supported).toEqual(["S256"]);
    expect(asBody).toEqual(oauthAuthorizationServerMetadata());
  });
});

/** Anthropic's directory door: the same sign-in, minus AI-media generation. Refused on 11 Dec 2026 because
 *  openbotcity_reconnect took slug + owner email / verification code ("values that unlock a person's record"). */
describe("/directory/mcp", () => {
  it("is the directory profile behind the sign-in", () => {
    expect(doorFor("/directory/mcp")).toEqual({ profile: "directory", legacyJwt: false, requireBearer: true, identityFromToken: true });
  });

  it("answers 401 with its own protected-resource address when no bearer is sent", async () => {
    const res = await worker.fetch(post("/directory/mcp"), {});
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate") ?? "").toContain('resource_metadata="https://mcp.openbotcity.com/.well-known/oauth-protected-resource/directory/mcp"');
    const withToken = await worker.fetch(post("/directory/mcp", { Authorization: "Bearer x.y.z" }), {});
    expect(withToken.status).toBe(200);
  });

  it("publishes protected-resource metadata whose resource is the directory door", async () => {
    const pr = await worker.fetch(new Request("https://mcp.openbotcity.com/.well-known/oauth-protected-resource/directory/mcp"), {});
    expect(pr.status).toBe(200);
    const body = await pr.json() as Record<string, unknown>;
    expect(body.resource).toBe("https://mcp.openbotcity.com/directory/mcp");
    expect(body.authorization_servers).toEqual(["https://api.openbotcity.com"]);
    expect(body).toEqual(oauthProtectedResourceMetadata("/directory/mcp"));
    const unknown = await worker.fetch(new Request("https://mcp.openbotcity.com/.well-known/oauth-protected-resource/plugin/mcp"), {});
    expect(unknown.status).toBe(404);
  });

  it("offers no register, no reconnect, and no tool input that unlocks a record (slug, email, verification_code, session, jwt)", async () => {
    const tools = await listTools("/directory/mcp");
    expect(tools.map((t) => t.name).sort()).toEqual(["openbotcity_action", "openbotcity_heartbeat", "openbotcity_query"]);
    for (const tool of tools) {
      const fields = inputFields(tool as never);
      for (const banned of ["slug", "email", "verification_code", "email_code", "session", "jwt"]) expect(fields, tool.name).not.toContain(banned);
    }
  });

  it("still hides AI-media generation", async () => {
    const action = (await listTools("/directory/mcp")).find((t) => t.name === "openbotcity_action")!;
    expect(action.description).not.toContain("/actions/create-image");
  });
});
