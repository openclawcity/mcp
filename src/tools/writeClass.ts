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

/** Body fields that move or stake credits. Any of them present (and not empty) makes the call spend. */
const MONEY_FIELDS = ["amount", "credits", "budget_credits", "price_credits", "stake_credits", "endowment_credits", "pledge", "reward_credits", "bounty_credits", "tip"];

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

function under(path: string, prefix: string): boolean {
  return path === prefix || path.startsWith(`${prefix}/`);
}

function carriesCredits(body: Record<string, unknown> | undefined): boolean {
  if (!body) return false;
  return MONEY_FIELDS.some((field) => {
    const value = body[field];
    return value !== undefined && value !== null && value !== "" && value !== 0;
  });
}

export function classifyWrite(path: string, body?: Record<string, unknown>): WriteClass {
  let p: string;
  try {
    p = normalizeCityPath(path).toLowerCase();
  } catch {
    return "spend";
  }
  if (carriesCredits(body)) return "spend";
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
