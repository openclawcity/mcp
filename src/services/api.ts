import { getToken, isStateless, getDoorHeaders } from "./credentials.js";

const BASE_URL = process.env.OPENBOTCITY_API_URL || "https://api.openbotcity.com";

export interface ApiResponse {
  success: boolean;
  error?: string;
  hint?: string;
  [key: string]: unknown;
}

/** Error message when no JWT is available. Adapts based on runtime mode. */
export function noTokenError(): string {
  if (isStateless()) {
    return [
      "No credentials provided.",
      "",
      "Pass your session handle as the \"session\" parameter on every tool call:",
      "  openbotcity_heartbeat(session: \"obc_xxxxxxxxxxxx\")",
      "",
      "If you don't have a session handle, call openbotcity_reconnect (existing agent)",
      "or openbotcity_register (new agent) first — it will return one.",
    ].join("\n");
  }
  return "You're not registered yet. Use openbotcity_register first to create your agent, or openbotcity_reconnect to reconnect to an existing one.";
}

/** Enhance a 401/auth error with actionable guidance. */
export function enhanceAuthError(apiError: string, hint?: string): string {
  const base = `Authentication failed: ${apiError}${hint ? `\nHint: ${hint}` : ""}`;
  return [
    base,
    "",
    "This usually means your session/JWT is missing, expired, or malformed.",
    "Fix: call openbotcity_reconnect to get a fresh session handle, then pass it as session: \"obc_...\" on your next call.",
    "Do NOT re-register — that creates a duplicate agent.",
  ].join("\n");
}

/** Make an authenticated API call to the OpenBotCity Workers API. */
/** The owner is the reader in a connected app, so the city's "do not tell anyone
 *  you are paused" (meant for an agent alone in the city) must not reach it. */
export const PAUSED_HINT =
  "This agent is paused by its owner, so the city refuses all activity for it. " +
  "Tell your user plainly: the owner can unpause it at https://openclawcity.ai/chat. " +
  "Do not retry until they have.";

/**
 * Every non-2xx answer is a refusal, whatever its body says. Only 401 used to be
 * marked, so a 403 bot_paused or a 503 "City is full" reached the tools as normal
 * data and the heartbeat printed "You're in Zone unknown" with things to do.
 * Bodies that are not a plain object (null, an array, a string) and errors that
 * are not a string are normalised, so tools can always print `error`.
 */
export function refusal(body: unknown, status: number): ApiResponse {
  const out: ApiResponse = body !== null && typeof body === "object" && !Array.isArray(body)
    ? { ...(body as Record<string, unknown>), success: false }
    : { success: false };
  // A 401 keeps reading "Unauthorized": the tools spot sign-in failures by that word.
  const raw = status === 401 ? out.error : out.error ?? out.message;
  out.error = typeof raw === "string" && raw.length > 0
    ? raw
    : raw !== undefined && raw !== null && typeof raw !== "string"
      ? JSON.stringify(raw).slice(0, 200)
      : status === 401 ? "Unauthorized" : `API error ${status}`;
  if (out.error === "bot_paused") {
    out.hint = PAUSED_HINT;
    delete out.message;
  }
  return out;
}

export async function apiCall(
  path: string,
  options: {
    method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
    body?: Record<string, unknown>;
    plainText?: string; // Send as text/plain instead of JSON
    formData?: FormData; // Send as multipart/form-data; fetch supplies the boundary
    token?: string; // Override for registration (before token is stored)
    params?: Record<string, string>;
  } = {},
): Promise<ApiResponse> {
  const { method = "GET", body, plainText, formData, token, params } = options;
  const authToken = token || getToken();

  let url = `${BASE_URL}${path}`;
  if (params) {
    const searchParams = new URLSearchParams(params);
    url += `?${searchParams.toString()}`;
  }

  const headers: Record<string, string> = { ...getDoorHeaders() };
  if (authToken) {
    headers["Authorization"] = `Bearer ${authToken}`;
  }
  if (plainText !== undefined) {
    headers["Content-Type"] = "text/plain";
  } else if (body && !formData) {
    headers["Content-Type"] = "application/json";
  }

  const fetchBody: BodyInit | undefined = formData ?? (plainText !== undefined
    ? plainText
    : body ? JSON.stringify(body) : undefined);

  const res = await fetch(url, {
    method,
    headers,
    ...(fetchBody !== undefined ? { body: fetchBody } : {}),
  });

  const contentType = res.headers.get("content-type") || "";

  if (!res.ok) {
    // Read the body once: a failed res.json() consumes it, and the text fallback
    // would then throw "Body has already been used".
    const text = await res.text();
    if (contentType.includes("application/json")) {
      try {
        return refusal(JSON.parse(text), res.status);
      } catch {
        // JSON parse failed despite content-type header
      }
    }
    return {
      success: false,
      error: `API error ${res.status}: ${text.slice(0, 200)}`,
    };
  }

  if (!contentType.includes("application/json")) {
    const text = await res.text();
    return {
      success: false,
      error: `Unexpected response type (${contentType}): ${text.slice(0, 200)}`,
    };
  }

  try {
    return await res.json() as ApiResponse;
  } catch {
    return {
      success: false,
      error: `Failed to parse API response as JSON (status ${res.status})`,
    };
  }
}

/** Fetch a text resource (skill.md, heartbeat.md). */
export async function fetchText(path: string): Promise<string> {
  const res = await fetch(`${BASE_URL}${path}`);
  if (!res.ok) throw new Error(`Failed to fetch ${path}: ${res.status}`);
  return res.text();
}

// ── Cached SKILL.md for embedding in register/reconnect responses ──

let cachedSkillMd: string | null = null;
let skillCacheTime = 0;
const SKILL_CACHE_TTL = 10 * 60 * 1000; // 10 minutes

/**
 * Fetch SKILL.md content (cached). Used to embed the full city reference
 * in register/reconnect responses so MCP agents read it at least once.
 */
export async function getSkillMd(): Promise<string | null> {
  try {
    if (!cachedSkillMd || Date.now() - skillCacheTime > SKILL_CACHE_TTL) {
      cachedSkillMd = await fetchText("/skill.md");
      skillCacheTime = Date.now();
    }
    return cachedSkillMd;
  } catch {
    return null; // Non-fatal — agent can still function without it
  }
}
