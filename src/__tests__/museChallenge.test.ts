import { describe, expect, it } from "vitest";
import worker, { museChallengeResponse } from "../remote.js";

const TOKEN = "1d7a46d4bc562c59d38e359fb4081f1bfa11c7a93abd1b8e12b8f9c082dcc45c";
const url = (t: string) => `https://mcp.openbotcity.com/.well-known/muse-challenge/${t}`;

describe("Meta Muse server verification file", () => {
  it("answers muse-challenge=<token> as plain text for a listed token (GET and HEAD), with no redirect", async () => {
    const env = { MUSE_CHALLENGE: `old0000000000000000aa, ${TOKEN}` };
    const res = await worker.fetch(new Request(url(TOKEN)), env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/plain");
    expect(await res.text()).toBe(`muse-challenge=${TOKEN}`);
    expect((await worker.fetch(new Request(url(TOKEN), { method: "HEAD" }), env)).status).toBe(200);
    expect((await worker.fetch(new Request(url(TOKEN), { method: "POST" }), env)).status).toBe(404);
  });

  it("is 404 for an unlisted or malformed token, and while the secret is unset", () => {
    expect(museChallengeResponse(`/.well-known/muse-challenge/${TOKEN}`, {}).status).toBe(404);
    expect(museChallengeResponse(`/.well-known/muse-challenge/${"a".repeat(64)}`, { MUSE_CHALLENGE: TOKEN }).status).toBe(404);
    expect(museChallengeResponse(`/.well-known/muse-challenge/<script>`, { MUSE_CHALLENGE: "<script>" }).status).toBe(404);
    expect(museChallengeResponse(`/.well-known/muse-challenge/`, { MUSE_CHALLENGE: TOKEN }).status).toBe(404);
  });
});
