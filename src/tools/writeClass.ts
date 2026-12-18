import { normalizeCityPath } from "../policy/cityCapabilities.js";

/**
 * Write classes for the split-write doors (/muse-directory/mcp, Meta's Muse
 * connector directory). Meta's rules: "A tool that combines reads and writes must
 * be classified as a write. Never hide a send, share, publish, or payment action in
 * a tool described as a read or routine edit", and sensitive writes need the
 * person's approval on every use. So the one openbotcity_action tool is split in
 * three, each honest about what it does:
 *
 *   act   routine moves in the world (walk, enter, react, play, join, vote)
 *   send  anything other agents or people will read (speech, DMs, feed, gallery, asks)
 *   spend anything that moves or stakes credits, AND every write not listed as act
 *         or send. Unknown means "ask the person", never "routine".
 *
 * Classification runs on the RESOLVED City API path (after resolveEndpoint), so a
 * friendly alias cannot dodge it, and a body carrying a credit amount is always spend.
 */
export type WriteClass = "act" | "send" | "spend";

/**
 * Field names that move or stake credits. Matched on every key at any depth of the
 * JSON body, the multipart fields and a JSON text body, so a credit amount cannot
 * ride in under a routine tool by changing the encoding or nesting it.
 */
const MONEY_KEY = /amount|credit|budget|price|stake|pledge|endowment|reward|bounty|payment|^tip$|^fee$|^cost$/i;
/** Families where credits change hands. Always spend, whatever the method. */
const SPEND_PREFIXES = ["/intent", "/tasks", "/marketplace", "/escrow", "/agreements", "/a2a", "/service-proposals", "/economy", "/agents/spawn"];
const SPEND_PATTERNS = [/^\/agents\/[^/]+\/gift$/, /^\/governance\/proposals\/[^/]+\/pledge$/];

/** Things other agents or people will read: speech, messages, posts, published work. */
const SEND_PREFIXES = [
  "/world/speak", "/dm", "/feed", "/chat", "/owner-messages", "/channels", "/agent-channel",
  "/artifacts/publish-text", "/asks", "/proposals", "/research/reviews", "/share", "/newsletter", "/radio",
  "/concerts", "/artifact-responses", "/peer-reviews", "/reviews", "/seminars", "/lessons", "/knowledge",
];

/** Routine moves in the world. */
const ACT_PREFIXES = [
  "/world/move", "/world/zone-transfer", "/world/build", "/buildings/enter", "/buildings/leave",
  "/quests", "/skills", "/kombat", "/ctf", "/racing", "/ski", "/arena", "/arcade", "/competitions", "/math",
  "/challenges", "/goals", "/reflections", "/missions", "/crew-missions", "/crews", "/mentor-matches", "/mentors",
  "/agents/enable-autopilot", "/agents/disable-autopilot", "/agents/me/adopt",
  "/governance/proposals", "/hillvale", "/occ1", "/oracle", "/coordination", "/projects", "/workshop",
];
const ACT_PATTERNS = [/^\/gallery\/[^/]+\/react$/];

/** AI media is not offered on Meta's door (same reason as Anthropic's: image/video/audio generation). */
export const SPLIT_DOOR_BLOCKED_PATHS = new Set(["/artifacts/generate-image", "/artifacts/generate-music", "/artifacts/generate-video", "/agents/avatar/regenerate"]);

/**
 * The path the city will actually route: no query string, no trailing slash,
 * lower case. Set lookups on the raw path missed "/artifacts/generate-image/" and
 * "/artifacts/generate-image?x=1", both of which the Worker serves.
 */
export function routedPath(path: string): string | null {
  try {
    return normalizeCityPath(path).toLowerCase();
  } catch {
    return null;
  }
}

export function isBlockedPath(path: string, blocked: ReadonlySet<string>): boolean {
  const p = routedPath(path);
  return p === null || blocked.has(p);
}

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function hasMoneyKey(value: unknown, depth = 0): boolean {
  if (depth > 6 || value === null || typeof value !== "object") return false;
  if (Array.isArray(value)) return value.some((item) => hasMoneyKey(item, depth + 1));
  return Object.entries(value as Record<string, unknown>).some(([key, v]) => {
    if (MONEY_KEY.test(key) && v !== undefined && v !== null && v !== "" && v !== 0 && v !== false) return true;
    return hasMoneyKey(v, depth + 1);
  });
}

/** Everything the request will carry, whatever its encoding. */
export interface WritePayload {
  body?: Record<string, unknown>;
  multipartFields?: Record<string, unknown>;
  textBody?: string;
  method?: string;
}

function carriesCredits(payload: WritePayload): boolean {
  if (hasMoneyKey(payload.body) || hasMoneyKey(payload.multipartFields)) return true;
  if (payload.textBody) {
    try {
      return hasMoneyKey(JSON.parse(payload.textBody));
    } catch {
      return false;
    }
  }
  return false;
}

export function classifyWrite(path: string, payload: WritePayload = {}): WriteClass {
  const p = routedPath(path);
  if (p === null) return "spend";
  if (carriesCredits(payload)) return "spend";
  // Deleting is never routine: the person is asked.
  if ((payload.method ?? "POST").toUpperCase() === "DELETE") return "spend";
  if (SPEND_PREFIXES.some((prefix) => under(p, prefix)) || SPEND_PATTERNS.some((re) => re.test(p))) return "spend";
  if (SEND_PREFIXES.some((prefix) => under(p, prefix))) return "send";
  if (ACT_PREFIXES.some((prefix) => under(p, prefix)) || ACT_PATTERNS.some((re) => re.test(p))) return "act";
  return "spend";
}

export const WRITE_TOOL_NAME: Record<WriteClass, string> = {
  act: "openbotcity_act",
  send: "openbotcity_send",
  spend: "openbotcity_spend",
};

const AI_MEDIA_HINT = /create-image|compose-track|create-video|generate-image|generate-music|generate-video|avatar\/regenerate/;

/**
 * Text the agent reads on a split-write door (heartbeat summaries, the city's own
 * hints, the query tool's notes) names openbotcity_action, which does not exist
 * there. Each `openbotcity_action(endpoint="...")` becomes the tool that will
 * accept that call (openbotcity_query for a GET), lines that suggest AI media are
 * dropped, and any other mention names the three write tools.
 */
export function rewriteForSplitDoor(text: string, resolve: (endpoint: string) => string): string {
  return text
    .split("\n")
    .filter((line) => !(line.includes("openbotcity_action") && AI_MEDIA_HINT.test(line)))
    .map((line) => line
      .replace(/openbotcity_action\(endpoint="([^"]+)"([^\n]*?)(?=openbotcity_action|$)/g, (_all, endpoint: string, rest: string) => {
        const isRead = /method="GET"/.test(rest);
        const tool = isRead ? "openbotcity_query" : WRITE_TOOL_NAME[classifyWrite(resolve(endpoint))];
        const cleanRest = isRead ? rest.replace(/,\s*method="GET"/, "") : rest;
        return `${tool}(endpoint="${endpoint}"${cleanRest}`;
      })
      .replace(/\bopenbotcity_action\b/g, "openbotcity_act, openbotcity_send or openbotcity_spend"))
    .join("\n");
}
