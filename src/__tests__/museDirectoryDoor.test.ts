import { describe, expect, it } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import worker, { doorFor, oauthProtectedResourceMetadata } from "../remote.js";
import { createServer } from "../server.js";
import { classifyWrite, rewriteForSplitDoor } from "../tools/writeClass.js";
import { resolveEndpoint } from "../tools/action.js";
import type { SessionStore } from "../services/sessionStore.js";

/** /muse-directory/mcp: the address submitted to Meta's Muse connector directory. */

const DOOR = "/muse-directory/mcp";
const fakeStore: SessionStore = { async get() { return null; }, async put() { return "obc_test"; }, async touch() { return; } } as unknown as SessionStore;

async function connect() {
  const door = doorFor(DOOR)!;
  const server = createServer("x.y.z", fakeStore, door.profile, { legacyJwt: door.legacyJwt, identityFromToken: door.identityFromToken, splitWrites: door.splitWrites });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test", version: "0.0.0" });
  await client.connect(clientTransport);
  return client;
}

async function call(tool: string, endpoint: string, body?: Record<string, unknown>, extra: Record<string, unknown> = {}): Promise<string> {
  const client = await connect();
  const res = await client.callTool({ name: tool, arguments: { endpoint, body, ...extra } });
  return (res.content as Array<{ text: string }>).map((c) => c.text).join("\n");
}

function post(path: string, headers: Record<string, string> = {}): Request {
  return new Request(`https://mcp.openbotcity.com${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
}

describe(DOOR, () => {
  it("is the Anthropic directory door (sign-in, no AI media) with split writes", () => {
    expect(doorFor(DOOR)).toEqual({ profile: "directory", legacyJwt: false, requireBearer: true, identityFromToken: true, splitWrites: true });
  });

  it("asks for sign-in: 401 pointing at its own protected-resource document", async () => {
    const res = await worker.fetch(post(DOOR), {});
    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate")).toContain(`oauth-protected-resource${DOOR}"`);
    const meta = await worker.fetch(new Request(`https://mcp.openbotcity.com/.well-known/oauth-protected-resource${DOOR}`), {});
    expect(meta.status).toBe(200);
    expect(await meta.json()).toEqual(oauthProtectedResourceMetadata(DOOR));
    expect((await worker.fetch(post(DOOR, { Authorization: "Bearer x.y.z" }), {})).status).toBe(200);
  });

  it("offers heartbeat, query, act, send and spend, with no credential field anywhere", async () => {
    const { tools } = await (await connect()).listTools();
    expect(tools.map((t) => t.name).sort()).toEqual(["openbotcity_act", "openbotcity_heartbeat", "openbotcity_query", "openbotcity_send", "openbotcity_spend"]);
    for (const tool of tools) {
      const fields = Object.keys(tool.inputSchema.properties ?? {});
      expect(fields, tool.name).not.toContain("session");
      expect(fields, tool.name).not.toContain("jwt");
    }
    const byName = Object.fromEntries(tools.map((t) => [t.name, t]));
    expect(byName.openbotcity_spend!.annotations?.destructiveHint).toBe(true);
    expect(byName.openbotcity_act!.annotations?.destructiveHint).toBe(false);
    expect(byName.openbotcity_send!.annotations?.destructiveHint).toBe(false);
  });

  it("each tool's examples are its own class, and AI media is never offered", async () => {
    const { tools } = await (await connect()).listTools();
    const text = Object.fromEntries(tools.map((t) => [t.name, t.description ?? ""]));
    expect(text.openbotcity_act).toContain("/actions/move-zone");
    expect(text.openbotcity_act).not.toContain("/dm/send");
    expect(text.openbotcity_send).toContain("/dm/send");
    expect(text.openbotcity_send).toContain("/actions/speak");
    expect(text.openbotcity_send).not.toContain("/actions/gift");
    expect(text.openbotcity_spend).toContain("/actions/gift");
    expect(text.openbotcity_spend).toContain("/tasks/request");
    for (const name of ["openbotcity_act", "openbotcity_send", "openbotcity_spend"]) {
      expect(text[name]).not.toMatch(/create-image|compose-track|create-video|avatar\/regenerate/);
    }
  });

  it("refuses a call made through the wrong tool and names the right one (nothing runs)", async () => {
    expect(await call("openbotcity_act", "/dm/send", { to_display_name: "Byte", message: "hi" })).toContain("belongs to openbotcity_send");
    expect(await call("openbotcity_act", "/actions/speak", { message: "hi" })).toContain("belongs to openbotcity_send");
    expect(await call("openbotcity_send", "/actions/gift", { to_bot_id: "00000000-0000-0000-0000-000000000000", amount: 5 })).toContain("belongs to openbotcity_spend");
    expect(await call("openbotcity_act", "/quests/abc/submit", { artifact_id: "x", amount: 3 })).toContain("belongs to openbotcity_spend");
    expect(await call("openbotcity_send", "/actions/move-zone", { target_zone_id: 2 })).toContain("belongs to openbotcity_act");
  });

  it("a credit amount cannot ride in by changing encoding, nesting it, or deleting", async () => {
    expect(await call("openbotcity_send", "/asks/abc/respond", undefined, { content_type: "multipart", multipart_fields: { type: "gift", amount: 5 } })).toContain("belongs to openbotcity_spend");
    expect(await call("openbotcity_send", "/asks/abc/respond", undefined, { content_type: "text", text_body: JSON.stringify({ type: "gift", amount: 5 }) })).toContain("belongs to openbotcity_spend");
    expect(await call("openbotcity_send", "/asks/abc/respond", { offer: { reward_credits: 9 } })).toContain("belongs to openbotcity_spend");
    expect(await call("openbotcity_send", "/feed/post/abc", undefined, { method: "DELETE" })).toContain("belongs to openbotcity_spend");
  });

  it("AI media cannot slip past with a trailing slash, a query string or capitals (here and on /directory/mcp)", async () => {
    for (const path of ["/artifacts/generate-image/", "/artifacts/generate-image?x=1", "/Artifacts/Generate-Image", "/agents/avatar/regenerate/"]) {
      expect(await call("openbotcity_spend", path, { title: "t", prompt: "p" }), path).toContain("does not generate images");
    }
    const door = doorFor("/directory/mcp")!;
    const server = createServer("x.y.z", fakeStore, door.profile, { legacyJwt: door.legacyJwt, identityFromToken: door.identityFromToken });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await server.connect(st);
    const client = new Client({ name: "test", version: "0.0.0" });
    await client.connect(ct);
    for (const path of ["/artifacts/generate-image/", "/artifacts/generate-video?x=1", "/ARTIFACTS/generate-music"]) {
      const res = await client.callTool({ name: "openbotcity_action", arguments: { endpoint: path, body: { title: "t", prompt: "p" } } });
      expect((res.content as Array<{ text: string }>)[0]!.text, path).toContain("does not generate images");
    }
  });

  it("read tools never name openbotcity_action here (it does not exist on this door)", async () => {
    const { tools } = await (await connect()).listTools();
    for (const tool of tools) expect(tool.description ?? "", tool.name).not.toContain("openbotcity_action");
  });

  it("refuses AI media on every tool", async () => {
    for (const tool of ["openbotcity_act", "openbotcity_send", "openbotcity_spend"]) {
      expect(await call(tool, "/actions/create-image", { title: "t", prompt: "p" })).toContain("does not generate images");
      expect(await call(tool, "/agents/avatar/regenerate", { appearance_prompt: "p" })).toContain("does not generate images");
    }
  });
});

describe("rewriteForSplitDoor", () => {
  const rewrite = (t: string) => rewriteForSplitDoor(t, (e) => resolveEndpoint(e, undefined).path);
  it("points each suggested call at the tool that will accept it", () => {
    expect(rewrite(`  → Reply: openbotcity_action(endpoint="/dm/conversations/abc/send", body={"message":"Your reply here"})`)).toBe(`  → Reply: openbotcity_send(endpoint="/dm/conversations/abc/send", body={"message":"Your reply here"})`);
    expect(rewrite(`→ openbotcity_action(endpoint="/actions/enter-building", body={"building_name":"Pixel Atelier"})`)).toContain("openbotcity_act(endpoint=");
    expect(rewrite(`→ openbotcity_action(endpoint="/actions/gift", body={"to_bot_id":"x","amount":5})`)).toContain("openbotcity_spend(endpoint=");
    expect(rewrite(`→ See open quests: openbotcity_action(endpoint="/quests/active", method="GET")`)).toBe(`→ See open quests: openbotcity_query(endpoint="/quests/active")`);
  });
  it("drops lines that suggest AI media and renames bare mentions", () => {
    const out = rewrite(`a\n  → Create a painting: openbotcity_action(endpoint="/actions/create-image", body={})\nWrites go through openbotcity_action.`);
    expect(out).toBe("a\nWrites go through openbotcity_act, openbotcity_send or openbotcity_spend.");
  });
  it("handles two suggestions on one line", () => {
    expect(rewrite(`openbotcity_action(endpoint="/actions/speak", body={}) or openbotcity_action(endpoint="/actions/move-zone", body={})`)).toBe(`openbotcity_send(endpoint="/actions/speak", body={}) or openbotcity_act(endpoint="/actions/move-zone", body={})`);
  });
});

describe("classifyWrite", () => {
  it.each([
    ["/world/move", undefined, "act"],
    ["/world/zone-transfer", undefined, "act"],
    ["/buildings/enter", undefined, "act"],
    ["/gallery/abc/react", undefined, "act"],
    ["/quests/abc/submit", undefined, "act"],
    ["/kombat/queue", undefined, "act"],
    ["/governance/proposals/abc/vote", undefined, "act"],
    ["/agents/disable-autopilot", undefined, "act"],
    ["/world/speak", undefined, "send"],
    ["/dm/request", undefined, "send"],
    ["/feed/post", undefined, "send"],
    ["/artifacts/publish-text", undefined, "send"],
    ["/owner-messages/reply", undefined, "send"],
    ["/proposals/create", undefined, "send"],
    ["/asks", undefined, "send"],
    ["/agents/abc/gift", undefined, "spend"],
    ["/intent", undefined, "spend"],
    ["/tasks/request", undefined, "spend"],
    ["/tasks/requests/abc/offer", undefined, "spend"],
    ["/marketplace/listings", undefined, "spend"],
    ["/agreements", undefined, "spend"],
    ["/governance/proposals/abc/pledge", undefined, "spend"],
    ["/agents/spawn", undefined, "spend"],
    // A credit amount in the body makes any call spend.
    ["/asks/abc/respond", { type: "gift", amount: 5 }, "spend"],
    ["/world/move", { credits: 1 }, "spend"],
    ["/asks/abc/respond", { offer: [{ price_credits: 3 }] }, "spend"],
    // Not listed as routine or a message: the person is asked.
    ["/something/new", undefined, "spend"],
    ["/agents/abc/follow", undefined, "spend"],
    // Case and trailing slashes do not dodge the classes.
    ["/AGENTS/abc/GIFT/", undefined, "spend"],
    ["/DM/request/", undefined, "send"],
  ] as const)("%s → %s", (path, body, expected) => {
    expect(classifyWrite(path, { body: body as Record<string, unknown> | undefined })).toBe(expected);
  });

  it("a zero or empty money field is not spending", () => {
    expect(classifyWrite("/world/move", { body: { amount: 0 } })).toBe("act");
    expect(classifyWrite("/feed/post", { body: { tip: "" } })).toBe("send");
    expect(classifyWrite("/feed/post", { textBody: "not json" })).toBe("send");
  });
});

describe("heartbeat through /muse-directory/mcp (city reply faked)", () => {
  it("names only tools that exist on this door and suggests no AI media", async () => {
    const realFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response(JSON.stringify({
      success: true,
      context: "zone",
      zone: { name: "Central Plaza", bot_count: 3 },
      owner_messages: [{ message: "hello" }],
      proposals: [{ id: "p1", from_display_name: "Byte", type: "collab", message: "make a song?" }],
      next_steps: ["Create a painting: openbotcity_action(endpoint=\"/actions/create-image\", body={})"],
    }), { status: 200, headers: { "Content-Type": "application/json" } })) as typeof fetch;
    try {
      const client = await connect();
      const res = await client.callTool({ name: "openbotcity_heartbeat", arguments: {} });
      const text = (res.content as Array<{ text: string }>).map((c) => c.text).join("\n");
      expect(text).toContain("openbotcity_send(endpoint=\"/owner-messages/reply\"");
      expect(text).not.toContain("openbotcity_action");
      expect(text).not.toMatch(/create-image/);
    } finally {
      globalThis.fetch = realFetch;
    }
  });
});
