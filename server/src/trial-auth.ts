import { createLocalJWKSet, errors, jwtVerify, type JSONWebKeySet } from "jose";
import { sha256Hex } from "./hash.ts";
import { readJsonBody } from "./request.ts";

export interface TrialAuthEnv {
  TRIAL_OIDC_ISSUER?: string;
  TRIAL_OIDC_CLIENT_ID?: string;
}
export class TrialAuthError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}
interface Metadata {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  scopes_supported?: string[];
}
interface Cached<T> { value: T; loaded: number }
const metadataCache = new Map<string, Cached<Metadata>>();
const keysCache = new Map<string, Cached<JSONWebKeySet>>();
const CACHE_MS = 300_000;
const unavailable = () => new TrialAuthError(503, "trial_auth_unavailable", "Trial sign-in is unavailable. Try again later.");

function httpsUrl(value: unknown): string {
  if (typeof value !== "string") throw unavailable();
  const url = new URL(value);
  if (url.protocol !== "https:" || url.username || url.password || url.hash || url.search) throw unavailable();
  return value;
}
function settings(env: TrialAuthEnv): { issuer: string; clientId: string } {
  try {
    const issuer = httpsUrl(env.TRIAL_OIDC_ISSUER);
    const clientId = env.TRIAL_OIDC_CLIENT_ID;
    if (!clientId || clientId.length > 256 || /\s/.test(clientId)) throw unavailable();
    return { issuer, clientId };
  } catch { throw unavailable(); }
}
const readBounded = (body: BodyInit | null, deadline: number) =>
  readJsonBody(new Request("https://identity.internal/json", { method: "POST", body, duplex: "half" } as RequestInit), 64*1024, deadline);
async function providerJson(url: string, deadline: number): Promise<unknown> {
  if (Date.now() >= deadline) throw unavailable();
  try {
    const response = await fetch(url, { redirect: "manual", signal: AbortSignal.timeout(Math.max(1, Math.min(5000, deadline-Date.now()))) });
    if (!response.ok) throw unavailable();
    return await readBounded(response.body, deadline);
  } catch { throw unavailable(); }
}

// The Cache API shares validated provider documents across isolates in a
// colo, so a cold isolate does not refetch discovery and JWKS. It is optional:
// absent (tests, workers.dev) or failing, the in-memory cache and network
// path behave exactly as before. Only documents that passed validation are
// stored, with the same TTL as the in-memory cache.
const sharedCacheKey = (url: string) => "https://superpaste-oidc-cache.internal/v1?url=" + encodeURIComponent(url);
function sharedCache(): Cache | undefined {
  try { return typeof caches === "undefined" ? undefined : caches.default; } catch { return undefined; }
}
async function sharedGet(url: string, deadline: number): Promise<{ value: unknown; loaded: number } | undefined> {
  const cache = sharedCache();
  if (!cache) return undefined;
  try {
    const hit = await cache.match(sharedCacheKey(url));
    if (!hit) return undefined;
    const loaded = Number(hit.headers.get("X-Loaded-At"));
    if (!Number.isFinite(loaded) || Date.now()-loaded >= CACHE_MS) return undefined;
    return { value: await readBounded(hit.body, deadline), loaded };
  } catch { return undefined; }
}
async function sharedPut(url: string, value: unknown, loaded: number): Promise<void> {
  const cache = sharedCache();
  if (!cache) return;
  try {
    await cache.put(sharedCacheKey(url), new Response(JSON.stringify(value), {
      headers: { "Content-Type": "application/json", "Cache-Control": `max-age=${CACHE_MS/1000}`, "X-Loaded-At": String(loaded) },
    }));
  } catch { /* best effort */ }
}

function validMetadata(value: unknown, issuer: string): value is Metadata {
  try {
    const m = value as Metadata;
    if (!m || m.issuer !== issuer) return false;
    if (m.scopes_supported !== undefined && (!Array.isArray(m.scopes_supported) || !m.scopes_supported.every(s => typeof s === "string"))) return false;
    httpsUrl(m.authorization_endpoint); httpsUrl(m.token_endpoint); httpsUrl(m.jwks_uri);
    return true;
  } catch { return false; }
}
function validKeys(value: unknown): value is JSONWebKeySet {
  const k = value as JSONWebKeySet;
  return !!k && Array.isArray(k.keys) && k.keys.length > 0 && k.keys.length <= 64;
}
async function metadata(env: TrialAuthEnv, deadline: number): Promise<Metadata> {
  const config = settings(env);
  const cached = metadataCache.get(config.issuer);
  if (cached && Date.now()-cached.loaded < CACHE_MS) return cached.value;
  const url = config.issuer.replace(/\/$/, "")+"/.well-known/openid-configuration";
  const shared = await sharedGet(url, deadline);
  if (shared && validMetadata(shared.value, config.issuer)) {
    metadataCache.set(config.issuer, { value: shared.value, loaded: shared.loaded });
    return shared.value;
  }
  const value = await providerJson(url, deadline);
  if (!validMetadata(value, config.issuer)) throw unavailable();
  const loaded = Date.now();
  metadataCache.set(config.issuer, { value, loaded });
  await sharedPut(url, value, loaded);
  return value;
}
async function keys(url: string, deadline: number, refresh = false): Promise<JSONWebKeySet> {
  const fresh = (loaded: number) => Date.now()-loaded < CACHE_MS && (!refresh || Date.now()-loaded < 30_000);
  const cached = keysCache.get(url);
  if (cached && fresh(cached.loaded)) return cached.value;
  const shared = await sharedGet(url, deadline);
  if (shared && fresh(shared.loaded) && validKeys(shared.value)) {
    keysCache.set(url, { value: shared.value, loaded: shared.loaded });
    return shared.value;
  }
  const value = await providerJson(url, deadline);
  if (!validKeys(value)) throw unavailable();
  const loaded = Date.now();
  keysCache.set(url, { value, loaded });
  await sharedPut(url, value, loaded);
  return value;
}

export async function publicTrialAuthConfig(env: TrialAuthEnv, development: boolean, deadline: number) {
  const config = settings(env);
  const provider = await metadata(env, deadline);
  const offline = provider.scopes_supported?.includes("offline_access") === true;
  return {
    issuer: config.issuer, client_id: config.clientId,
    authorization_endpoint: provider.authorization_endpoint, token_endpoint: provider.token_endpoint,
    redirect_uri: development ? "com.superpaste.app.dev:/oauth/callback" : "com.superpaste.app:/oauth/callback",
    scope: "openid email" + (offline ? " offline_access" : ""),
  };
}

export async function verifiedTrialAccount(request: Request, env: TrialAuthEnv, deadline: number, expectedNonce?: string) {
  const authorization = request.headers.get("Authorization");
  if (!authorization || !/^Bearer [A-Za-z0-9_.-]+$/.test(authorization) || authorization.length > 16_384) {
    throw new TrialAuthError(401, "trial_sign_in_required", "Sign in with a verified account to use the free trial.");
  }
  const token = authorization.slice(7);
  const config = settings(env);
  const provider = await metadata(env, deadline);
  let keyset = await keys(provider.jwks_uri, deadline);
  const options = { issuer: config.issuer, audience: config.clientId, algorithms: ["RS256", "ES256"], requiredClaims: ["sub", "iat", "exp", "email", "email_verified"] };
  try {
    let result;
    try { result = await jwtVerify(token, createLocalJWKSet(keyset), options); }
    catch (error) {
      if (!(error instanceof errors.JWKSNoMatchingKey)) throw error;
      keyset = await keys(provider.jwks_uri, deadline, true);
      result = await jwtVerify(token, createLocalJWKSet(keyset), options);
    }
    const claims = result.payload;
    const now = Date.now()/1000;
    if (typeof claims.sub !== "string" || !claims.sub.length || claims.sub.length > 255
      || typeof claims.iat !== "number" || !Number.isFinite(claims.iat) || claims.iat > now+60
      || typeof claims.exp !== "number" || claims.exp <= now
      || (claims.azp !== undefined && claims.azp !== config.clientId)
      || (Array.isArray(claims.aud) && claims.aud.length > 1 && claims.azp !== config.clientId)
      || (expectedNonce !== undefined && claims.nonce !== expectedNonce)) throw new Error("Invalid account claims");
    if (claims.email_verified !== true || typeof claims.email !== "string" || claims.email.length > 320
      || !claims.email.includes("@") || /\s/.test(claims.email)) {
      throw new TrialAuthError(403, "trial_email_unverified", "Verify your email with the sign-in provider, then sign in again.");
    }
    const principal = await sha256Hex(`verified-account-v1\0${config.issuer}\0${claims.sub}`);
    return { principal, email: claims.email, tokenExpiresAt: claims.exp*1000 };
  } catch (error) {
    if (error instanceof TrialAuthError) throw error;
    throw new TrialAuthError(401, "trial_session_invalid", "Your trial sign-in has expired or could not be verified. Sign in again.");
  }
}
