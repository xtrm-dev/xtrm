---
status: current
owner: substrate
source_of_truth_for:
  - human sb terminal behavior
last_verified_against: 3f3e3cbfbbd03de8fc0926599d6797f4b7eab79f
---

# `sb` CLI

The machine command engine and the human terminal projection are deliberately
separate. `cli/sb.ts` owns the stable command/JSON contract;
`cli/sb-ux.ts` owns TTY/plain presentation.

## Stable `sb` shim (XTRM-1297)

The CLI is normally reached through node's global bin directory, which on a
developer host is an fnm multishell directory
(`/run/user/<uid>/fnm_multishells/<id>/bin/sb`). Those directories are
transient, so `sb` drops out of PATH in cron jobs, systemd units, non-login
shells, and any shell whose multishell was collected. `sb` then falls through
to `/usr/bin/sb`, GNU lrzsz's ZMODEM `send batch` command, which accepts the
argv and silently does something else.

Enrollment writes a stable POSIX `sh` shim so `sb` works without the
multishell and without node on PATH:

```bash
node integrations/setup.ts shim --json
node integrations/setup.ts shim --bin-dir /custom/bin --home /home/me --force --json
```

The shim defaults to `<home>/.local/bin/sb`; `--bin-dir` overrides the
directory (the same caller-supplied convention the gh shim uses). The shim
carries the `xtrm-sb-shim v1` marker. Writing is idempotent — an identical file
is reported `unchanged` — and the writer refuses a file it did not write unless
the caller passes `--force`. `shim --help` prints usage and writes nothing; an
unknown argument or a missing flag value exits 2 and writes nothing.

The shim resolves the entry point from the node installation itself:
`<prefix>/lib/node_modules/@jaggerxtrm/substrate/dist/cli/sb-ux.js`, where
`<prefix>` is the owning node binary's installation. It falls back to the
source entry `cli/sb-ux.ts` for a checkout install, then to any other fnm node
version that owns the entry, then to `npm root -g`. It execs the entry on the
own node and exits 1 with an explicit message when nothing resolves. Overrides:
`SB_SUBSTRATE_ENTRY` names the entry directly; `SB_NODE` names the node binary.

Enrollment fails closed when PATH `sb` is not the Substrate CLI. A shadowing
binary is refused by path and identity (file type and `--version`), so a host
that would silently run lrzsz is reported as such. Two enrollment checks apply:
`sb-enrolled` accepts either the manifest-declared bin or the stable shim
resolving an entry in this checkout, and `sb-shim` requires the stable shim at
`<home>/.local/bin/sb` (or the caller's `--bin-dir`) to exist and resolve this
checkout. A correctly enrolled host passes with the shim first on PATH.

## Active board

Human `sb issue list` is an **active board** by default: terminal history is not
mixed into the normal work view. Hierarchy is preserved so Epic/child context is
visible.

```bash
sb issue list
sb issue list --status open,in_progress
sb issue list --status ready
sb issue list --status blocked
sb issue list --status deferred
sb issue list --status closed
sb issue list --all
sb issue list --flat
sb issue list --search provenance
```

Known status filters are `open`, `in_progress`, `ready`, `blocked`, `deferred`,
`done`, `cancelled`, `archived`, and `closed`. `in_progress`, `ready` and
`blocked` are derived views over claim/readiness state, not persisted lifecycle
values.

Filtering keeps ancestor context unless `--flat` is requested.

Human-only list filters combined with `--json` fail closed; the machine JSON
contract returns its unfiltered service/tree representation rather than silently
pretending the filter was applied.

## Rich `show`

```bash
sb issue show XTRM-123
```

TTY output uses sparse terminal chrome, terminal Markdown for the contract,
status/readiness/claim metadata, bounded recent Journal context, provenance and
Closure summaries. `NO_COLOR`, `TERM=dumb`, `--plain` and `--no-color` degrade to
plain text.

## Interactive browser

```bash
sb issue browse
sb issue browse --help
```

The read-first browser is TTY-only and uses the alternate screen. Navigation:
`↑↓`/`j k`, Enter preview expansion, `/` search, `f` active/all/closed filter,
`+/-` child expansion/collapse, `q` or Ctrl-C to leave. Terminal state is
restored on exit.

## Operation feedback

Mutating commands emit explicit post-operation acknowledgement:

```text
✓ success
○ no-op / idempotent repeat
! warning / degraded-but-durable result
✗ failure + actionable reason/remediation where known
```

Routine mutations do not add confirmation prompts merely for ceremony.
Destructive/batch flows may require confirmation separately. Pi and Claude
mutations use the same structured feedback vocabulary without making feedback a
second authority model.

## Journal text limit (XTRM-678)

- Summary text (`semantic.summary`) is limited to 20,000 characters
  (`JOURNAL_SUMMARY_MAX`, `src/domain/journal.ts`). The CLI applies the limit on
  every one of its append paths (`journal append`, `issue note`, checkpoint
  enrichment); the Pi `substrate_journal_append` tool applies the same bound. A
  longer summary fails with its size and the limit, and no row is written:
  supplied text is never cut. The Claude MCP append path still cuts to 2,000
  characters with no marker; aligning it is step-12 work (XTRM-724 part B).
- Long text: `sb journal append <ref> --kind handoff --summary-file <path|->`
  (`-` reads stdin; other `--semantic` fields still apply). The file is read on
  the machine that runs the command: an absolute path, a path relative to the
  current directory and `-` all work, and in remote mode the bytes are uploaded,
  so a path that does not exist locally is refused locally.
- Host-generated text that must fit — imported provider comments — is stored with
  an explicit `[cut: N more chars of … not stored]` marker. Beads history above
  the limit is imported as `[part i/n]` entries.
- Text views end a cut preview with `… (+N chars, …)`; `--json` always carries the
  full stored text. `result.summary` keeps its 4,000-character limit and the error
  now reports the received length.

## Help surfaces

Help is side-effect-free and is part of the product contract:

```bash
sb --help
sb help issue edit
sb issue list --help
sb issue show --help
sb issue close --help
sb issue browse --help
sb provenance --help
```

`edit` help teaches Issue-vs-Journal methodology; `close` names outcomes/reason
and evidence refs; list/browser help teaches the human-only filtering model.

## Claim holder

`sb issue claim` and `sb issue release` take their holder from `--holder` when it
is given, and otherwise from `SUBSTRATE_HOLDER`, which the xt launcher already
exports for the session (`xt pi|claude|codex <name>`). Inside an xt session,

```bash
sb issue claim XTRM-123
```

is enough. Pass `--holder` only to claim or release on someone else's behalf;
releasing another holder's claim still requires it. With neither `--holder` nor
a non-empty `SUBSTRATE_HOLDER` the command fails closed with a message naming
both ways to supply the holder — there is no implicit unix-user holder. The
claim output names the holder it used and whether it came from the flag or the
environment: `issue claim` adds `holder` and `holderSource` (`"flag"` or `"env"`)
to its `data`, and a release answer carries `released` plus the resolved `holder`
and `holderSource`. The Claude MCP `issue_claim` tools and the Pi
`substrate_issue_claim` tool resolve the same way and report `holderSource` too.

`sb issue renew` extends a lease that is still live and resolves `--holder` by
the same rule. The expiry moves; the generation does not, so a renewal cannot
look like a re-claim:

```bash
sb issue renew XTRM-123 --ttl-ms 3600000
```

A lease that has already expired is not renewable — claim it again, which
records a new generation and is the honest signal that ownership lapsed.

A remotely forwarded `issue claim`, `issue renew` or `issue release` resolves on the client
before anything is sent: with neither the flag nor the client's
`SUBSTRATE_HOLDER` the client fails closed with the message above, otherwise the
explicit flag crosses as the flag or the client's `SUBSTRATE_HOLDER` crosses and
overrides the server's. The remote MCP server applies the same rule at launch —
it deletes any identity it inherited from the server's own environment before it
applies the caller's `--identity` — so a server-side `SUBSTRATE_HOLDER` cannot
decide a holder on either remote path.

## Session precedence

Journal `append`/`checkpoint` and provenance `dispatch` accept `--session`.
An explicit session wins over `XTRM_SESSION_ID`. On success, a canonical
mismatch emits a warning on stderr in both human and JSON modes; JSON stdout
remains unchanged. Equal IDs, including UUID case variants, produce no warning.
Invalid identity still fails at the service boundary.

```bash
sb journal checkpoint XTRM-123 --session '$2'
sb provenance dispatch XTRM-123 --participant coordinator --session '$2'
```

Quote tmux IDs so the shell does not expand `$2`. `provenance dispatch` also
accepts `--dispatcher-participant <holder>` and `--dispatcher-session <id>` to
record who dispatched the execution; they are never taken from
`XTRM_SESSION_ID` (see [Provenance and Closure](provenance-and-closure.md)).
`provenance allocate` does
not accept `--session`: it inherits the execution binding. Receipt allocation,
checkpoint links and commit binding are documented in
[Provenance and Closure](provenance-and-closure.md#allocate-and-link-a-receipt).

## Dispatch graph

`sb provenance graph` answers who dispatched which worker or activation, on
which Issue, producing which PR — for a whole project, in one bounded read.

```bash
sb provenance graph --project prj_xtrm --json
sb provenance graph --project prj_xtrm --since 2026-11-18T00:00:00Z --limit 500
```

The read is additive: it writes nothing, changes no revision, and needs no
schema beyond the dispatcher columns that migration 017 added. `--project`
resolves from the flag, then `SUBSTRATE_PROJECT`, then the checkout's binding,
so a worker inside a repository can omit it. `--since` takes epoch
milliseconds or an ISO timestamp; `--limit` bounds the binding scan (default
200, maximum 1000, newest first).

The JSON envelope carries `projectId`, `since`, `limit`, `nodes`, `edges`,
`matchedBindings`, `omittedBindings` and `truncated`. Node ids are namespaced
(`participant:<holder>`, `activation:<id>`, `session:<id>`, `issue:<issueId>`,
`pull_request:<repo>#<n>`); node labels are the human names a Console renders
(the holder, the activation id, the session id, `XTRM-123`, `repo#7`). The
executor of a binding is its activation, else its participant, else its
session, because an `xt` launch records the session and leaves the holder to
the claim. The dispatcher is a vertex on the same terms: its participant, else
its session. Edges name their `issueId`, their binding (`null` for a
`delivers` edge) and the dispatcher session when the binding recorded one.

Unknown stays unknown: a binding written before migration 017, or without
`--dispatcher-participant`, yields a `dispatched_by` edge whose `from` is
`null`; a binding with no execution identity at all contributes no edge. The
human view prints `(no execution bindings in this project)` rather than an
empty table, and `omitted N older binding(s): raise --limit or narrow --since`
when the bound cut the answer.

A `delivers` edge is drawn only for a live `created_from` link: a superseded
link or a link that merely mentions the PR is not delivery evidence, and one PR
linked from several evidence sources is drawn once, at the earliest link time.
Two boundaries follow from what the read joins:

- `--since` bounds dispatch activity, not delivery. A binding inside the
  window keeps its Issue's live `created_from` links even when a link is older
  than `--since`.
- `matchedBindings` counts the bindings of the Issues that belong to the
  project now, not the bindings made while the Issue lived elsewhere; a moved
  Issue is counted, and labelled, under its current project.

## One-way Beads import

```bash
sb import beads --file export.jsonl --project prj_example --dry-run --json
sb import beads --file export.jsonl --project prj_example --json
```

Review the dry-run report before import. The importer extracts recognized
contract sections from the description, including supported heading variants;
it reports unmapped headings rather than inventing contract meaning. Missing
required content remains a readiness gap, not a fabricated executable contract.

Usable source creation/update/closure timestamps are preserved. Contradictory
times are normalized and reported. For terminal time, the fallback order is
`closed_at` → `updated_at` → `created_at` → import time. Inspect
`timestampProvenance` in the report to distinguish preserved, normalized and
fallback values. The CLI also records imported Closure reasons and source
provenance. This is one-way migration, not dual-write or a lossless archive of
every Beads field; retain the source export.

Re-import is not the repair path for previously imported rows. See
[Troubleshooting](troubleshooting.md#previously-imported-beads-data).

Sources: [`sb.ts`](../cli/sb.ts),
[`Beads importer`](../src/compatibility/beads/import.ts).
