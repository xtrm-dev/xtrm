# ADR-003 — GitHub is served in-process; Console v1 is retired from the runtime

> Status: ACCEPTED (adjudicated in XTRM-1278 journal seq 3; built in XTRM-1276)
> Date: 2026-12-07
> Deciders: operator; recorded by the `xtrm-sp-executor-xtrm-1276` specialist
> Work: XTRM-1276 (this change), XTRM-1278 (advisory), phase 2 (cutover: stop and disable `console.service`)
> Numbering: xtrm-app ADR series (`packages/xtrm-app/docs/adr/`), separate from `docs/runtime/adr/`
> Related: `console-v2-audit-github-data-and-auth.md` (XTRM-395), `console-v2-shell-architecture.md` §9.3, ADR-002
> Amends: shell architecture §9.3 ("the Console v1 backend owns fetching")

## 1. Context

Console v2 (`packages/xtrm-app`) had exactly one API route that left the process: `vite.config.ts`
proxied `/api/github` to Console v1 at `XTRM_CONSOLE_URL` (`http://127.0.0.1:3030` by default), in
both `server` and `preview`. Every other v2 route is an in-process Vite plugin (`substrate-cli`,
`research-cli`, `agent-host-ssh`, `status-board-api`, `jira-api`).

The proxy made Console v1 load-bearing for v2's GitHub surface. That is expensive:

- Console v1 wrote `~/.agent-forge/xtrm.sqlite`: **41.4 GB**, of which **33.68 GB (14,158,118 rows)**
  was `xtrm_forensic_events`, duplicating per-repo specialists telemetry that v2 never reads.
- A 2026-12-07 vacuum brought the file to 226 MB. Restarting v1 for the proxy undid it.

Stopping Console v1 would have broken v2's GitHub surface. The order of the two facts matters:

- **The forensic writer is v1's materializer, not the GitHub poller.** The write path is
  `console packages/core/src/materializer/observability-adapter.ts`, with the retention sweep at
  `apps/console/src/server/index.ts:67`. Any option that keeps v1 running inherits the bleed, so the
  **read path** is what has to move.
- **The read path does not need v1's store.** The data v2 renders — repos, stats, events, PRs,
  issues, releases, README/CHANGELOG, reports, SVG diagrams — all come from `api.github.com`.
  v1's poller only cached it in SQLite.

`node:sqlite` is unflagged on the pinned runtime (`engines.node >= 24.0.0` at
`packages/xtrm-app/package.json:7-9`; verified on v25.2.1), so a local archive read was never
excluded by dependency cost. The in-process option is chosen because it makes Console v1
**deletable**, not because it is cheaper to build.

## 2. Decision

Console v2 serves `/api/github` itself, from `api.github.com`:

- `server/github-api.ts` — a Vite plugin (both `configureServer` and `configurePreviewServer`) that
  answers the read paths `src/adapters/github/live.ts` actually calls: `/repos`, `/repos/stats`,
  `/events`, `/prs`, `/prs/:owner/:repo/:number`, `…/detail`, `…/checks`, `/issues`,
  `/issues/:owner/:repo/:number`, `/releases`, `/repo/:owner/:name/markdown`, `…/raw-svg`,
  `…/reports`, `…/reports/:file`, and `/auth/status`.
- `server/github-registry.ts` — the tracked-repository list as an operator config file
  (`~/.config/xtrm/github-repos.json`, `XTRM_GITHUB_REPOS` overrides the path). The seed tool builds
  it from `sb project links` plus each checkout's `git remote get-url origin`, which covers the
  repositories that are checked out; it does not cover every repository the old mirror tracked. §5
  records the reconciliation: at cutover the seed was unioned with console v1's tracked set, because
  links alone covered 23 of 77.
- `vite.config.ts` — no `proxy` key in `server` or `preview`; `XTRM_CONSOLE_URL` is read nowhere in
  `packages/xtrm-app`.

**Drop-in, not a rewrite.** `src/adapters/github/live.ts` is unmodified. Every wire shape stays
byte-shape for byte-shape: `{ data }` where the client calls `getData()`, an unwrapped row where it
calls `getRaw()`, `{ releases }` for releases, raw bytes for `raw-svg`. An unknown path answers 404,
so the client's documented fallbacks (NOT_CONFIGURED, capabilities fallback, installations fallback)
stay in force. Where a live GitHub response lacks a field the wire row carries, the plugin emits
`null`, never `0`: the UI renders unknown, never zero.

**Credential.** The shared chain Console v1 already used
(`console packages/core/src/github/token.ts:34-43`): `GITHUB_TOKEN`, else `gh auth token`. Read
server-side per request (60 s in-memory TTL on the resolved value; a failed resolution is not
cached, so a transient `gh auth token` failure cannot keep answering 503 after the credential
returns); no token
reaches the browser bundle or a response body. The v2 auth adapter already models this as
`auth_source: "shared"`, so `/auth/status` answers
`{ state: "signed_out", auth_source: "shared" }` with a token and
`{ state: "not_configured", auth_source: "none" }` without one.

**Cache.** One bounded, memory-only map: PR detail at Console v1's TTLs (60 s open, 10 min
closed/merged, 200 entries) and the resolved credential. Nothing is written to disk and nothing
survives the process.

**Guards.** `server/github-proxy-guard.test.ts` reads the real `vite.config.ts` and fails if
`/api/github` is proxied to any external address (or if any proxy appears at all), and fails if
`server/github-api.ts` / `server/github-registry.ts` opens a sqlite database or a writable store.

## 3. Accepted degradations

These are consequences of reading the live API instead of v1's SQLite cache. Each is recorded here
because the UI must render it as unknown, and because phase 2 may revisit them.

**Counters carry v1's meaning, over a shorter history.** `/repos/stats` reproduces
`getRepoStats` from console v1 (`packages/core/src/github/store.ts:411-423`): a 24-hour window, and
`opened` only for the PR and issue counters. The sidebar renders these as "N PR events (24h)", so the
window and the action filter are the contract, not an optimisation. The HISTOGRAM behind them is
shorter than v1's table: the plugin reads at most three 100-event pages, which measured about ten
days on an active repository, so a busy repository's 24-hour counts are complete while a quiet one's
`last_event_at` can reach back only as far as that window.

**A bounded read can return fewer rows than `limit`.** GitHub's list endpoints are read from the
newest end (closed PRs by update time, issues including pull requests), so a page is truncated by an
upstream window rather than by the table v1 queried: `state=closed` on a repository whose
recent-updated closed pull requests are mostly merged returns fewer than the requested unmerged rows,
and `/issues` caps its raw headroom, so a pull-request-heavy update stream can answer with fewer real
issues than asked. The client renders the short list it receives; it is a smaller answer, never a
wrong row.

1. **Event history is the live window, not the archive.** The live events API exposes ~300 events per
   repository (3 pages of 100). Measured 2026-12-07 on `xtrm-dev/xtrm`: 3 pages covered
   2026-11-27..2026-12-07. Activity older than that window is absent — not empty, absent. v1's
   poller kept a longer history in SQLite; that history is out of scope until phase 2 reads the
   vacuumed archive with `node:sqlite`.
2. **Push counters are null.** `additions`, `deletions`, `changed_files` and `commit_count` on a
   `PushEvent` are only known after a compare call (`GET /repos/{o}/{r}/compare/{base}...{head}`),
   which this route does not make. They emit `null`, which the Activity row renders as absent meta,
   not as `+0 −0`.
3. **Per-user identity landed after this cutover, in the same plugin.** Console v1 owned the browser
   sign-in (device flow, token store), `/auth/installations` and `/capabilities`; retiring it left
   those routes answering 404, which is why the sign-in buttons did nothing at first. They are now
   served in-process by `server/github-auth.ts` with the XTRM-404 shapes unchanged: the device flow,
   one 0600 token file under `~/.xtrm/secrets/` (the path v1 used, so an existing sign-in carries
   over), and a user-token-first read path that falls back to the shared credential. Without a
   configured App client id the surface reports `not_configured` and offers no sign-in button rather
   than a dead one.
4. **`/repos/stats` costs one events read per tracked repository.** Console v1 answered it from a
   poller-maintained table. The in-process route fans out one 100-event read per repository; it is
   not cached (the sidebar's `staleTime` is 60 s), so a wide registry makes it proportional to
   registry size. Acceptable at the current registry size; a cache is the fix if it grows.

## 4. Consequences

- `console.service` can be stopped **and disabled** without any v2 surface degrading. That is the
  phase 2 cutover; this issue does not stop it.
- The deploy unit (`packages/xtrm-app/deploy/xtrm-console-v2.service`) no longer sets
  `XTRM_CONSOLE_URL`: this change removes the line, because a value naming a retired backend is a
  trap for the next reader. Do not reintroduce a reader, and do not reintroduce the variable.
- The v1 database (`~/.agent-forge/xtrm.sqlite`), its `github_*` mirror tables and its substrate
  tables are untouched. Deleting or migrating them is a separate operator action after the cutover.
- Seeding the registry is an operator step. An absent file yields an empty `/repos` and a start-up
  line naming the path; it is not an error, because a host may legitimately track no repository.

## 5. Cutover record

Executed on the host that serves Console v2, 2026-12-07.

- **Console v2 was 32 commits behind.** The pinned clone was updated to `eeb5956b` (this change), rebuilt, and restarted before anything else was touched.
- **The registry was seeded from two sources, not one.** `sb project links` named 23 repositories; console v1's `github_repos` reported **77 tracked**. Seeding from links alone would have dropped 54 repositories from the sidebar, and owner case differed (`Jaggerxtrm/` in the store, lowercase in the links). The registry is the union, case-normalised and deduplicated: 77 repositories, none of v1's tracked set missing. Links are a seed, not a registry.
- **The launcher no longer derives `XTRM_CONSOLE_URL`.** It read `HOST` from `~/.config/xtrm/console.env` — the tailnet address, not localhost — and exported the proxy target. Both the read and the export are gone; the script now names the registry instead.
- **The new path was proven before the old one was removed.** With `console.service` still running, the in-process surface answered `/api/github/{auth/status,repos,repos/stats,prs}` with 200 and an unknown path with 404, returning all 77 registry repositories.
- **Then** `console.service` was stopped and disabled: `is-active` inactive, `is-enabled` disabled, port 3030 closed. The four checks and the tailnet route answered 200 with it gone.
- **The store stopped growing.** Across a four-minute window immediately after the stop, `xtrm_forensic_events` held at 72,256 rows, `github_events` at 48,805, and the file size and mtime were frozen. Three days later the store is 237 MB with `xtrm_forensic_events` at **0 rows**, its WAL empty and its mtime still 2026-12-07 23:42 — no write since. The row deletion itself was not performed by this change and is not attributed here.
- **Disposition: kept.** The store is not deleted. It is a read-only archive until its remaining mirror tables are judged worthless, which is a separate operator action.
