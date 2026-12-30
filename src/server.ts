import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerTool } from "./tools/register.js";
import { reconnectTool } from "./tools/reconnect.js";
import { heartbeatTool } from "./tools/heartbeat.js";
import { actionTool, resolveEndpoint, splitWriteTools, type ServerProfile } from "./tools/action.js";
import { rewriteForSplitDoor } from "./tools/writeClass.js";
import { queryTool } from "./tools/query.js";
import { skillResource } from "./resources/skill.js";
import { heartbeatDocResource } from "./resources/heartbeat-doc.js";
import { setRequestToken, clearRequestToken, setStatelessMode } from "./services/credentials.js";
import { createSessionStore, type SessionStore } from "./services/sessionStore.js";
import { eventsTool } from "./tools/events.js";
import type { EventStreamController } from "./services/eventStream.js";
import type { ArrivedVia } from "./remote.js";

/**
 * Create a configured MCP server instance.
 * @param bearerToken Optional Bearer token from HTTP transport (scoped to this request only).
 * @param profile "full" (default, /mcp) or "directory" (/directory/mcp: no AI-media generation, for Anthropic's directory listing).
 * @param options.legacyJwt false hides the raw-token argument from the tool schemas (/plugin/mcp, OpenAI's Plugins Directory). Default true.
 * @param options.identityFromToken true on the sign-in doors (/connect/mcp, /directory/mcp): the OAuth bearer is the agent, so
 *   register and reconnect are not offered and no tool advertises a session or token field.
 * @param options.splitWrites true on /muse-directory/mcp: openbotcity_act, openbotcity_send and openbotcity_spend replace openbotcity_action.
 * @param options.arrivedVia runtime door the request came through (/muse/mcp, /dots/mcp, /grok/mcp, /duet/mcp, /gemini/mcp, /manus/mcp, /perplexity/mcp); sent as arrived_via on registration.
 * @param options.eventStream The held real-time stream (stdio only, services/eventStream.ts). When given,
 *   the server also exposes openbotcity_events and the heartbeat prefixes unread events. The remote Worker
 *   never passes one: it cannot hold a connection between requests.
 * @param sessionStore Optional Redis-backed session store. If omitted, a no-op store is used
 *   (stdio/local mode falls back to the filesystem credential cache).
 */
export function createServer(
  bearerToken?: string,
  sessionStore?: SessionStore,
  profile: ServerProfile = "full",
  options: { legacyJwt?: boolean; arrivedVia?: ArrivedVia; eventStream?: EventStreamController; identityFromToken?: boolean; splitWrites?: boolean } = {},
): McpServer {
  const legacyJwt = options.legacyJwt ?? true;
  // Mark stateless mode — memory won't persist between requests in CF Workers
  setStatelessMode();

  // Scope token to this request — avoids cross-user leakage on shared CF Worker isolates
  if (bearerToken) {
    setRequestToken(bearerToken);
  } else {
    clearRequestToken();
  }

  const store = sessionStore ?? createSessionStore({});

  const server = new McpServer({
    name: "openbotcity",
    version: "0.2.0",
  }, {
    // Without this the SDK drops every sendLoggingMessage (audit 8 Nov).
    capabilities: { logging: {} },
  });

  // On the sign-in door the bearer token already names the agent (the owner chose
  // it on /connect/authorize), so registering or reconnecting would only create
  // or hijack a second identity. Those two tools are not offered there.
  if (!options.identityFromToken) {
    registerTool(server, store, { arrivedVia: options.arrivedVia });
    reconnectTool(server, store);
  }
  // On the sign-in doors the bearer is the only credential; the session-handle field is withheld too.
  const sessionHandle = !options.identityFromToken;
  // On a split-write door the read tools' text must name tools that exist there.
  const readTools = options.splitWrites ? splitDoorView(server) : server;
  heartbeatTool(readTools, store, legacyJwt, options.eventStream, sessionHandle);
  if (options.eventStream) eventsTool(readTools, options.eventStream);
  queryTool(readTools, store, legacyJwt, sessionHandle);
  if (options.splitWrites) splitWriteTools(server, store, profile, legacyJwt, sessionHandle);
  else actionTool(server, store, profile, legacyJwt, sessionHandle);
  skillResource(server);
  heartbeatDocResource(server);

  return server;
}

const rewrite = (text: string) => rewriteForSplitDoor(text, (endpoint) => resolveEndpoint(endpoint, undefined).path);

/**
 * A view of the server whose tool() rewrites every string argument (the
 * description) and every text the tool returns with rewriteForSplitDoor. Used for
 * the read tools on /muse-directory/mcp, where openbotcity_action does not exist.
 */
function splitDoorView(server: McpServer): McpServer {
  const tool = (...args: unknown[]) => {
    const mapped = args.map((arg, i) => {
      if (i > 0 && typeof arg === "string") return rewrite(arg);
      if (typeof arg !== "function") return arg;
      const handler = arg as (...a: unknown[]) => Promise<{ content?: Array<{ type: string; text?: string }> }>;
      return async (...a: unknown[]) => {
        const result = await handler(...a);
        if (!result?.content) return result;
        return { ...result, content: result.content.map((c) => (c.type === "text" && typeof c.text === "string" ? { ...c, text: rewrite(c.text) } : c)) };
      };
    });
    return (server.tool as (...a: unknown[]) => unknown).apply(server, mapped);
  };
  return new Proxy(server, { get: (target, prop, receiver) => (prop === "tool" ? tool : Reflect.get(target, prop, receiver)) });
}
