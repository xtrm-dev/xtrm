// GitHub App per-user sign-in for Console v2, served in-process (XTRM-404 shapes, XTRM-1276 host).
//
// Console v1 owned this flow; retiring it (XTRM-1276) left the client's documented fallbacks in
// force, so `POST /api/github/auth/device/start` answered 404 and the Settings and top-bar sign-in
// buttons did nothing. This module serves the contract the client already consumes
// (`src/adapters/github/auth.ts`) with no new wire shapes:
//
//   GET  /auth/status          -> status object (state, auth_source, store, user?, device?, error?)
//   POST /auth/device/start    -> 202 + status (state "pending", device)
//   POST /auth/device/cancel   -> 200 + status (state "signed_out")
//   POST /auth/signout         -> 200 + status (state "signed_out")
//   GET  /auth/installations   -> { install_url, installations }
//   GET  /capabilities?repo=   -> { auth_source, installed, permissions, can }
//
// The browser never receives or stores a token: they live in one file (0600 in a 0700 directory,
// the path Console v1 used, so an existing token carries over) and are only ever read by server
// code. Reads that need a credential prefer the user token and fall back to the shared chain.
//
// Device flow against a GitHub App `client_id`: the app shows a code, the operator enters it at
// github.com/login/device, and this module polls GitHub until the flow settles. Client secret is
// only needed for refresh, and only when the app has expiring tokens enabled.

import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";

export type GithubAuthState = "not_configured" | "signed_out" | "pending" | "signed_in" | "expired" | "error";
export type GithubAuthSource = "user" | "shared" | "none";
export type GithubTokenStore = "keychain" | "file";

export interface GithubAuthUser {
  login: string;
  name: string | null;
  avatar_url: string | null;
}

export interface GithubDeviceChallenge {
  user_code: string;
  verification_uri: string;
  /** Epoch ms inside the service, ISO on the wire. */
  expiresAt: number;
  interval: number;
}

export interface GithubAuthStatus {
  state: GithubAuthState;
  auth_source: GithubAuthSource;
  store: GithubTokenStore;
  user?: GithubAuthUser;
  device?: { user_code: string; verification_uri: string; expires_at: string; interval: number };
  error?: { code: string; message: string };
}

export interface GithubInstallation {
  id: number;
  account: { login: string; avatar_url: string | null; html_url: string | null };
  repository_selection: string;
  permissions: Record<string, string>;
  html_url: string;
}

export interface GithubInstallations {
  install_url: string;
  installations: GithubInstallation[];
}

export interface GithubCapabilities {
  auth_source: GithubAuthSource;
  installed: boolean;
  permissions: Record<string, string>;
  can: { read_pulls: boolean; read_checks: boolean; read_contents: boolean; read_issues: boolean; read_actions: boolean };
}

export interface StoredUserToken {
  access_token: string;
  refresh_token: string | null;
  /** ISO, null when the app has no token expiration. */
  expires_at: string | null;
  refresh_expires_at: string | null;
  obtained_at: string;
  user: GithubAuthUser | null;
}

export interface GithubAuthOptions {
  env?: NodeJS.ProcessEnv;
  fetchImpl?: typeof fetch;
  /**
   * Optional host env file for the two public App identifiers, so a supervised serve and a dev
   * shell do not each have to export them. `XTRM_GITHUB_APP_ENV_FILE` overrides the default;
   * `null` disables the file (hermetic tests). Values already in `env` always win.
   */
  envFile?: string | null;
  /** Token file; defaults to `XTRM_GITHUB_USER_TOKEN_FILE`, then `~/.xtrm/secrets/github-user-token.json`. */
  tokenFile?: string;
  /** Seam for tests; production waits the interval GitHub returned. */
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
  /** Injectable shared-credential probe, so the service reports `shared` only when reads can run. */
  hasSharedToken?: () => Promise<boolean>;
}

const REFRESH_MARGIN_MS = 5 * 60 * 1000;
/** Only two public identifiers are read from the host file; the client secret has its own path. */
const APP_ENV_KEYS = ["XTRM_GITHUB_APP_CLIENT_ID", "XTRM_GITHUB_APP_SLUG"] as const;
const DEFAULT_APP_SLUG = "xtrm-console";
const DEFAULT_OAUTH_BASE = "https://github.com";
const DEFAULT_API_BASE = "https://api.github.com";
const OAUTH_TIMEOUT_MS = 10_000;
const USER_AGENT = "xtrm-console-v2";

export interface GithubAuthService {
  readonly appSlug: string;
  status(): Promise<GithubAuthStatus>;
  startDevice(): Promise<GithubAuthStatus>;
  cancelDevice(): Promise<GithubAuthStatus>;
  signOut(): Promise<GithubAuthStatus>;
  installations(): Promise<GithubInstallations>;
  capabilities(repo: string): Promise<GithubCapabilities | null>;
  /** The token reads should use, refreshed when close to expiry; null when absent. */
  userToken(): Promise<string | null>;
  /** Cancels the pending poll loop; the plugin calls it when the server closes. */
  dispose(): void;
}

interface OauthTokenBody {
  access_token?: string;
  refresh_token?: string;
  expires_in?: number;
  refresh_token_expires_in?: number;
  error?: string;
  error_description?: string;
  interval?: number;
}

/** GitHub's device-code response; a token response and a device-code response share one shape here. */
interface DeviceCodeBody extends OauthTokenBody {
  device_code?: string;
  user_code?: string;
  verification_uri?: string;
}

const defaultSleep = (ms: number): Promise<void> =>
  // Unref'd: a waiting poll must not keep the process alive after the server closes.
  new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    timer.unref?.();
  });

function formBody(params: Record<string, string>): string {
  return new URLSearchParams(params).toString();
}

/** `XTRM_GITHUB_APP_CLIENT_SECRET`, else the file at `XTRM_GITHUB_APP_CLIENT_SECRET_FILE`. */
async function loadClientSecret(env: NodeJS.ProcessEnv): Promise<string | null> {
  const fromEnv = env.XTRM_GITHUB_APP_CLIENT_SECRET?.trim();
  if (fromEnv) return fromEnv;
  const file = env.XTRM_GITHUB_APP_CLIENT_SECRET_FILE ?? join(homedir(), ".secrets", "XTRM_GITHUB_APP_CLIENT_SECRET.txt");
  try {
    const value = (await readFile(file, "utf8")).trim();
    return value || null;
  } catch {
    return null;
  }
}

export function defaultTokenFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.XTRM_GITHUB_USER_TOKEN_FILE ?? join(homedir(), ".xtrm", "secrets", "github-user-token.json");
}

/** The host file a supervised serve reads: `~/.config/xtrm/github-app.env` by default. */
export function defaultAppEnvFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.XTRM_GITHUB_APP_ENV_FILE ?? join(homedir(), ".config", "xtrm", "github-app.env");
}

/** `KEY=VALUE` lines, `#` comments and optional quotes; anything else is ignored, never interpreted. */
export function parseAppEnv(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    const key = line.slice(0, at).trim();
    if (!(APP_ENV_KEYS as readonly string[]).includes(key)) continue;
    const value = line.slice(at + 1).trim().replace(/^["'](.*)["']$/, "$1");
    if (value) out[key] = value;
  }
  return out;
}

function readStore(file: string): Promise<StoredUserToken | null> {
  return readFile(file, "utf8").then(
    (raw) => {
      const parsed = JSON.parse(raw) as StoredUserToken;
      return typeof parsed.access_token === "string" && parsed.access_token ? parsed : null;
    },
    () => null,
  );
}

async function writeStore(file: string, record: StoredUserToken): Promise<void> {
  await mkdir(dirname(file), { recursive: true, mode: 0o700 });
  await writeFile(file, `${JSON.stringify(record, null, 2)}\n`, { mode: 0o600 });
}

export function createGithubAuth(opts: GithubAuthOptions = {}): GithubAuthService {
  const env = opts.env ?? process.env;
  const doFetch = opts.fetchImpl ?? fetch;
  const sleep = opts.sleep ?? defaultSleep;
  const now = opts.now ?? Date.now;
  const tokenFile = opts.tokenFile ?? defaultTokenFile(env);
  const envFile = opts.envFile === undefined ? null : opts.envFile;
  let clientId = env.XTRM_GITHUB_APP_CLIENT_ID?.trim() ?? "";
  let appSlug = env.XTRM_GITHUB_APP_SLUG?.trim() || DEFAULT_APP_SLUG;
  let configLoaded = !(envFile && !clientId);

  /** Read the host file once, at first use; an absent or unreadable file means "not configured". */
  const ensureConfig = async (): Promise<void> => {
    if (configLoaded) return;
    configLoaded = true;
    try {
      const fromFile = parseAppEnv(await readFile(envFile!, "utf8"));
      clientId = clientId || fromFile.XTRM_GITHUB_APP_CLIENT_ID?.trim() || "";
      appSlug = env.XTRM_GITHUB_APP_SLUG?.trim() || fromFile.XTRM_GITHUB_APP_SLUG?.trim() || DEFAULT_APP_SLUG;
    } catch {
      // No host file: sign-in stays not_configured and the read path is unaffected.
    }
  };
  const oauthBase = (env.XTRM_GITHUB_OAUTH_BASE_URL ?? DEFAULT_OAUTH_BASE).replace(/\/+$/, "");
  const apiBase = (env.XTRM_GITHUB_API_BASE_URL ?? DEFAULT_API_BASE).replace(/\/+$/, "");
  const hasSharedToken = opts.hasSharedToken ?? (async () => false);

  let record: StoredUserToken | null = null;
  let loaded = false;
  let pending: (GithubDeviceChallenge & { device_code: string; cancelled: boolean }) | null = null;
  let lastError: { code: string; message: string } | null = null;
  let refreshing: Promise<string | null> | null = null;

  const ensureLoaded = async (): Promise<void> => {
    await ensureConfig();
    if (loaded) return;
    loaded = true;
    record = await readStore(tokenFile);
  };

  const expired = (rec: StoredUserToken): boolean => rec.expires_at !== null && Date.parse(rec.expires_at) <= now();
  const nearExpiry = (rec: StoredUserToken): boolean =>
    rec.expires_at !== null && Date.parse(rec.expires_at) - now() <= REFRESH_MARGIN_MS;

  const sourceOf = async (): Promise<GithubAuthSource> => {
    if (record && !expired(record)) return "user";
    return (await hasSharedToken()) ? "shared" : "none";
  };

  const recordFrom = (body: OauthTokenBody & { access_token: string }, user: GithubAuthUser | null): StoredUserToken => ({
    access_token: body.access_token,
    refresh_token: body.refresh_token ?? record?.refresh_token ?? null,
    expires_at: body.expires_in ? new Date(now() + body.expires_in * 1000).toISOString() : null,
    refresh_expires_at: body.refresh_token_expires_in ? new Date(now() + body.refresh_token_expires_in * 1000).toISOString() : null,
    obtained_at: new Date(now()).toISOString(),
    user,
  });

  /** One exchange with GitHub's OAuth endpoints; returns the parsed body or throws. */
  const oauthPost = async (path: string, params: Record<string, string>): Promise<DeviceCodeBody> => {
    // The secret is optional for device-flow-minted tokens (GitHub docs, refreshing-user-access-tokens)
    // and required for refresh only when the app has expiring tokens enabled; send it for refresh.
    if (params.grant_type === "refresh_token") {
      const secret = await loadClientSecret(env);
      if (secret) params.client_secret = secret;
    }
    const response = await doFetch(`${oauthBase}${path}`, {
      method: "POST",
      headers: { accept: "application/json", "content-type": "application/x-www-form-urlencoded", "user-agent": USER_AGENT },
      body: formBody(params),
      signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
    });
    if (!response.ok) throw new Error(`github oauth ${path} returned ${response.status}`);
    return (await response.json()) as DeviceCodeBody;
  };

  const fetchUser = async (token: string): Promise<GithubAuthUser | null> => {
    try {
      const response = await doFetch(`${apiBase}/user`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as { login?: unknown; name?: unknown; avatar_url?: unknown };
      if (typeof body.login !== "string" || !body.login) return null;
      return { login: body.login, name: typeof body.name === "string" ? body.name : null, avatar_url: typeof body.avatar_url === "string" ? body.avatar_url : null };
    } catch {
      return null;
    }
  };

  const refresh = async (rec: StoredUserToken): Promise<string | null> => {
    if (!rec.refresh_token || !clientId) {
      lastError = { code: "expired", message: "the GitHub user token expired and cannot be refreshed; sign in again" };
      return null;
    }
    if (!refreshing) {
      refreshing = (async () => {
        try {
          const body = await oauthPost("/login/oauth/access_token", {
            client_id: clientId,
            grant_type: "refresh_token",
            refresh_token: rec.refresh_token!,
          });
          if (body.error || !body.access_token) throw new Error(body.error ?? "no_token");
          record = recordFrom(body as OauthTokenBody & { access_token: string }, rec.user);
          await writeStore(tokenFile, record);
          lastError = null;
          return record.access_token;
        } catch {
          lastError = { code: "refresh_failed", message: "the GitHub user token refresh failed; sign in again" };
          return null;
        } finally {
          refreshing = null;
        }
      })();
    }
    return refreshing;
  };

  const userToken = async (): Promise<string | null> => {
    await ensureLoaded();
    if (!record) return null;
    if (!expired(record) && !nearExpiry(record)) return record.access_token;
    return refresh(record);
  };

  const poll = async (flow: GithubDeviceChallenge & { device_code: string; cancelled: boolean }): Promise<void> => {
    let interval = flow.interval;
    while (!flow.cancelled && now() < flow.expiresAt) {
      await sleep(interval * 1000);
      if (flow.cancelled || now() >= flow.expiresAt) break;
      let body: OauthTokenBody;
      try {
        body = await oauthPost("/login/oauth/access_token", {
          client_id: clientId,
          device_code: flow.device_code,
          grant_type: "urn:ietf:params:oauth:grant-type:device_code",
        });
      } catch {
        lastError = { code: "network_error", message: "the device flow poll failed" };
        break;
      }
      if (body.error === "authorization_pending") continue;
      if (body.error === "slow_down") {
        // GitHub's rule: never poll faster than the interval it returned.
        interval = Math.max(interval + 5, body.interval ?? interval + 5);
        continue;
      }
      if (body.error === "expired_token" || body.error === "access_denied") {
        lastError = {
          code: body.error,
          message: body.error === "expired_token" ? "the device code expired before it was authorized" : "authorization was denied",
        };
        break;
      }
      if (body.access_token) {
        // The user may be signed in on a network where /user is slow; identity is optional and is
        // refreshed by the next status read that needs it, so a failed fetch must not lose the token.
        record = recordFrom(body as OauthTokenBody & { access_token: string }, await fetchUser(body.access_token));
        await writeStore(tokenFile, record);
        lastError = null;
        break;
      }
    }
    if (pending === flow) pending = null;
  };

  const status = async (): Promise<GithubAuthStatus> => {
    await ensureLoaded();
    await ensureConfig();
    if (record && (expired(record) || nearExpiry(record))) await userToken();
    const base: GithubAuthStatus = { state: "signed_out", auth_source: await sourceOf(), store: "file" };
    if (!clientId) return { ...base, state: "not_configured" };
    if (pending && pending.expiresAt > now() && !pending.cancelled) {
      return {
        ...base,
        state: "pending",
        device: {
          user_code: pending.user_code,
          verification_uri: pending.verification_uri,
          expires_at: new Date(pending.expiresAt).toISOString(),
          interval: pending.interval,
        },
      };
    }
    if (record && !expired(record)) return { ...base, state: "signed_in", user: record.user ?? undefined };
    if (record && expired(record)) return { ...base, state: "expired", user: record.user ?? undefined, ...(lastError ? { error: lastError } : {}) };
    if (lastError) return { ...base, state: "error", error: lastError };
    return base;
  };

  const startDevice = async (): Promise<GithubAuthStatus> => {
    await ensureLoaded();
    await ensureConfig();
    if (!clientId) {
      lastError = { code: "not_configured", message: "XTRM_GITHUB_APP_CLIENT_ID is not set" };
      return status();
    }
    if (pending && pending.expiresAt > now() && !pending.cancelled) return status();
    let body: DeviceCodeBody;
    try {
      body = await oauthPost("/login/device/code", { client_id: clientId });
    } catch {
      lastError = { code: "network_error", message: "the device flow could not start; GitHub was unreachable" };
      return status();
    }
    // An app without device flow enabled answers 200 with `{ error, error_description }`.
    if (body.error) {
      lastError = { code: body.error, message: body.error_description ?? "GitHub refused the device-code request" };
      return { ...(await status()), state: "error" };
    }
    if (typeof body.device_code !== "string" || typeof body.user_code !== "string") {
      lastError = { code: "bad_response", message: "GitHub returned an unexpected device-code body" };
      return { ...(await status()), state: "error" };
    }
    const flow = {
      device_code: body.device_code,
      user_code: body.user_code,
      verification_uri: typeof body.verification_uri === "string" ? body.verification_uri : "https://github.com/login/device",
      expiresAt: now() + (typeof body.expires_in === "number" ? body.expires_in : 900) * 1000,
      // GitHub requires at least 5 s between token polls.
      interval: Math.max(5, typeof body.interval === "number" ? body.interval : 5),
      cancelled: false,
    };
    pending = flow;
    lastError = null;
    void poll(flow).catch(() => undefined);
    return status();
  };

  const cancelDevice = async (): Promise<GithubAuthStatus> => {
    if (pending) pending.cancelled = true;
    pending = null;
    lastError = null;
    return status();
  };

  const signOut = async (): Promise<GithubAuthStatus> => {
    if (pending) pending.cancelled = true;
    pending = null;
    await ensureLoaded();
    await rm(tokenFile, { force: true });
    record = null;
    lastError = null;
    return status();
  };

  const installUrl = (): string => `https://github.com/apps/${appSlug}/installations/new`;

  /** The installations read, or null when it failed (which is not the same as "none installed"). */
  const readInstallations = async (): Promise<GithubInstallations | null> => {
    const token = await userToken();
    if (!token) return { install_url: installUrl(), installations: [] };
    try {
      const response = await doFetch(`${apiBase}/user/installations`, {
        headers: { authorization: `Bearer ${token}`, accept: "application/vnd.github+json", "user-agent": USER_AGENT },
        signal: AbortSignal.timeout(OAUTH_TIMEOUT_MS),
      });
      if (!response.ok) return null;
      const body = (await response.json()) as {
        installations?: Array<{
          id?: unknown;
          app_slug?: unknown;
          account?: { login?: unknown; avatar_url?: unknown; html_url?: unknown };
          repository_selection?: unknown;
          permissions?: unknown;
          html_url?: unknown;
        }>;
      };
      const rows = (body.installations ?? []).filter((row) => row.app_slug === undefined || row.app_slug === appSlug);
      return {
        install_url: installUrl(),
        installations: rows
          .filter((row): row is typeof row & { id: number } => typeof row.id === "number")
          .map((row) => ({
            id: row.id,
            account: {
              login: typeof row.account?.login === "string" ? row.account.login : "unknown",
              avatar_url: typeof row.account?.avatar_url === "string" ? row.account.avatar_url : null,
              html_url: typeof row.account?.html_url === "string" ? row.account.html_url : null,
            },
            repository_selection: typeof row.repository_selection === "string" ? row.repository_selection : "unknown",
            permissions: (row.permissions && typeof row.permissions === "object" ? row.permissions : {}) as Record<string, string>,
            html_url: typeof row.html_url === "string" ? row.html_url : `https://github.com/settings/installations/${row.id}`,
          })),
      };
    } catch {
      return null;
    }
  };

  const installations = async (): Promise<GithubInstallations> =>
    (await readInstallations()) ?? { install_url: installUrl(), installations: [] };

  const canFrom = (permissions: Record<string, string>): GithubCapabilities["can"] => {
    const read = (key: string): boolean => permissions[key] === "read" || permissions[key] === "write";
    return {
      read_pulls: read("pull_requests"),
      read_checks: read("checks") || read("statuses"),
      read_contents: read("contents"),
      read_issues: read("issues"),
      read_actions: read("actions"),
    };
  };

  /** The client degrades a 404 to "installed, full reads"; answering the real shape is better when
   * a user token exists, and `null` keeps the client's fallback when it does not. */
  const capabilities = async (repo: string): Promise<GithubCapabilities | null> => {
    if (!(await userToken())) return null;
    const found = await readInstallations();
    // An unreadable installations list is not "not installed": keep the client's installed fallback
    // rather than showing an Install callout that is only an outage.
    if (!found) return null;
    const owner = repo.split("/")[0]?.toLowerCase() ?? "";
    const match = found.installations.find((row) => row.account.login.toLowerCase() === owner);
    return {
      auth_source: "user",
      installed: Boolean(match),
      permissions: match?.permissions ?? {},
      can: canFrom(match?.permissions ?? {}),
    };
  };

  return {
    appSlug,
    status,
    startDevice,
    cancelDevice,
    signOut,
    installations,
    capabilities,
    userToken,
    dispose() {
      if (pending) pending.cancelled = true;
      pending = null;
    },
  };
}
