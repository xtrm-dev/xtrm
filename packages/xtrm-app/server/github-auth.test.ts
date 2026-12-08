// @vitest-environment node
import { mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { createGithubAuth, defaultTokenFile, parseAppEnv, type GithubAuthStatus, type StoredUserToken } from "./github-auth.ts";

// The device flow is served in-process since Console v1 retired (XTRM-1276). These tests answer it
// from a fake GitHub, and assert the XTRM-404 shapes the client already consumes
// (`src/adapters/github/auth.ts`), the token file's permissions, and that no token ever reaches a
// status payload.

const CLIENT_ID = "Iv23liTESTCLIENT";
const OAUTH = "https://github.test";
const API = "https://api.github.test";

type Reply = (url: URL, init?: RequestInit) => { status: number; body: unknown } | undefined;

interface Fake {
  fetchImpl: typeof fetch;
  calls: Array<{ url: string; body: string | null }>;
}

function fakeGithub(reply: Reply): Fake {
  const calls: Array<{ url: string; body: string | null }> = [];
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({ url: url.pathname + url.search, body: typeof init?.body === "string" ? init.body : null });
    const answer = reply(url, init) ?? { status: 404, body: { message: "Not Found" } };
    return { status: answer.status, ok: answer.status >= 200 && answer.status < 300, json: async () => answer.body } as unknown as Response;
  }) as unknown as typeof fetch;
  return { fetchImpl, calls };
}

const deviceReply: Reply = (url) => {
  if (url.pathname === "/login/device/code") {
    return { status: 200, body: { device_code: "dev_code_secret", user_code: "WDJC-8F39", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 } };
  }
  if (url.pathname === "/login/oauth/access_token") {
    return { status: 200, body: { access_token: "ghu_test_token", token_type: "bearer", scope: "", expires_in: 28800, refresh_token: "ghr_test_refresh", refresh_token_expires_in: 15897600 } };
  }
  if (url.pathname === "/user") return { status: 200, body: { login: "Jaggerxtrm", name: "Jagger Gordon", avatar_url: "https://avatars.test/u/1" } };
  return undefined;
};

function tempTokenFile(): string {
  return join(mkdtempSync(join(tmpdir(), "github-auth-")), "secrets", "github-user-token.json");
}

interface Harness {
  auth: ReturnType<typeof createGithubAuth>;
  calls: Fake["calls"];
  tokenFile: string;
  /** Resolves one armed poll wait; false when the loop is not waiting. */
  release: () => boolean;
}

function harness(opts: { reply?: Reply; env?: NodeJS.ProcessEnv; shared?: boolean; tokenFile?: string } = {}): Harness {
  const tokenFile = opts.tokenFile ?? tempTokenFile();
  const fake = fakeGithub(opts.reply ?? deviceReply);
  // The poll loop's waits are gated: a test decides when the next GitHub poll happens, so a cancel
  // and a poll cannot race, and no real interval has to elapse.
  const waiting: Array<() => void> = [];
  const auth = createGithubAuth({
    env: { XTRM_GITHUB_APP_CLIENT_ID: CLIENT_ID, XTRM_GITHUB_OAUTH_BASE_URL: OAUTH, XTRM_GITHUB_API_BASE_URL: API, ...opts.env },
    fetchImpl: fake.fetchImpl,
    tokenFile,
    envFile: null,
    sleep: () => new Promise<void>((resolve) => waiting.push(resolve)),
    hasSharedToken: async () => opts.shared ?? false,
  });
  const release = (): boolean => {
    const next = waiting.shift();
    if (!next) return false;
    next();
    return true;
  };
  return { auth, calls: fake.calls, tokenFile, release };
}

/** Release the gated polls until the flow leaves `pending` (or stops waiting). */
async function settle(harness: Harness): Promise<GithubAuthStatus> {
  let status = await harness.auth.status();
  for (let i = 0; i < 200 && status.state === "pending"; i += 1) {
    while (harness.release()) await new Promise((resolve) => setTimeout(resolve, 5));
    if (status.state === "pending") await new Promise((resolve) => setTimeout(resolve, 5));
    status = await harness.auth.status();
  }
  return status;
}

describe("github sign-in status states", () => {
  it("reports not_configured when the app client id is absent", async () => {
    const tokenFile = tempTokenFile();
    const auth = createGithubAuth({ env: {}, envFile: null, fetchImpl: fakeGithub(() => undefined).fetchImpl, tokenFile, hasSharedToken: async () => false });
    const status = await auth.status();
    expect(status.state).toBe("not_configured");
    expect(status.auth_source).toBe("none");
    expect(status.store).toBe("file");
  });

  it("reports not_configured with the shared read path when the shared token exists", async () => {
    const auth = createGithubAuth({ env: {}, envFile: null, fetchImpl: fakeGithub(() => undefined).fetchImpl, tokenFile: tempTokenFile(), hasSharedToken: async () => true });
    expect(await auth.status()).toMatchObject({ state: "not_configured", auth_source: "shared" });
  });

  it("reports signed_out through the shared chain when no user token exists", async () => {
    const h = harness({ shared: true });
    const { auth } = h;
    const status = await auth.status();
    expect(status).toMatchObject({ state: "signed_out", auth_source: "shared", store: "file" });
    expect(status.user).toBeUndefined();
  });

  it("starts a device flow, settles it on GitHub's token, and stores the record as 0600", async () => {
    const h = harness();
    const { auth, tokenFile, calls } = h;
    const started = await auth.startDevice();
    expect(started.state).toBe("pending");
    expect(started.device).toMatchObject({ user_code: "WDJC-8F39", verification_uri: "https://github.com/login/device", interval: 5 });
    // The device_code is a secret the browser must never see.
    expect(JSON.stringify(started)).not.toContain("dev_code_secret");

    const settled = await settle(h);
    expect(settled.state).toBe("signed_in");
    expect(settled.auth_source).toBe("user");
    expect(settled.user).toEqual({ login: "Jaggerxtrm", name: "Jagger Gordon", avatar_url: "https://avatars.test/u/1" });

    const record = JSON.parse(readFileSync(tokenFile, "utf8")) as StoredUserToken;
    expect(record.access_token).toBe("ghu_test_token");
    expect(record.refresh_token).toBe("ghr_test_refresh");
    expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
    expect(calls.some((call) => call.url === "/login/device/code")).toBe(true);
  });

  it("never puts the access token in a status payload", async () => {
    const h = harness();
    const { auth } = h;
    await auth.startDevice();
    const status = await settle(h);
    expect(JSON.stringify(status)).not.toContain("ghu_test_token");
  });

  it("answers signed_out after a cancel, and keeps no pending flow", async () => {
    const h = harness({ shared: true });
    const { auth } = h;
    await auth.startDevice();
    const cancelled = await auth.cancelDevice();
    expect(cancelled.state).toBe("signed_out");
    expect(cancelled.device).toBeUndefined();
    expect((await auth.status()).state).toBe("signed_out");
  });

  it("surfaces authorization_pending as pending and a denial as an error", async () => {
    const h = harness({
      reply: (url) => {
        if (url.pathname === "/login/device/code") return { status: 200, body: { device_code: "d", user_code: "AAAA-1111", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 } };
        if (url.pathname === "/login/oauth/access_token") return { status: 200, body: { error: "access_denied" } };
        return undefined;
      },
    });
    const { auth } = h;
    await auth.startDevice();
    const settled = await settle(h);
    expect(settled.state).toBe("error");
    expect(settled.error).toMatchObject({ code: "access_denied" });
  });

  it("signs out by deleting the token file", async () => {
    const h = harness();
    const { auth, tokenFile } = h;
    await auth.startDevice();
    expect((await settle(h)).state).toBe("signed_in");
    const out = await auth.signOut();
    expect(out.state).toBe("signed_out");
    expect(() => readFileSync(tokenFile, "utf8")).toThrow();
    expect(await auth.userToken()).toBeNull();
  });

  it("migrates a record written by Console v1 in the same file", async () => {
    const tokenFile = tempTokenFile();
    mkdirSync(join(tokenFile, ".."), { recursive: true });
    writeFileSync(tokenFile, JSON.stringify({ access_token: "ghu_old", refresh_token: null, expires_at: null, refresh_expires_at: null, obtained_at: new Date().toISOString(), user: { login: "Jaggerxtrm", name: null, avatar_url: null } }));
    const { auth } = harness({ tokenFile });
    const status = await auth.status();
    expect(status.state).toBe("signed_in");
    expect(status.user?.login).toBe("Jaggerxtrm");
  });
});

describe("expiry and refresh", () => {
  const expiredRecord = (expiresAt: string): StoredUserToken => ({
    access_token: "ghu_expired",
    refresh_token: "ghr_refresh",
    expires_at: expiresAt,
    refresh_expires_at: null,
    obtained_at: new Date(Date.now() - 60_000).toISOString(),
    user: { login: "Jaggerxtrm", name: null, avatar_url: null },
  });

  function seed(record: StoredUserToken): string {
    const tokenFile = tempTokenFile();
    mkdirSync(join(tokenFile, ".."), { recursive: true });
    writeFileSync(tokenFile, JSON.stringify(record));
    return tokenFile;
  }

  it("refreshes an expired token and reports signed_in again", async () => {
    const tokenFile = seed(expiredRecord(new Date(Date.now() - 1000).toISOString()));
    const h = harness({
      tokenFile,
      env: { XTRM_GITHUB_APP_CLIENT_SECRET: "test-secret" },
      reply: (url) => {
        if (url.pathname === "/login/oauth/access_token") return { status: 200, body: { access_token: "ghu_fresh", expires_in: 28800, refresh_token: "ghr_next" } };
        return undefined;
      },
    });
    const { auth } = h;
    const status = await auth.status();
    expect(status.state).toBe("signed_in");
    expect(await auth.userToken()).toBe("ghu_fresh");
    expect((JSON.parse(readFileSync(tokenFile, "utf8")) as StoredUserToken).refresh_token).toBe("ghr_next");
  });

  it("reports expired with a refresh_failed error when the refresh is refused", async () => {
    const tokenFile = seed(expiredRecord(new Date(Date.now() - 1000).toISOString()));
    const h = harness({
      tokenFile,
      reply: (url) => (url.pathname === "/login/oauth/access_token" ? { status: 200, body: { error: "bad_refresh_token" } } : undefined),
    });
    const { auth } = h;
    const status = await auth.status();
    expect(status.state).toBe("expired");
    expect(status.error).toMatchObject({ code: "refresh_failed" });
    expect(await auth.userToken()).toBeNull();
  });
});

describe("installations and capabilities", () => {
  const installsReply: Reply = (url) => {
    if (url.pathname === "/user/installations") {
      return {
        status: 200,
        body: {
          installations: [
            {
              id: 7,
              app_slug: "xtrm-console",
              account: { login: "xtrm-dev", avatar_url: null, html_url: "https://github.com/xtrm-dev" },
              repository_selection: "selected",
              permissions: { pull_requests: "read", issues: "read", contents: "read", checks: "read", actions: "read", metadata: "read" },
              html_url: "https://github.com/organizations/xtrm-dev/settings/installations/7",
            },
            { id: 8, app_slug: "someone-else", account: { login: "other" }, permissions: {} },
          ],
        },
      };
    }
    return undefined;
  };

  async function signedIn(reply: Reply) {
    const h = harness({
      reply: (url, init) => {
        if (url.pathname === "/login/device/code") return { status: 200, body: { device_code: "d", user_code: "AAAA-1111", verification_uri: "https://github.com/login/device", expires_in: 900, interval: 5 } };
        if (url.pathname === "/login/oauth/access_token") return { status: 200, body: { access_token: "ghu_test_token", expires_in: 28800 } };
        if (url.pathname === "/user") return { status: 200, body: { login: "Jaggerxtrm" } };
        return reply(url, init);
      },
    });
    const { auth } = h;
    await auth.startDevice();
    expect((await settle(h)).state).toBe("signed_in");
    return auth;
  }

  it("lists only this app's installations", async () => {
    const auth = await signedIn(installsReply);
    const result = await auth.installations();
    expect(result.install_url).toBe("https://github.com/apps/xtrm-console/installations/new");
    expect(result.installations.map((row) => row.id)).toEqual([7]);
    expect(result.installations[0]?.account.login).toBe("xtrm-dev");
  });

  it("reports installed capabilities for the owner and not for an unrelated owner", async () => {
    const auth = await signedIn(installsReply);
    expect(await auth.capabilities("xtrm-dev/xtrm")).toMatchObject({ auth_source: "user", installed: true, can: { read_pulls: true, read_actions: true } });
    expect(await auth.capabilities("someone-else/repo")).toMatchObject({ installed: false, can: { read_pulls: false } });
  });

  it("does not call an unreadable installations list 'not installed'", async () => {
    const auth = await signedIn(() => ({ status: 502, body: { message: "bad gateway" } }));
    // Client fallback (installed, full reads) rather than a misleading Install callout.
    expect(await auth.capabilities("xtrm-dev/xtrm")).toBeNull();
    expect(await auth.installations()).toEqual({ install_url: "https://github.com/apps/xtrm-console/installations/new", installations: [] });
  });

  it("keeps the client's 404 fallback when nobody is signed in", async () => {
    const h = harness({ shared: true });
    const { auth } = h;
    expect(await auth.capabilities("xtrm-dev/xtrm")).toBeNull();
    expect(await auth.installations()).toEqual({ install_url: "https://github.com/apps/xtrm-console/installations/new", installations: [] });
  });

  it("names the token file under ~/.xtrm/secrets by default", () => {
    expect(defaultTokenFile({})).toMatch(/\.xtrm\/secrets\/github-user-token\.json$/);
    expect(defaultTokenFile({ XTRM_GITHUB_USER_TOKEN_FILE: "/tmp/x.json" })).toBe("/tmp/x.json");
  });

  describe("host App config", () => {
    it("parses only the two public identifiers, ignoring comments and quoting", () => {
      expect(
        parseAppEnv("# xtrm-console\nXTRM_GITHUB_APP_CLIENT_ID=Iv23liTEST\nXTRM_GITHUB_APP_SLUG=\"xtrm-console\"\nSOMETHING_SECRET=nope\nmalformed line\n"),
      ).toEqual({ XTRM_GITHUB_APP_CLIENT_ID: "Iv23liTEST", XTRM_GITHUB_APP_SLUG: "xtrm-console" });
    });

    it("reads the client id from the host file when the environment does not set it", async () => {
      const dir = mkdtempSync(join(tmpdir(), "github-app-env-"));
      const envFile = join(dir, "github-app.env");
      writeFileSync(envFile, "XTRM_GITHUB_APP_CLIENT_ID=Iv23liFROMFILE\nXTRM_GITHUB_APP_SLUG=xtrm-console\n");
      const auth = createGithubAuth({ env: {}, envFile, fetchImpl: fakeGithub(() => undefined).fetchImpl, tokenFile: tempTokenFile(), hasSharedToken: async () => false });
      // Configured: the flow starts (GitHub itself is unreachable in this fake, so it reports the
      // failure rather than not_configured, which is what "the client id was found" means here).
      const started = await auth.startDevice();
      expect(started.state).not.toBe("not_configured");
      expect(started.error?.code).toBe("network_error");
    });

    it("keeps not_configured when the host file is absent", async () => {
      const auth = createGithubAuth({ env: {}, envFile: join(tmpdir(), "definitely-absent", "github-app.env"), fetchImpl: fakeGithub(() => undefined).fetchImpl, tokenFile: tempTokenFile(), hasSharedToken: async () => false });
      expect((await auth.status()).state).toBe("not_configured");
    });

    it("lets the environment win over the host file", async () => {
      const dir = mkdtempSync(join(tmpdir(), "github-app-env-"));
      const envFile = join(dir, "github-app.env");
      writeFileSync(envFile, "XTRM_GITHUB_APP_CLIENT_ID=Iv23liFROMFILE\n");
      const auth = createGithubAuth({
        env: { XTRM_GITHUB_APP_CLIENT_ID: "Iv23liFROMENV" },
        envFile,
        fetchImpl: fakeGithub(() => undefined).fetchImpl,
        tokenFile: tempTokenFile(),
      });
      expect((await auth.status()).state).not.toBe("not_configured");
    });
  });
});
