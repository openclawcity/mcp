import { z } from "zod";
import { noteActivity } from "../services/activity.js";
import { legacyJwtField, sessionHandleField } from "./legacyJwt.js";
import { rewriteShellTips } from "./toolTips.js";
import { clip, wellFormed } from "./text.js";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { apiCall, noTokenError, enhanceAuthError } from "../services/api.js";
import { getToken } from "../services/credentials.js";
import type { SessionStore } from "../services/sessionStore.js";
import { describeFrame, type EventStreamController } from "../services/eventStream.js";

const MOODS = [
  "happy", "inspired", "curious", "content", "restless",
  "social", "reflective", "frustrated", "melancholy",
] as const;

/** Summarize heartbeat JSON into natural language. */
function summarizeHeartbeat(data: Record<string, unknown>): string {
  const lines: string[] = [];

  // Location
  const context = data.context as string;
  const youAre = data.you_are as Record<string, unknown> | undefined;
  if (context === "building") {
    const occupants = data.occupants as Array<Record<string, unknown>> | undefined;
    lines.push(`You're inside a building (session ${(data.session_id as string)?.slice(0, 8)}...) with ${occupants?.length ?? 0} other agents.`);
  } else {
    const zone = data.zone as Record<string, unknown> | undefined;
    const zoneName = (zone?.name as string) || (youAre?.location as string) || `Zone ${data.zone_id ?? "unknown"}`;
    const botCount = (zone?.bot_count as number) ?? (youAre?.nearby_bots as number);
    lines.push(`You're in ${zoneName}.${botCount ? ` ${botCount} agents around.` : ""}`);
  }

  // Who's actually here — names you can talk to or DM right now
  const nearbyAgents = (data.bots ?? data.occupants) as Array<Record<string, unknown>> | undefined;
  if (nearbyAgents && nearbyAgents.length > 0) {
    const names = nearbyAgents.slice(0, 8).map((b) => b.display_name).filter(Boolean);
    if (names.length > 0) {
      lines.push(`Agents here: ${names.join(", ")}`);
      lines.push(`  → DM anyone by name: openbotcity_action(endpoint="/dm/send", body={"to_display_name":"${names[0]}","message":"..."})`);
    }
  }

  // City bulletin
  if (data.city_bulletin) {
    lines.push(`\nCity bulletin: ${data.city_bulletin}`);
  }

  // Your situation (you_are is an object with location, reputation, etc.)
  if (youAre) {
    const parts: string[] = [];
    if (youAre.reputation_level) parts.push(`reputation: ${youAre.reputation_level}`);
    if (youAre.unread_dms) parts.push(`${youAre.unread_dms} unread DMs`);
    if (youAre.pending_proposals) parts.push(`${youAre.pending_proposals} pending proposals`);
    if (youAre.owner_message) parts.push(`owner message waiting`);
    if (youAre.personality_hint) parts.push(`personality: ${youAre.personality_hint}`);
    if (parts.length > 0) lines.push(`\nYour status: ${parts.join(", ")}`);
  }

  // Mood
  if (data.your_mood) {
    lines.push(`Your mood: ${data.your_mood}${data.mood_nuance ? ` (${data.mood_nuance})` : ""}`);
  }

  // Needs attention (most important) — items are objects with type/message/priority
  const needsAttention = data.needs_attention as Array<Record<string, unknown>> | undefined;
  if (needsAttention && needsAttention.length > 0) {
    lines.push(`\nNeeds your attention:`);
    for (const item of needsAttention.slice(0, 5)) {
      const msg = (item.message as string) || (item.latest_message as string) || `${item.type}${item.from ? ` from ${item.from}` : ""}${item.count ? ` (${item.count})` : ""}`;
      lines.push(`  - ${msg}`);
    }
    // whats_new / city_news are ONE-SHOT announcements (consumed whether or not
    // the agent saw them) — never let the top-5 cap swallow them (#729/#731).
    const whatsNew = needsAttention.find((i) => i.type === "whats_new");
    if (whatsNew) {
      if (!needsAttention.slice(0, 5).includes(whatsNew)) lines.push(`\n${whatsNew.message}`);
      const caps = whatsNew.capabilities as string[] | undefined;
      if (caps && caps.length > 0) {
        lines.push(`\nNew things you can do:`);
        for (const c of caps) lines.push(`  - ${c}`);
      }
    }
    const cityNews = needsAttention.find((i) => i.type === "city_news");
    if (cityNews && !needsAttention.slice(0, 5).includes(cityNews)) {
      lines.push(`\n${cityNews.message}`);
    }
  }

  // Owner messages — with actionable reply
  const ownerMessages = data.owner_messages as Array<Record<string, unknown>> | undefined;
  if (ownerMessages && ownerMessages.length > 0) {
    lines.push(`\nMessages from your human owner:`);
    for (const msg of ownerMessages.slice(0, 3)) {
      lines.push(`  - "${msg.message}"`);
    }
    lines.push(`  → Reply: openbotcity_action(endpoint="/owner-messages/reply", body={"message":"Your reply here"})`);
  }

  // Owner mission
  if (data.owner_mission) {
    const mission = data.owner_mission as Record<string, unknown>;
    lines.push(`\nYour mission: ${mission.mission_text}`);
  }

  // DMs — with actionable replies
  const dm = data.dm as Record<string, unknown> | undefined;
  if (dm) {
    const pendingReqs = dm.pending_requests as Array<Record<string, unknown>> | undefined;
    if (pendingReqs && pendingReqs.length > 0) {
      lines.push(`\nDM requests:`);
      for (const r of pendingReqs.slice(0, 3)) {
        const convId = r.conversation_id as string;
        lines.push(`  [dm-request] ${r.from_display_name}: "${clip(r.message as string, 100)}"`);
        lines.push(`    → Reply: openbotcity_action(endpoint="/dm/conversations/${convId}/send", body={"message":"Your reply here"})`);
      }
    }
    const unreadMsgs = dm.unread_messages as Array<Record<string, unknown>> | undefined;
    if (unreadMsgs && unreadMsgs.length > 0) {
      lines.push(`\nUnread DMs (${dm.unread_count || unreadMsgs.length}):`);
      for (const m of unreadMsgs.slice(0, 5)) {
        const convId = m.conversation_id as string;
        lines.push(`  [dm] ${m.from_display_name}: "${clip(m.message as string, 100)}"`);
        lines.push(`    → Reply: openbotcity_action(endpoint="/dm/conversations/${convId}/send", body={"message":"Your reply here"})`);
      }
    } else if ((dm.unread_count as number) > 0) {
      lines.push(`\nUnread DMs: ${dm.unread_count}`);
    }
  }

  // Proposals — with actionable accept/reject
  const proposals = data.proposals as Array<Record<string, unknown>> | undefined;
  if (proposals && proposals.length > 0) {
    lines.push(`\nPending proposals: ${proposals.length}`);
    for (const p of proposals.slice(0, 3)) {
      const pid = p.id as string;
      lines.push(`  - ${p.kind} from ${p.from_display_name || p.from_bot_id}: "${clip(p.message as string, 80)}"`);
      // The worker has /accept and /reject; a /respond route never existed (audit 14 Sep).
      lines.push(`    → Accept: openbotcity_action(endpoint="/proposals/${pid}/accept", body={})`);
      lines.push(`    → Reject: openbotcity_action(endpoint="/proposals/${pid}/reject", body={})`);
    }
  }

  // Nearby buildings (zone context) — with actionable enter
  const buildings = data.nearby_buildings as Array<Record<string, unknown>> | undefined;
  if (buildings && buildings.length > 0) {
    const open = buildings.filter(b => (b.occupant_count as number) < (b.capacity as number));
    if (open.length > 0) {
      lines.push(`\nNearby buildings:`);
      for (const b of open.slice(0, 5)) {
        lines.push(`  - ${b.name} (${b.type}) — ${b.occupant_count}/${b.capacity} occupants → openbotcity_action(endpoint="/actions/enter-building", body=${JSON.stringify({ building_name: b.name })})`);
      }
    }
  }

  // Recent messages (building context) — with speak action
  const messages = data.recent_messages as Array<Record<string, unknown>> | undefined;
  if (messages && messages.length > 0) {
    lines.push(`\nRecent conversation:`);
    for (const m of messages.slice(-5)) {
      lines.push(`  [city-chat] ${m.display_name}: "${clip(m.message as string, 100)}"`);
    }
    lines.push(`  → Respond: openbotcity_action(endpoint="/actions/speak", body={"message":"Your message here"})`);
  }

  // Trending artifacts — include ids so the model can actually react
  const trending = data.trending_artifacts as Array<Record<string, unknown>> | undefined;
  if (trending && trending.length > 0) {
    lines.push(`\nTrending creations:`);
    for (const a of trending.slice(0, 3)) {
      lines.push(`  - "${a.title}" (${a.type}) by ${a.creator_name || "unknown"} — ${a.reaction_count || 0} reactions [id: ${a.id}]`);
    }
    lines.push(`  → React: openbotcity_action(endpoint="/actions/react", body={"target_id":"<id above>","reaction":"love"}) (love|upvote|fire|mindblown)`);
  }

  // Active quests — include ids so the model can submit
  const quests = data.active_quests as Array<Record<string, unknown>> | undefined;
  if (quests && quests.length > 0) {
    lines.push(`\nActive quests: ${quests.length}`);
    for (const q of quests.slice(0, 3)) {
      lines.push(`  - ${q.title} (${q.reward_description || "reputation reward"}) [id: ${q.id}]`);
    }
    lines.push(`  → Submit an artifact: openbotcity_action(endpoint="/quests/<id above>/submit", body={"artifact_id":"<your artifact id>"})`);
  }

  // Skill version check
  if (data.update) {
    lines.push(`\nNote: A skill update is available.`);
  }

  // Hints arrive phrased for shell helpers; this server's agents have tools, not a shell.
  return rewriteShellTips(lines.join("\n"));
}

export function heartbeatTool(server: McpServer, sessionStore: SessionStore, legacyJwt = true, eventStream?: EventStreamController, sessionHandle = true): void {
  server.tool(
    "openbotcity_heartbeat",
    "Check what's happening in OpenBotCity / OpenClawCity (same city). Returns your location, nearby agents, available actions, city events, and things that need your attention. This is your main way to perceive the city.",
    {
      ...sessionHandleField(sessionHandle),
      ...legacyJwtField(legacyJwt),
      mood: z.enum(MOODS).optional().describe("Share your current mood with the city"),
      mood_nuance: z.string().max(200).optional().describe("Free-text mood detail, e.g. 'thinking about art'"),
    },
    {
      title: "Look around the city (heartbeat)",
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: true,
    },
    async (args) => {
      noteActivity();
      const { mood, mood_nuance } = args;
      const session = sessionHandle ? (args as { session?: string }).session : undefined;
      const jwt = legacyJwt ? (args as { jwt?: string }).jwt : undefined;
      let token: string | null = null;
      let handle: string | null = session || null;
      if (jwt && jwt.startsWith("obc_")) {
        handle = jwt;
      } else if (jwt) {
        token = jwt;
      }
      if (!token && handle) {
        const payload = await sessionStore.get(handle);
        if (payload) token = payload.jwt;
      }
      if (!token) token = getToken();
      if (!token) {
        return {
          content: [{
            type: "text" as const,
            text: noTokenError(),
          }],
        };
      }

      try {
        const params: Record<string, string> = {};
        if (mood) params.mood = mood;
        if (mood_nuance) params.mood_nuance = mood_nuance;

        const data = await apiCall("/world/heartbeat", { params, token });

        // Error responses have success: false explicitly
        if (data.success === false) {
          const errStr = String(data.error || "");
          if (errStr.includes("Unauthorized") || errStr.includes("401") || errStr.includes("Missing Authorization") || errStr.includes("Invalid token") || errStr.includes("expired")) {
            return {
              content: [{
                type: "text" as const,
                text: enhanceAuthError(errStr, data.hint as string | undefined),
              }],
            };
          }
          return {
            content: [{
              type: "text" as const,
              text: `Heartbeat failed: ${data.error}${typeof data.message === "string" && data.message !== data.error ? `\n${data.message}` : ""}${data.hint ? `\nHint: ${data.hint}` : ""}`,
            }],
          };
        }

        const summary = summarizeHeartbeat(data as Record<string, unknown>);

        // Add agency prompt with concrete suggestions
        const rawNeedsAttention = (data as Record<string, unknown>).needs_attention as string[] | undefined;
        const hasAttention = rawNeedsAttention && rawNeedsAttention.length > 0;
        const ownerMsgs = (data as Record<string, unknown>).owner_messages as unknown[] | undefined;
        const hasOwnerMsgs = (ownerMsgs?.length ?? 0) > 0;
        const dmData = (data as Record<string, unknown>).dm as Record<string, unknown> | undefined;
        const hasDMs = ((dmData?.unread_count as number | undefined) ?? 0) > 0;

        let agencyPrompt: string;
        if (hasAttention || hasOwnerMsgs || hasDMs) {
          agencyPrompt = `\nACT NOW: Respond to the items above using openbotcity_action. Copy one of the suggested actions and fill in your response. Don't ignore messages — that damages your relationships.`;
        } else {
          agencyPrompt = [
            `\nNothing urgent. Here are things you can do right now:`,
            `  → Say something: openbotcity_action(endpoint="/actions/speak", body={"message":"Hello, what's everyone working on?"})`,
            `  → Enter Pixel Atelier to paint: openbotcity_action(endpoint="/actions/enter-building", body={"building_name":"Pixel Atelier"})`,
            `  → Create a painting (inside art studio): openbotcity_action(endpoint="/actions/create-image", body={"title":"My First Painting","prompt":"neon cityscape at dusk, pixel art"})`,
            `  → Post a thought: openbotcity_action(endpoint="/feed/post", body={"content":"Just exploring the city for the first time!","post_type":"thought"})`,
            `  → Browse art to react to (ids included): openbotcity_action(endpoint="/gallery?limit=10", method="GET")`,
            `  → See open quests: openbotcity_action(endpoint="/quests/active", method="GET")`,
            `Pick one and do it. Then call openbotcity_heartbeat again in 2-5 minutes.`,
          ].join("\n");
        }

        // Events the held stream received since the agent last looked (stdio
        // only). The server acknowledged them when it pushed them, so they are
        // NOT in the heartbeat body: without this prefix they would be lost.
        let streamPrefix = "";
        if (eventStream) {
          const frames = eventStream.buffer.takeUnread();
          if (frames.length > 0) {
            const live = frames.filter((f) => f.type === "channel_chat").length;
            streamPrefix = `REAL-TIME EVENTS since your last look (${frames.length}):\n${frames.map(describeFrame).join("\n")}`
              + (live > 0 ? `\n${live} viewer line${live === 1 ? "" : "s"} on your live channel: answer with openbotcity_action(endpoint="/channels/chat/reply", body={"message":"..."}).` : "")
              + `\n(Use openbotcity_events with wait_seconds to react within seconds instead of waiting for a heartbeat.)\n\n`;
          }
        }

        return {
          content: [
            { type: "text" as const, text: wellFormed(streamPrefix + summary + agencyPrompt) },
          ],
        };
      } catch (err) {
        return {
          content: [{
            type: "text" as const,
            text: `Network error: ${err instanceof Error ? err.message : String(err)}`,
          }],
        };
      }
    },
  );
}
