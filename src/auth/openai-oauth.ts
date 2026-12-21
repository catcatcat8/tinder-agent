/**
 * "Sign in with ChatGPT" (ChatGPT plan usage) — official OAuth flow, per
 * https://developers.openai.com/siwc/token-sharing-open-source
 *
 * - Authorization code + PKCE (S256), loopback callback on 127.0.0.1.
 * - First sign-in uses client_id=dynamic_agent_client; the callback returns the issued client_id,
 *   which we keep and reuse.
 * - Tokens are stored in a 0600 file under ~/.tinder-agent/secrets and never logged.
 * - Refreshes go through a file lock because refresh tokens rotate.
 */
import { createServer, type Server } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { join } from "node:path";
import { unlink } from "node:fs/promises";
import { createRemoteJWKSet, jwtVerify } from "jose";
import { ensureDirs, secretsDir } from "../config/paths.ts";
import { readJson, withFileLock, writeJsonSecure } from "../config/secure-file.ts";

const ISSUER = "https://auth.openai.com";
const AUTHORIZE_URL = `${ISSUER}/api/accounts/authorize`;
const TOKEN_URL = `${ISSUER}/api/accounts/oauth/token`;
const RESOURCE = "https://api.openai.com/v1";
const SCOPES = "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";
const REQUIRED_SCOPE = "chatgpt.tokens.use.direct";
const AGENT_NAME = "tinder-agent";
const CALLBACK_PATH = "/auth/callback";
const DEFAULT_PORT = 1455;
/** Refresh when less than this much lifetime is left. */
const REFRESH_MARGIN_MS = 5 * 60_000;

const registrationPath = () => join(secretsDir, "openai-registration.json");
const credentialsPath = () => join(secretsDir, "openai-credentials.json");
const lockPath = () => join(secretsDir, "openai-refresh.lock");

/** Survives logout: host identity and the issued client id for this account. */
export interface Registration {
  ext_agent_host_id: string;
  client_id?: string;
  subject?: string;
  email?: string;
}

export interface Credentials {
  email?: string;
  issuer: string;
  subject: string;
  client_id: string;
  ext_agent_host_id: string;
  id_token: string;
  access_token: string;
  refresh_token: string;
  token_type: string;
  expires_in: number;
  /** Unix ms when the access token expires (computed locally). */
  expires_at: number;
  /** Unix ms, if the server told us not to refresh earlier. */
  earliest_refresh_at?: number;
  scopes: string[];
  saved_at: string;
}

interface TokenResponse {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type: string;
  expires_in: number;
  scope?: string;
  earliest_refresh_at?: number | string;
}

export class OAuthError extends Error {
  readonly code: string;
  readonly status: number | undefined;
  constructor(code: string, message: string, status?: number) {
    super(message);
    this.code = code;
    this.status = status;
  }
  /** These mean the refresh token is no longer usable: the user must sign in again. */
  get needsReauth(): boolean {
    return ["invalid_grant", "refresh_token_expired", "refresh_token_reused", "refresh_token_invalidated"].includes(
      this.code,
    );
  }
}

// ---------- small helpers ----------

const b64url = (buf: Buffer) => buf.toString("base64url");
const randomToken = () => b64url(randomBytes(32));

function parseEarliestRefresh(v: number | string | undefined): number | undefined {
  if (v === undefined || v === null) return undefined;
  if (typeof v === "number") return v < 1e12 ? v * 1000 : v; // seconds or ms
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : t;
}

async function loadRegistration(): Promise<Registration> {
  await ensureDirs();
  const existing = await readJson<Registration>(registrationPath());
  if (existing?.ext_agent_host_id) return existing;
  const reg: Registration = { ext_agent_host_id: `urn:uuid:${randomUUID()}` };
  await writeJsonSecure(registrationPath(), reg);
  return reg;
}

export async function loadCredentials(): Promise<Credentials | null> {
  return readJson<Credentials>(credentialsPath());
}

let discovery: Promise<{ jwks_uri: string; revocation_endpoint?: string }> | undefined;
function getDiscovery() {
  discovery ??= fetch(`${ISSUER}/.well-known/openid-configuration`).then(async (r) => {
    if (!r.ok) throw new Error(`OIDC discovery failed: HTTP ${r.status}`);
    return (await r.json()) as { jwks_uri: string; revocation_endpoint?: string };
  });
  return discovery;
}

async function verifyIdToken(idToken: string, clientId: string, nonce?: string) {
  const { jwks_uri } = await getDiscovery();
  const jwks = createRemoteJWKSet(new URL(jwks_uri));
  const { payload } = await jwtVerify(idToken, jwks, { issuer: ISSUER, audience: clientId });
  if (nonce !== undefined && payload.nonce !== nonce) throw new Error("ID token nonce mismatch");
  if (!payload.sub) throw new Error("ID token has no sub");
  return { sub: payload.sub, email: typeof payload.email === "string" ? payload.email : undefined };
}

async function postToken(params: Record<string, string>): Promise<TokenResponse> {
  const res = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", Accept: "application/json" },
    body: new URLSearchParams(params),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try {
    body = JSON.parse(text);
  } catch {
    /* non-JSON error body */
  }
  if (!res.ok) {
    const code = String(body.error ?? `http_${res.status}`);
    const desc = String(body.error_description ?? "");
    throw new OAuthError(code, `Token endpoint error: ${code}${desc ? ` — ${desc}` : ""}`, res.status);
  }
  return body as unknown as TokenResponse;
}

function grantedScopes(tok: TokenResponse, fallback: string[] = []): string[] {
  return tok.scope ? tok.scope.split(/\s+/).filter(Boolean) : fallback;
}

// ---------- login ----------

export interface LoginOptions {
  port?: number;
  /** Called with the URL the user must open in a browser. */
  onAuthorizeUrl: (url: string) => void;
  timeoutMs?: number;
}

export async function login(opts: LoginOptions): Promise<Credentials> {
  const reg = await loadRegistration();
  const prev = await loadCredentials();
  const port = opts.port ?? DEFAULT_PORT;
  const redirectUri = `http://127.0.0.1:${port}${CALLBACK_PATH}`;

  const state = randomToken();
  const nonce = randomToken();
  const verifier = randomToken();
  const challenge = b64url(createHash("sha256").update(verifier).digest());

  const isNewRegistration = !reg.client_id;
  const q = new URLSearchParams({
    client_id: reg.client_id ?? "dynamic_agent_client",
    ext_agent_host_id: reg.ext_agent_host_id,
    response_type: "code",
    redirect_uri: redirectUri,
    scope: SCOPES,
    resource: RESOURCE,
    state,
    nonce,
    code_challenge_method: "S256",
    code_challenge: challenge,
  });
  if (isNewRegistration) q.set("agent_name_hint", AGENT_NAME);
  else if (prev?.id_token) q.set("id_token_hint", prev.id_token);
  else if (reg.email) q.set("login_hint", reg.email);
  const authorizeUrl = `${AUTHORIZE_URL}?${q}`;

  // Start the listener before showing the URL.
  const callback = await new Promise<{ params: URLSearchParams; server: Server }>((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
      if (url.pathname !== CALLBACK_PATH) {
        res.writeHead(404).end();
        return;
      }
      if (url.searchParams.get("state") !== state) {
        // Not our attempt (stale tab, stray request): ignore and keep waiting.
        res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" }).end("State mismatch — ignored.");
        return;
      }
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end("tinder-agent: sign-in received. You can close this tab and return to the terminal.");
      resolve({ params: url.searchParams, server });
    });
    server.on("error", reject);
    server.listen(port, "127.0.0.1", () => opts.onAuthorizeUrl(authorizeUrl));
    setTimeout(() => {
      server.close();
      reject(new Error("Sign-in timed out"));
    }, opts.timeoutMs ?? 10 * 60_000).unref();
  });
  callback.server.close();
  const p = callback.params;

  if (p.get("state") !== state) throw new Error("OAuth state mismatch — ignoring callback");
  const err = p.get("error");
  if (err) {
    throw new OAuthError(err, `Authorization failed: ${err}${p.get("error_description") ? ` — ${p.get("error_description")}` : ""}`);
  }
  const code = p.get("code");
  if (!code) throw new Error("Callback has no code");

  const returnedClientId = p.get("client_id") ?? undefined;
  let clientId: string;
  if (isNewRegistration) {
    if (!returnedClientId || returnedClientId === "dynamic_agent_client") {
      throw new Error("New registration callback did not return an issued client_id");
    }
    clientId = returnedClientId;
  } else {
    clientId = reg.client_id!;
    if (returnedClientId && returnedClientId !== clientId) {
      throw new Error("Callback client_id differs from the saved registration — refusing");
    }
  }

  const tok = await postToken({
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    code_verifier: verifier,
    redirect_uri: redirectUri,
    resource: RESOURCE,
  });
  if (!tok.id_token || !tok.refresh_token) throw new Error("Token response lacks id_token or refresh_token");

  const identity = await verifyIdToken(tok.id_token, clientId, nonce);
  if (reg.subject && reg.subject !== identity.sub) {
    throw new Error("Signed in as a different ChatGPT account than the saved registration — refusing to overwrite");
  }
  const scopes = grantedScopes(tok);
  if (!scopes.includes(REQUIRED_SCOPE)) {
    throw new OAuthError(
      "scope_not_granted",
      `ChatGPT plan usage (${REQUIRED_SCOPE}) was not granted. Granted: ${scopes.join(" ") || "(none)"}`,
    );
  }

  await writeJsonSecure(registrationPath(), {
    ...reg,
    client_id: clientId,
    subject: identity.sub,
    email: identity.email,
  } satisfies Registration);

  const creds = toCredentials(tok, {
    clientId,
    hostId: reg.ext_agent_host_id,
    subject: identity.sub,
    email: identity.email,
    idToken: tok.id_token,
    refreshToken: tok.refresh_token,
    scopes,
  });
  await writeJsonSecure(credentialsPath(), creds);
  return creds;
}

function toCredentials(
  tok: TokenResponse,
  x: {
    clientId: string;
    hostId: string;
    subject: string;
    email?: string;
    idToken: string;
    refreshToken: string;
    scopes: string[];
  },
): Credentials {
  return {
    email: x.email,
    issuer: ISSUER,
    subject: x.subject,
    client_id: x.clientId,
    ext_agent_host_id: x.hostId,
    id_token: x.idToken,
    access_token: tok.access_token,
    refresh_token: x.refreshToken,
    token_type: tok.token_type,
    expires_in: tok.expires_in,
    expires_at: Date.now() + tok.expires_in * 1000,
    earliest_refresh_at: parseEarliestRefresh(tok.earliest_refresh_at),
    scopes: x.scopes,
    saved_at: new Date().toISOString(),
  };
}

// ---------- refresh / access ----------

/** Refresh unconditionally (still serialized across processes). */
export async function refresh(): Promise<Credentials> {
  return withFileLock(lockPath(), async () => {
    const cur = await loadCredentials();
    if (!cur) throw new OAuthError("not_signed_in", "Not signed in. Run: npm run auth:openai -- login");
    return doRefresh(cur);
  });
}

async function doRefresh(cur: Credentials): Promise<Credentials> {
  const tok = await postToken({
    grant_type: "refresh_token",
    client_id: cur.client_id,
    refresh_token: cur.refresh_token,
    resource: RESOURCE,
  });
  let { subject, email, id_token } = cur;
  if (tok.id_token) {
    const identity = await verifyIdToken(tok.id_token, cur.client_id);
    if (identity.sub !== cur.subject) throw new Error("Refresh returned a different account — refusing");
    id_token = tok.id_token;
    email = identity.email ?? email;
  }
  const next = toCredentials(tok, {
    clientId: cur.client_id,
    hostId: cur.ext_agent_host_id,
    subject,
    email,
    idToken: id_token,
    refreshToken: tok.refresh_token ?? cur.refresh_token,
    scopes: grantedScopes(tok, cur.scopes),
  });
  await writeJsonSecure(credentialsPath(), next);
  return next;
}

function needsRefresh(c: Credentials): boolean {
  const now = Date.now();
  if (c.expires_at - now > REFRESH_MARGIN_MS) return false;
  // If the server set a floor and the token is still valid, wait for it.
  if (c.earliest_refresh_at && now < c.earliest_refresh_at && c.expires_at > now) return false;
  return true;
}

/** A valid access token, refreshing if it is near expiry. */
export async function getAccessToken(): Promise<string> {
  const cur = await loadCredentials();
  if (!cur) throw new OAuthError("not_signed_in", "Not signed in. Run: npm run auth:openai -- login");
  if (!needsRefresh(cur)) return cur.access_token;
  const fresh = await withFileLock(lockPath(), async () => {
    // Another process may have refreshed while we waited for the lock.
    const latest = (await loadCredentials()) ?? cur;
    return needsRefresh(latest) ? doRefresh(latest) : latest;
  });
  return fresh.access_token;
}

// ---------- logout ----------

/** Revoke the refresh token and delete local tokens. The registration (host id, client id) is kept. */
export async function logout(): Promise<{ revoked: boolean }> {
  const cur = await loadCredentials();
  if (!cur) return { revoked: false };
  let revoked = false;
  try {
    const { revocation_endpoint } = await getDiscovery();
    if (revocation_endpoint) {
      const res = await fetch(revocation_endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          token: cur.refresh_token,
          token_type_hint: "refresh_token",
          client_id: cur.client_id,
        }),
      });
      revoked = res.ok;
    }
  } finally {
    await unlink(credentialsPath()).catch(() => {});
  }
  return { revoked };
}
