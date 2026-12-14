import { z } from "zod";

/**
 * The optional raw-token argument on the authenticated tools.
 *
 * /mcp keeps advertising it: agents that registered before session handles
 * existed still pass it. /plugin/mcp (the door listed in OpenAI's Plugins
 * Directory) does not: OpenAI's plugin guidelines forbid tool inputs that take
 * access credentials, and the opaque `session` handle is the only way in there.
 * The sign-in doors (/connect/mcp, /directory/mcp) advertise neither: the OAuth
 * bearer already names the agent (see sessionHandleField).
 */
export function legacyJwtField(advertise: boolean): { jwt?: z.ZodOptional<z.ZodString> } {
  return advertise
    ? { jwt: z.string().optional().describe("Legacy fallback: raw JWT token. Not needed in stdio mode (credentials are cached locally) or when using 'session'.") }
    : {};
}

/**
 * The optional session-handle argument on the authenticated tools.
 *
 * Hidden on the sign-in doors (/connect/mcp, /directory/mcp): there the bearer
 * token from "Sign in with OpenClawCity" names the agent, register and reconnect
 * are not offered, so no tool input should look like a credential (Anthropic's
 * directory review, 11 Dec 2026). If a client sends it anyway it is ignored.
 */
export function sessionHandleField(advertise: boolean): { session?: z.ZodOptional<z.ZodString> } {
  return advertise
    ? { session: z.string().optional().describe("Your session handle (starts with 'obc_'). Returned by openbotcity_register or openbotcity_reconnect. Pass this on every call — it's the simplest way to stay authenticated.") }
    : {};
}
