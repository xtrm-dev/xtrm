// The tracked-repo registry Console v2 reads GitHub for (XTRM-1276).
//
// Console v1 kept this registry in its SQLite store; Console v2 must not depend on that store at
// runtime, so the list becomes an operator config file. The file names repositories only: no token,
// no path, no cache. `XTRM_GITHUB_REPOS` overrides the path so a test (or a second host) can point
// at its own file, matching the `XTRM_PM_CONFIG` convention in `status-board-api.ts`.
//
// Seeding is a tool, not a runtime read: `sb project links` names the checkouts, and each checkout's
// `git remote get-url origin` names the repository. Nothing here reads a checkout at request time.

import { execFile } from "node:child_process";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { resolveSbBin } from "./substrate-cli.ts";

/** `owner/name`; the same shape the GitHub REST paths and the Console v1 store rows use. */
export const REPO_SLUG_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;

export type RegistrySource = "explicit" | "env" | "none";

export interface GithubRegistry {
  /** Normalised `owner/name` slugs, order kept, duplicates collapsed. */
  repos: string[];
  /** The file this registry was resolved from, so an error names the file actually read. */
  path: string;
  source: RegistrySource;
  /** Set when a file exists but cannot be used; `repos` is then empty rather than invented. */
  error: string | null;
}

export function defaultRegistryPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.XTRM_GITHUB_REPOS ?? join(homedir(), ".config", "xtrm", "github-repos.json");
}

/** `owner/name` or null. A slug is lowercased so a remote URL and a typed entry agree. */
export function normaliseSlug(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  return REPO_SLUG_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

/** `git@github.com:owner/name.git`, `https://github.com/owner/name`, `ssh://git@host/owner/name`. */
export function slugFromRemoteUrl(raw: string | null | undefined): string | null {
  if (typeof raw !== "string") return null;
  const candidate = raw.trim().replace(/\.git$/, "");
  const scp = /^[^@/\s]+@[^:/\s]+:(.+)$/.exec(candidate);
  if (scp) return normaliseSlug(scp[1]);
  try {
    const path = new URL(candidate).pathname.replace(/^\//, "");
    return normaliseSlug(path);
  } catch {
    return normaliseSlug(candidate);
  }
}

/** The accepted file shapes: `["owner/name"]` or `{ "repos": ["owner/name"] }`. */
function slugsFrom(value: unknown): string[] | null {
  const list = Array.isArray(value) ? value : value && typeof value === "object" && Array.isArray((value as { repos?: unknown }).repos) ? (value as { repos: unknown[] }).repos : null;
  if (!list) return null;
  const seen = new Set<string>();
  const repos: string[] = [];
  for (const entry of list) {
    const slug = normaliseSlug(entry);
    if (slug === null || seen.has(slug)) continue;
    seen.add(slug);
    repos.push(slug);
  }
  return repos;
}

/**
 * Reads the registry file. An absent file is not an error (a host tracks no repository until the
 * operator seeds one); a malformed file is, and it yields no repositories rather than a guess.
 */
export function loadRegistry(path: string, readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): GithubRegistry {
  let raw: string;
  try {
    raw = readFile(path);
  } catch {
    return { repos: [], path, source: "none", error: null };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { repos: [], path, source: "explicit", error: `registry ${path} is not valid JSON` };
  }
  const repos = slugsFrom(parsed);
  if (repos === null) return { repos: [], path, source: "explicit", error: `registry ${path} must be ["owner/name"] or { "repos": ["owner/name"] }` };
  return { repos, path, source: "explicit", error: null };
}

/** A cheap `git config --get remote.origin.url` per root, never a path in the answer's shape. */
export type RemoteReader = (root: string) => Promise<string | null>;

export const gitRemoteOrigin: RemoteReader = (root) =>
  new Promise<string | null>((done) => {
    execFile("git", ["-C", root, "config", "--get", "remote.origin.url"], { timeout: 5_000 }, (error, stdout) =>
      done(error ? null : stdout.trim() || null),
    );
  });

export interface SeedOptions {
  /** Runs `sb project links`; returns its stdout envelope. */
  runLinks?: () => Promise<string>;
  readRemote?: RemoteReader;
}

const defaultRunLinks = (): Promise<string> =>
  new Promise((done, fail) => {
    // `--json` is the documented envelope form (`substrate-cli/v1`); without it `sb` prints a
    // different shape that has no `data` wrapper.
    execFile(resolveSbBin(process.env.XTRM_SB_BIN ?? "sb"), ["--json", "project", "links"], { timeout: 60_000, maxBuffer: 8 * 1024 * 1024 }, (error, stdout) =>
      error ? fail(new Error(`sb project links failed: ${error.message}`)) : done(stdout),
    );
  });

/** The checkout roots `sb project links` reports, in its own order. */
export function checkoutRoots(envelope: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(envelope);
  } catch {
    return [];
  }
  if (!parsed || typeof parsed !== "object") return [];
  const body = parsed as { ok?: unknown; data?: { links?: unknown } };
  if (body.ok === false || !Array.isArray(body.data?.links)) return [];
  return body.data.links
    .map((link) => (link && typeof link === "object" ? (link as { gitRoot?: unknown }).gitRoot : null))
    .filter((root): root is string => typeof root === "string" && root.length > 0);
}

/**
 * The registry a seed run would write: `sb project links` roots joined to their `origin` remote.
 * A checkout with no GitHub remote contributes nothing; the same repository twice appears once.
 */
export async function seedRepos(opts: SeedOptions = {}): Promise<string[]> {
  const roots = checkoutRoots(await (opts.runLinks ?? defaultRunLinks)());
  const readRemote = opts.readRemote ?? gitRemoteOrigin;
  const seen = new Set<string>();
  const repos: string[] = [];
  for (const root of roots) {
    const slug = slugFromRemoteUrl(await readRemote(root));
    if (slug === null || seen.has(slug)) continue;
    seen.add(slug);
    repos.push(slug);
  }
  return repos;
}

// The operator tool: `node server/github-registry.ts > ~/.config/xtrm/github-repos.json`. It prints
// the content it would write and writes nothing itself, so the registry stays a hand-reviewable
// operator config rather than an app-managed file.
const invokedDirectly = process.argv[1] !== undefined && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (invokedDirectly) {
  seedRepos()
    .then((repos) => console.log(JSON.stringify({ repos }, null, 2)))
    .catch((error: unknown) => {
      console.error(error instanceof Error ? error.message : "seeding the registry failed");
      process.exitCode = 1;
    });
}
