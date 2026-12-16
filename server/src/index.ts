/**
 * SuperPaste API Proxy
 *
 * Owns the Anthropic request end-to-end: the client sends only the captured
 * context (image + window metadata + response settings) and this Worker builds
 * the model call. Clients can no longer choose the model, max_tokens, or
 * system prompt — that closed an open-proxy hole and lets prompt improvements
 * ship without a new app release.
 *
 * Also handles trial enforcement, rate limiting, and license key validation.
 *
 * Deploy: `cd server && npx wrangler deploy`
 * Secrets: ANTHROPIC_API_KEY, POLAR_ACCESS_TOKEN, POLAR_ORGANIZATION_ID
 * KV: SUPERPASTE_KV (create with `wrangler kv namespace create SUPERPASTE_KV`)
 */

import { sha256Hex } from "./hash.ts";
import { buildPasteUserText, buildSystemPrompt, finalizePasteResponse, validatePasteRequest, MAX_TEXT_FIELD_CHARS, type PasteRequest } from "./paste.ts";
import { DEFAULT_PRINCIPAL_DAILY_LIMITS, DEFAULT_TRIAL_LENGTH_DAYS } from "./quota.ts";
import { readJsonBody, RequestError } from "./request.ts";
import { publicTrialAuthConfig, verifiedTrialAccount, TrialAuthError, type TrialAuthEnv } from "./trial-auth.ts";
export { QuotaLedger } from "./quota.ts";

import { extractTokenFromLink } from "./smartshare/codec.ts";
import { detectPlatform, resolveTargetPlatform } from "./smartshare/detect.ts";
import { buildSmartSharePrompt, finalizeShareCopy } from "./smartshare/prompt.ts";
import { EncodedLinkCampaignProvider } from "./smartshare/provider.ts";
import { handleSmartShareRequest, type SmartShareEnv } from "./smartshare/routes.ts";
import { SmartShareError, type SmartShareCampaign, type SmartSharePlatform } from "./smartshare/schema.ts";

interface RateLimiter {
  limit(options: { key: string }): Promise<{ success: boolean }>;
}

export interface Env extends SmartShareEnv, TrialAuthEnv {
  ANTHROPIC_API_KEY: string;
  POLAR_ACCESS_TOKEN: string;
  POLAR_ORGANIZATION_ID: string;
  SUPERPASTE_KV: KVNamespace;
  QUOTA_LEDGER: DurableObjectNamespace;
  /** Per-IP burst limiters (Cloudflare Rate Limiting API, configured in wrangler.toml). */
  IP_LIMITER: RateLimiter;
  VALIDATE_LIMITER: RateLimiter;
  /** Daily request ceilings, split so trial abuse can never lock out paying customers. */
  GLOBAL_TRIAL_DAILY_LIMIT?: string;
  GLOBAL_LICENSED_DAILY_LIMIT?: string;
  /** Per-account (trial) and per-license daily ceilings, and the trial length. */
  TRIAL_DAILY_LIMIT?: string;
  LICENSED_DAILY_LIMIT?: string;
  TRIAL_LENGTH_DAYS?: string;
  /** Optional owner/developer bypass key. Set via `wrangler secret put OWNER_LICENSE_KEY`.
   *  When the presented license key equals this value, validation succeeds without
   *  calling Polar — used by the creator to exercise the app without a paid license.
   *  Kept out of source on purpose so the value never ships in the OSS repo. */
  OWNER_LICENSE_KEY?: string;
}

const ANTHROPIC_MESSAGES_URL = "https://api.anthropic.com/v1/messages";
const ANTHROPIC_VERSION = "2023-06-01";
const REQUEST_BUDGET_MS = 35_000;

const MODEL = "claude-sonnet-5-5";
const MAX_TOKENS = 2048;
/** A social post is short; a tighter ceiling bounds Magic Copy's cost. */
const SHARE_MAX_TOKENS = 1024;

const DEFAULT_GLOBAL_TRIAL_DAILY_LIMIT = 300;
const DEFAULT_GLOBAL_LICENSED_DAILY_LIMIT = 2000;

const LICENSE_CACHE_TTL_SECONDS = 3600; // positive result: 1 hour
const LICENSE_NEGATIVE_TTL_SECONDS = 300; // negative result: 5 min, so fresh buyers aren't locked out

/**
 * Magic Copy: the user has a Smart Share campaign link on the clipboard and
 * pressed the hotkey in a composer. No screenshot is involved — the campaign
 * supplies the content and the frontmost app supplies the destination — so this
 * is a separate request shape rather than a variant of PasteRequest.
 *
 * It rides the same `/v1/messages` route on purpose: trial enforcement, license
 * validation, per-IP limits, daily caps, and usage counters then apply
 * unchanged, and Magic Copy costs the user quota exactly like a normal paste.
 * That is also what keeps campaign generation from being an open, anonymous
 * endpoint anyone could mine for free inference.
 */
interface ShareRequest {
  share_link: string;
  bundle_id?: string;
  app_name?: string;
  window_title?: string;
}

const MAX_SHARE_LINK_CHARS = 8192;

// --- Helper: JSON response ---
function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// Account status responses must never be stored by HTTP caches.
function authJson(body: unknown, status = 200): Response {
  const response = json(body, status);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

const TIMEOUT_BODY = { error: "timeout", message: "The request took too long. Try again." };

function positiveIntVar(value: string | undefined, fallback: number): number {
  const parsed = Number(value);
  return value !== undefined && value.trim() !== "" && Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

/** Limits forwarded to the quota ledger, so operators tune them with [vars] alone. */
function quotaLimits(env: Env, tier: "trial" | "licensed") {
  return {
    globalLimit: tier === "trial"
      ? positiveIntVar(env.GLOBAL_TRIAL_DAILY_LIMIT, DEFAULT_GLOBAL_TRIAL_DAILY_LIMIT)
      : positiveIntVar(env.GLOBAL_LICENSED_DAILY_LIMIT, DEFAULT_GLOBAL_LICENSED_DAILY_LIMIT),
    principalLimit: tier === "trial"
      ? positiveIntVar(env.TRIAL_DAILY_LIMIT, DEFAULT_PRINCIPAL_DAILY_LIMITS.trial)
      : positiveIntVar(env.LICENSED_DAILY_LIMIT, DEFAULT_PRINCIPAL_DAILY_LIMITS.licensed),
    trialDays: positiveIntVar(env.TRIAL_LENGTH_DAYS, DEFAULT_TRIAL_LENGTH_DAYS),
  };
}

// --- Request validation ---

/** Validate a Magic Copy request. Field caps mirror the paste request's. */
function validateShareRequest(b: Record<string, unknown>): { ok: true; req: ShareRequest } | { ok: false; error: string } {
  if (typeof b.share_link !== "string") {
    return { ok: false, error: "share_link must be a string" };
  }
  if (b.share_link.length === 0 || b.share_link.length > MAX_SHARE_LINK_CHARS) {
    return { ok: false, error: "share_link is empty or too long" };
  }
  for (const field of ["bundle_id", "app_name", "window_title"]) {
    if (b[field] !== undefined && typeof b[field] !== "string") {
      return { ok: false, error: `${field} must be a string` };
    }
  }
  return {
    ok: true,
    req: {
      share_link: b.share_link,
      bundle_id: (b.bundle_id as string | undefined)?.slice(0, MAX_TEXT_FIELD_CHARS),
      app_name: (b.app_name as string | undefined)?.slice(0, MAX_TEXT_FIELD_CHARS),
      window_title: (b.window_title as string | undefined)?.slice(0, MAX_TEXT_FIELD_CHARS),
    },
  };
}

// --- License key validation (Polar.sh) ---
/** keyHash is sha256Hex(key), passed in so callers that also need it hash once. */
async function validateLicense(key: string, keyHash: string, env: Env, deadline: number): Promise<boolean> {
  // Owner/developer bypass — value lives in a Cloudflare secret, never in source.
  if (env.OWNER_LICENSE_KEY && key === env.OWNER_LICENSE_KEY) {
    return true;
  }

  const cacheKey = `license_valid:${keyHash}`;

  const cached = await env.SUPERPASTE_KV.get(cacheKey);
  if (cached !== null) {
    return cached === "1";
  }

  // Only a positive cached validation grants outage grace, bounded by its TTL.
  let isValid: boolean;
  try {
    if (Date.now() >= deadline) throw new Error("Request deadline exceeded");
    const response = await fetch("https://api.polar.sh/v1/license-keys/validate", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Authorization": `Bearer ${env.POLAR_ACCESS_TOKEN}`,
      },
      body: JSON.stringify({
        key,
        organization_id: env.POLAR_ORGANIZATION_ID,
      }),
      signal: AbortSignal.timeout(Math.max(1, Math.min(8_000, deadline - Date.now()))),
    });
    if (response.status === 401 || response.status === 403 || response.status === 429 || response.status >= 500) {
      console.error(`Polar auth failed (${response.status}) — check POLAR_ACCESS_TOKEN / POLAR_ORGANIZATION_ID`);
      throw new Error("License validation unavailable");
    }
    isValid = response.ok;
  } catch {
    throw { status: 503, error: "license_service_unavailable", message: "Couldn't verify this license. Try again shortly." };
  }

  await env.SUPERPASTE_KV.put(cacheKey, isValid ? "1" : "0", {
    expirationTtl: isValid ? LICENSE_CACHE_TTL_SECONDS : LICENSE_NEGATIVE_TTL_SECONDS,
  });

  return isValid;
}

async function handleRequest(request: Request, env: Env, deadline: number): Promise<Response> {
    const url = new URL(request.url);
    const clientIP = request.headers.get("CF-Connecting-IP") ?? "unknown";

    if (url.pathname === "/v1/trial-auth/config" || url.pathname === "/v1/trial-auth/verify") {
      const { success } = await env.VALIDATE_LIMITER.limit({ key: clientIP });
      if (!success) return authJson({ error: "too_many_requests" }, 429);
      try {
        if (url.pathname.endsWith("/config") && request.method === "GET") {
          return authJson(await publicTrialAuthConfig(env, url.searchParams.get("client") === "development", deadline));
        }
        if (url.pathname.endsWith("/verify") && request.method === "POST") {
          const body = await readJsonBody(request, 4096, deadline);
          if (!body || typeof body !== "object" || Array.isArray(body)) return authJson({ error: "bad_request" }, 400);
          const nonce = (body as Record<string, unknown>).nonce;
          if (nonce !== undefined && (typeof nonce !== "string" || nonce.length < 16 || nonce.length > 256)) return authJson({ error: "bad_request" }, 400);
          const account = await verifiedTrialAccount(request, env, deadline, nonce as string | undefined);
          if (!env.QUOTA_LEDGER) return authJson({ error: "trial_auth_unavailable" }, 503);
          const status = await env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName("trial-v1")).fetch("https://quota.internal/status", {
            method: "POST", body: JSON.stringify({ principal: account.principal, tier: "trial", ...quotaLimits(env, "trial"), operation: "status" }),
            signal: AbortSignal.timeout(Math.max(1, deadline-Date.now())),
          });
          if (!status.ok) return authJson({ error: "trial_auth_unavailable" }, 503);
          const details = await status.json() as { trial_expires_at: number | null };
          return authJson({ verified: true, email: account.email, token_expires_at: account.tokenExpiresAt, trial_expires_at: details.trial_expires_at });
        }
        return authJson({ error: "method_not_allowed" }, 405);
      } catch (error) {
        if (error instanceof TrialAuthError) return authJson({ error: error.code, message: error.message }, error.status);
        if (error instanceof RequestError) return authJson({ error: "bad_request", message: error.message }, error.status);
        return authJson({ error: "trial_auth_unavailable", message: "Trial sign-in is unavailable. Try again later." }, 503);
      }
    }

    // --- Routes: /v1/smart-share/* ---
    // These non-generating routes have bounded request readers.
    // Return null for anything that is not a Smart Share path,
    // so the paste routes below are unaffected.
    const smartShareResponse = await handleSmartShareRequest(request, env);
    if (smartShareResponse) return smartShareResponse;

    if ((url.pathname === "/v1/validate-license" || url.pathname === "/v1/messages") && request.method !== "POST") {
      return new Response(JSON.stringify({ error: "method_not_allowed" }), { status: 405, headers: { "Content-Type": "application/json", Allow: "POST" } });
    }

    // --- Route: POST /v1/validate-license ---
    if (url.pathname === "/v1/validate-license") {
      const { success } = await env.VALIDATE_LIMITER.limit({ key: clientIP });
      if (!success) {
        return json({ error: "too_many_requests", message: "Too many requests. Slow down." }, 429);
      }

      try {
        const body = await readJsonBody(request, 4096, deadline);
        if (!body || typeof body !== "object" || Array.isArray(body)) return json({ error: "bad_request" }, 400);
        const key = (body as Record<string, unknown>).key;
        if (typeof key !== "string" || key.trim().length === 0 || key.length > 512) return json({ valid: false, error: "invalid_key" }, 400);
        const trimmed = key.trim();
        return json({ valid: await validateLicense(trimmed, await sha256Hex(trimmed), env, deadline) });
      } catch (err) {
        if (err instanceof RequestError) return json({ error: "bad_request", message: err.message }, err.status);
        const e = err as { status?: number; error?: string; message?: string };
        return json({ error: e.error ?? "internal_error", message: e.message ?? "Couldn't validate license." }, e.status ?? 503);
      }
    }

    // --- Route: POST /v1/messages ---
    if (url.pathname !== "/v1/messages") {
      return json({ error: "not_found" }, 404);
    }

    const licenseKey = request.headers.get("X-License-Key");

    // Per-IP burst limit. Daily quota follows the verified account or license,
    // and this stops a single source flooding the endpoints regardless.
    const { success } = await env.IP_LIMITER.limit({ key: clientIP });
    if (!success) {
      return json({ error: "too_many_requests", message: "Too many requests. Slow down." }, 429);
    }

    // Parse and validate the paste request before spending any quota.
    let rawBody: unknown;
    try {
      rawBody = await readJsonBody(request, 16*1024*1024, deadline);
    } catch (err) {
      return json({ error: "bad_request", message: err instanceof Error ? err.message : "Body must be JSON." }, err instanceof RequestError ? err.status : 400);
    }
    // Magic Copy and normal paste share this route so they share the trial,
    // license, and quota machinery below. They differ only in what they send
    // (a campaign link vs a screenshot) and how the model call is built.
    const isShareRequest =
      typeof rawBody === "object" &&
      rawBody !== null &&
      typeof (rawBody as Record<string, unknown>).share_link === "string";

    let pasteReq: PasteRequest | null = null;
    let shareReq: ShareRequest | null = null;
    let shareCampaign: SmartShareCampaign | null = null;
    let sharePlatform: SmartSharePlatform | null = null;

    if (isShareRequest) {
      const validatedShare = validateShareRequest(rawBody as Record<string, unknown>);
      if (!validatedShare.ok) {
        return json({ error: "bad_request", message: validatedShare.error }, 400);
      }
      shareReq = validatedShare.req;

      // Resolve the campaign BEFORE the quota gate: a dead link should cost the
      // user nothing, and decoding is pure CPU.
      const token = extractTokenFromLink(shareReq.share_link);
      if (!token) {
        return json(
          { error: "campaign_invalid", message: "That doesn't look like a Smart Share link." },
          422,
        );
      }
      try {
        shareCampaign = await new EncodedLinkCampaignProvider().getCampaign(token);
      } catch (err) {
        if (err instanceof SmartShareError) {
          const code = err.code === "campaign_expired" ? "campaign_expired" : "campaign_invalid";
          return json({ error: code, message: err.message }, 422);
        }
        throw err;
      }

      const detected = detectPlatform({
        bundleId: shareReq.bundle_id,
        appName: shareReq.app_name,
        windowTitle: shareReq.window_title,
      });
      sharePlatform = resolveTargetPlatform(shareCampaign, detected.platform).platform;
    } else {
      const validated = validatePasteRequest(rawBody);
      if (!validated.ok) {
        if (validated.code === "image_too_large") {
          return json({ error: "image_too_large", message: "The screenshot is too large to send. Try a smaller window." }, 413);
        }
        return json({ error: "bad_request", message: validated.error }, 400);
      }
      pasteReq = validated.req;
    }

    // Gate: license key or trial. Global caps sit BEHIND auth and are split by
    // tier so unauthenticated floods (or trial abuse) can't starve paying users.
    let trialExpiresAt: number | undefined;
    let refund: () => Promise<void> = async () => {};
    try {
      if (!env.QUOTA_LEDGER) return json({ error: "service_unavailable", message: "The service is temporarily unavailable." }, 503);
      let principal: string;
      let tier: "trial" | "licensed";
      if (licenseKey) {
        if (licenseKey.length > 512) return json({ error: "license_invalid", message: "License key is not valid." }, 403);
        principal = await sha256Hex(licenseKey);
        if (!await validateLicense(licenseKey, principal, env, deadline)) return json({ error: "license_invalid", message: "License key is not valid." }, 403);
        tier = "licensed";
      } else {
        const account = await verifiedTrialAccount(request, env, deadline);
        tier = "trial";
        principal = account.principal;
      }
      const limits = quotaLimits(env, tier);
      if (deadline - Date.now() < 1000) return json(TIMEOUT_BODY, 504);
      const ledger = env.QUOTA_LEDGER.get(env.QUOTA_LEDGER.idFromName(`${tier}-v1`));
      const reservation = await ledger.fetch("https://quota.internal/reserve", {
        method: "POST", body: JSON.stringify({ principal, tier, ...limits }), signal: AbortSignal.timeout(Math.max(1, deadline-Date.now())),
      });
      if (!reservation.ok) return new Response(await reservation.text(), { status: reservation.status, headers: { "Content-Type": "application/json" } });
      const details = await reservation.json() as { trial_expires_at?: number; reservation_id?: string };
      if (tier === "trial" && Number.isFinite(details.trial_expires_at)) trialExpiresAt = details.trial_expires_at;
      const reservationId = details.reservation_id;
      if (typeof reservationId === "string") {
        refund = () => releaseReservation(ledger, { principal, tier, operation: "refund", reservation: reservationId }, deadline);
      }
    } catch (err: unknown) {
      if (err instanceof TrialAuthError) return json({ error: err.code, message: err.message }, err.status);
      const e = err as { status?: number; error?: string; message?: string };
      return json({ error: e.error ?? "service_unavailable", message: e.message ?? "Couldn't reserve request capacity." }, e.status ?? 503);
    }

    // A storage/validation dependency may have outlived the response deadline.
    if (Date.now() >= deadline) return json(TIMEOUT_BODY, 504);
    // Build the Anthropic request server-side.
    const anthropicBody = shareCampaign && sharePlatform
      ? buildShareAnthropicBody(shareCampaign, sharePlatform)
      : buildPasteAnthropicBody(pasteReq!);

    let anthropicResponse: Response;
    try {
      anthropicResponse = await fetch(ANTHROPIC_MESSAGES_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "x-api-key": env.ANTHROPIC_API_KEY,
          "anthropic-version": ANTHROPIC_VERSION,
          "anthropic-beta": "server-side-fallback-2026-07-01",
        },
        body: JSON.stringify(anthropicBody),
        signal: AbortSignal.timeout(Math.max(1, deadline-Date.now())),
      });
    } catch (err) {
      console.error("Anthropic request failed:", err);
      return json({ error: "upstream_error", message: "The AI service didn't respond. Try again." }, 502);
    }

    // Reservations are durable before dispatch and remain charged on transport
    // failure: a lost connection does not prove that no inference ran. An HTTP
    // error status is a definite rejection, so it is refunded.
    if (!anthropicResponse.ok) {
      await refund();
      return upstreamFailure(anthropicResponse, shareCampaign ? "Couldn't write the post. Try again." : "The AI service returned an error. Try again.");
    }

    let rawResponseBody: string;
    try { rawResponseBody = await anthropicResponse.text(); }
    catch { return json({ error: "upstream_error", message: "The AI service didn't respond. Try again." }, 502); }

    if (shareCampaign && sharePlatform) {
      // Magic Copy pastes without a review screen, so campaign guardrails are
      // enforced here rather than reported. The response is rebuilt in
      // Anthropic's shape so the client parses it exactly as a normal paste.
      const finalized = finalizeShareResponse(rawResponseBody, shareCampaign, sharePlatform);
      if (!finalized) {
        // Nothing reaches the user, so the attempt is not charged.
        await refund();
        return withTrialExpiration(json({ error: "upstream_error", message: "The writer returned an invalid post." }, 502), trialExpiresAt);
      }
      return withTrialExpiration(finalized, trialExpiresAt);
    }

    const finalized = finalizePasteResponse(rawResponseBody);
    if (!finalized) {
      await refund();
      console.error("Anthropic paste response was not a usable message");
      return withTrialExpiration(json({ error: "upstream_error", message: "The AI service returned an invalid response. Try again." }, 502), trialExpiresAt);
    }
    // An empty reply (including one cut off before any text) delivers nothing.
    if (!finalized.hasText) await refund();
    return withTrialExpiration(new Response(finalized.body, {
      status: 200,
      headers: { "Content-Type": "application/json" },
    }), trialExpiresAt);
}

/**
 * Report an upstream HTTP error without forwarding its body: error bodies can
 * echo request content (screenshot text, campaign text). Only the status and
 * Anthropic's machine-readable error type are logged.
 */
async function upstreamFailure(response: Response, message: string): Promise<Response> {
  let type = "";
  try {
    const parsed = JSON.parse((await response.text()).slice(0, 4096)) as { error?: { type?: unknown } };
    if (typeof parsed?.error?.type === "string" && /^[a-z_]{1,64}$/.test(parsed.error.type)) type = parsed.error.type;
  } catch { /* the status alone is enough */ }
  console.error(`Anthropic upstream status ${response.status}${type ? ` (${type})` : ""}`);
  if (response.status === 429 || response.status === 529) {
    return json({ error: "upstream_busy", message: "The AI service is busy right now. Try again in a moment." }, 503);
  }
  return json({ error: "upstream_error", message }, 502);
}

/** Best effort: a failed refund leaves the attempt charged, which is the safe side. */
async function releaseReservation(ledger: DurableObjectStub, body: Record<string, unknown>, deadline: number): Promise<void> {
  try {
    const response = await ledger.fetch("https://quota.internal/refund", {
      method: "POST", body: JSON.stringify(body),
      signal: AbortSignal.timeout(Math.max(250, Math.min(2000, deadline - Date.now()))),
    });
    if (!response.ok) console.error(`Quota refund rejected (${response.status})`);
  } catch {
    console.error("Quota refund failed");
  }
}

function withTrialExpiration(response: Response, expiresAt: number | undefined): Response {
  if (expiresAt === undefined) return response;
  const headers = new Headers(response.headers);
  headers.set("X-SuperPaste-Trial-Expires-At", String(expiresAt));
  return new Response(response.body, { status: response.status, headers });
}

export default {
  async fetch(request: Request, env: Env, _ctx: ExecutionContext): Promise<Response> {
    const deadline = Date.now() + REQUEST_BUDGET_MS;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        handleRequest(request, env, deadline),
        new Promise<Response>(resolve => {
          timer = setTimeout(() => resolve(json(TIMEOUT_BODY, 504)), REQUEST_BUDGET_MS);
        }),
      ]);
    } finally { if (timer !== undefined) clearTimeout(timer); }
  },
};

/**
 * Apply campaign guardrails to a raw Anthropic response.
 *
 * Returns null when the body is not a finished message, so the caller reports
 * an error instead of pasting a partial or malformed post.
 */
function finalizeShareResponse(
  responseBody: string,
  campaign: SmartShareCampaign,
  platform: SmartSharePlatform,
): Response | null {
  let parsed: { content?: Array<{ type: string; text?: string }>; stop_reason?: string };
  try {
    parsed = JSON.parse(responseBody);
  } catch {
    return null;
  }

  if (!parsed || !Array.isArray(parsed.content) || !["end_turn", "stop_sequence"].includes(parsed.stop_reason ?? "")) return null;
  const raw = parsed.content.filter(part => part?.type === "text").map(part => typeof part.text === "string" ? part.text : "").join("\n");
  if (typeof raw !== "string") return null;

  const finalized = finalizeShareCopy(raw, campaign, platform);
  if (finalized.blocked) {
    return json({ error: "campaign_blocked", message: finalized.blocked }, 422);
  }

  return json({
    ...parsed,
    content: [{ type: "text", text: finalized.text }],
  });
}

/**
 * Magic Copy's model call. Reuses the Smart Share prompt builder, so campaign
 * guardrails and platform voice are identical to the ones the web flow used —
 * there is one definition of how a share post gets written.
 */
function buildShareAnthropicBody(campaign: SmartShareCampaign, platform: SmartSharePlatform) {
  // Fresh seed per press, so pressing the hotkey again in another app (or the
  // same one) produces a genuinely different post rather than the same text.
  const prompt = buildSmartSharePrompt({
    campaign,
    platform,
    seed: Math.floor(Math.random() * 1_000_000),
    // The cursor could be in a subject field or a body; we cannot tell.
    omitSubject: true,
  });

  return {
    model: MODEL,
    max_tokens: SHARE_MAX_TOKENS,
    system: prompt.system,
    // Same low-latency profile as a normal paste (see buildPasteAnthropicBody).
    thinking: { type: "between_tools" },
    output_config: { effort: "low" },
    fallbacks: "default",
    // Non-zero temperature is what stops every sharer getting the same post.
    temperature: 1,
    messages: [{ role: "user", content: prompt.user }],
  };
}

function buildPasteAnthropicBody(pasteReq: PasteRequest) {
  return {
    model: MODEL,
    max_tokens: MAX_TOKENS,
    system: buildSystemPrompt(pasteReq),
    // Low-latency, no-thinking profile — the product is a hotkey, not a chat.
    // Sonnet 5.5 rejects {type: "disabled"}; "between_tools" is its
    // thinking-off setting (allowed at effort "high" or below).
    thinking: { type: "between_tools" },
    output_config: { effort: "low" },
    // On a cyber/frontier_llm refusal, Anthropic retries on Sonnet 5 server-side.
    fallbacks: "default",
    messages: [
      {
        role: "user",
        content: [
          {
            type: "image",
            source: {
              type: "base64",
              media_type: pasteReq.image.media_type,
              data: pasteReq.image.data,
            },
          },
          { type: "text", text: buildPasteUserText(pasteReq) },
        ],
      },
    ],
  };
}
