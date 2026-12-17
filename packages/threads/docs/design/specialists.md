# Specialists in the sidebar: a dispatcher holds its activations

Status: **review pass 3, awaiting the operator.** Contract XTRM-1062 (epic XTRM-1078).
Supersedes the review-pass-2 note (commit `e0565a3c`); the operator's rulings R1–R5 and R6
(2026-11-29) change the row, the visibility rule, the groups, the rotation rule and the indent
(§8.1). R6 is the geometry of §5.2: the children sit one full indent level below the dispatcher
pane, on a per-child elbow drawn at the dispatcher's own text column.

Mockups: [`specialists.html`](mockups/specialists.html) — `?theme=light|dark`, `?w=390`,
`?f=T1…T5|M1|M2`. Shots: [`shots/XTRM-1062/`](shots/XTRM-1062/)
(`xtrm-1062-<frame>-<theme>.png`).

Every claim is marked **verified** (measured or read in the source on 2026-11-29), **inferred**
(reasoned from verified parts, not directly observed) or **proposal** (a design decision taken
here). Line numbers are from the trees at `~/dev/specialists` and this worktree.

## 1. Summary of the proposal

A specialist activation nests under the pane that dispatched it: a disclosure on the dispatcher
row, 24 px children one indent step below the dispatcher's own text column, and the join read from
session transcripts only.

1. **The edge is in the dispatcher's own transcript.** Every `specialist_dispatch` tool call has a
   result carrying `activation_id`; the activation's own Pi transcript then carries its state.
   Verified on a Pi dispatcher (15 calls) and a Claude dispatcher (6 calls), §3.1.
2. **The child is an agent row, not a specialist widget.** Name one indent step below the
   dispatcher's text column (a level-4 row at 32 px, on a connector drawn at the dispatcher's own
   column, 24 px), work ref, and the viewer's own status dot in the agent rows' 14 px slot with the viewer's own
   colours and animations. No marker glyph, no state word, no metrics on the row (operator R2);
   the runtime's wording lives in the tooltip, the accessible label and the activation header, §4.
3. **Every native state has an existing dot.** Table in §4.3, specialists source for the state and
   `src/lib/status-dot.ts` for the dot. `settled` maps to the viewer's `waiting`, which draws
   nothing — the same as a finished agent row.
4. **Visibility is live and blocked only** (operator R9, superseding R3): a row exists while the
   activation is unfinished or waits for an answer. A settled activation keeps no row, and a stopped
   one has left the runtime's registry, so neither is drawn.
5. **There is no orphan group** (operator R4): a native dispatch always has a dispatcher, because
   the activation host runs inside the dispatcher's own Pi extension or Claude plugin. The
   dispatcher-less case was the deprecated `sp run` CLI path, out of scope (§9).
6. **A rotation keeps the nest, by process lineage.** A pane that starts a new transcript
   (`/clear`, new session) keeps its activations: edges are carried in memory across the
   `sessionId` change, and after a viewer restart the pane's earlier transcripts are attributed by
   the pane process's start time and cwd, verified on live data (§3.7).
7. **The join is cheap on the 10 s poll** if it is incremental: 0.005 ms per poll over the newest
   entries, versus 8.84 ms for a full rescan of the cached events (§6).
8. **The row is a control surface, through the runtime's own channel** (operator, 2026-11-30): the
   activation view answers an ask, stops, retries and resumes, by calling the host's unix control
   socket (§9.1). No `sp ps`, no Substrate, no `observability.db`; the 10 s poll stays a pure read.

## 2. What the live data holds

### 2.1 Storage, verified

**verified** an activation's session is an ordinary Pi session file:

```
~/.pi/agent/sessions/--home-dawid-dev-core-.xtrm-worktrees-core-sp-executor-core-2829--/
  2026-11-29T11-15-16-033Z_01a22704-31c1-7060-8b3e-33fe80d8405a.jsonl
```

- The first line is the standard header: `{"type":"session","version":3,
  "id":"01a22704-31c1-…","timestamp":"2026-11-29T11:15:16.033Z","cwd":"/home/dawid/dev/core/
  .xtrm/worktrees/core-sp-executor-core-2829"}`. The file stem after `_` is the id, so the
  viewer's existing `sessionIdFromFile` applies unchanged.
- The directory is `encodeCwd(cwd)` of the activation's worktree, which the viewer already
  computes (`server/discover.ts`).
- The worktree name is mechanical: `<repo>-sp-<role>-<issue>` under `<checkout>/.xtrm/worktrees`
  (`src/activation/workspace-lease.ts:116,187`). A read-tier specialist that runs in place
  reports `{worktreePath: cwd}` (`:107`), and the `lease_waiver` tier gets its own worktree.
- 168 of the 511 session directories contain `-sp-`, 192 files, so a readdir-level filter on the
  directory name is enough to narrow candidates.

**verified** the same holds for a Claude-launched activation: its Pi session likewise lands in
`~/.pi/agent/sessions/<slug of the specialist worktree>/`, one file per activation.

### 2.2 What the activation transcript does not contain, verified

The activation file has no activation id, no dispatcher id, no dispatcher session id and no
`specialist_dispatch` text: measured on `01a22704` (383 entries), where `act:` matches only
ordinary prose. Its first user message is the rendered contract. So the child file cannot name its
dispatcher; the edge must come from the dispatcher side (§3.1), and the child file is used only
for state (§3.3).

### 2.3 What the dispatcher transcript contains, verified

- **Pi**: `specialist_dispatch` appears as an assistant tool-call part; its result entry
  (`role: "toolResult"`, matched by `toolCallId`) carries a JSON text block:
  `{"status":"dispatched","activation_id":"act:9a61d0c4-341","specialist":"executor",
  "bead_id":"CORE-2834","issue_ref":"CORE-2834","state":"starting","access":"write",…}`. A refusal
  is `{"status":"rejected","reason":"SPECIALIST_DISPATCH_REJECTED…"}` and yields no child.
- **Claude**: the same call arrives as `mcp__plugin_specialists_specialists__specialist_dispatch`
  with `input: {specialist, issue_ref}`, and the result as a `tool_result` part whose text is the
  same JSON.
- The dispatcher also records `specialist_status` results (a Fleet projection) and, on Pi,
  `specialist_settled` / `specialist_ask` wake cards. Cardinality on this host today: 15 admitted
  dispatches from `%31` `corefix` (Pi, 41 `specialist_*` calls, 16 wake messages) and 6 from `%33`
  `xtrm-xt-claude-threadlead2` (Claude).

### 2.4 What the dispatcher transcript does not contain, verified

- No `pi_session_id`, no worktree path, no `participant_id`, no `last_activity_at` in the compact
  result or in the Fleet projection; the full `ActivationView` has them
  (`src/tools/specialist/activation.tool.ts:78-127`) but is not what the transcript holds.
- On a **Claude** dispatcher there are no wake cards at all: six activations stayed at `state:
  "starting"` in every payload for the whole session. A Claude dispatcher therefore needs the
  child transcript (or a status poll) for live state.
- The `specialist_status` snapshot is stale by construction: it is only as fresh as the last poll
  the dispatcher made.

### 2.5 The viewer already owns the state vocabulary, verified

`src/shared/types.ts` defines `AgentStatus = "working" | "attention" | "quiet" | "waiting" |
"idle" | "error" | "unknown"`, `src/lib/status-dot.ts` maps each to a colour, an animation and a
word (`STATUS_DOT`, `SIDEBAR_DOT`, `SIDEBAR_DOT_SHOWN`, `STATUS_WORD`, `sidebarDotLabel`), and
`SidebarDot` draws it in a `size-3.5` slot for every sidebar row. The specialist row reuses that
component and nothing else, so "equal treatment" (R2) is literal: same component, same table, same
slot, same animation, same reduced-motion behaviour (`src/styles.css:732-766`).

## 3. The join, precisely

### 3.1 Edges

**verified** for both runtimes:

1. Parse the dispatcher's transcript for tool calls named `specialist_dispatch`
   (`mcp__plugin_specialists_specialists__specialist_dispatch` on Claude).
2. Match each call to its result by id (`toolCallId` / `tool_use_id`) — never by substring search,
   which also hits tool schemas and skill text.
3. Read `activation_id`, `specialist`, `issue_ref` from the result JSON; a `rejected` result
   contributes nothing.
4. Find the child transcript (§3.2) and read its state (§3.3).

Result: the edge set is `dispatcherPaneId → [activation]`, derived from one file per pane.

### 3.2 Child transcript

**verified** an activation transcript is found by worktree slug and creation time: the dispatch
call precedes the child's first entry by ~20 s, the directory slug is
`encodeCwd(worktreePath)`, and the file whose mtime is nearest after the call is the child. Every
one of the 21 live activations matched exactly one file this way (no ambiguity in either runtime).

**proposal** implementation: derive the worktree from the work ref and the specialist name (the
mechanical `<repo>-sp-<role>-<issue>`), read that directory, and take the file created after the
call. A miss costs one row (shown nestable but stateless), never a wrong file.

### 3.3 State from the child transcript

**verified** the runtime's private state is the newest entry's shape:

| newest entry | reads as |
|---|---|
| assistant turn still open (a `toolCall` with no result) | running |
| assistant turn open, name `ask_coordinator` or `escalate_to_coordinator` | `needs_reply` / `escalated` |
| assistant turn closed (`stopReason: "stop"`, no open call) | turn ended → `settled` once the dispatcher holds the result |
| `stopReason: "error"` | terminal, but see the precedence rule below |
| newest entry within 30 s | the live state; older than 30 s, an active state reads `idle` (the runtime's own rule, §3.4) |

The `ask_coordinator` signature is verified end to end on `act:b6f7e7e6-a29` (XTRM-939): the ask
appears at 00:46:55 as a `toolCall` with no result and is answered at 00:52:31, so the open call
is the blocked state and its age is the wait.

Precedence, **decided** as D1 (§8): the dispatcher-side terminal facts win — a `specialist_stop_activation`
result (`cancelled_asks`) or a `specialist_result` result — because three of six pr-reviewer
activations today end `stopReason: "error"` with empty assistant content purely because the lead
stopped them. Without a dispatcher-side fact an error-terminated child reads `failed`.

### 3.4 Idle is the runtime's own rule, verified

The runtime never shows `running` for a silent activation either:

- `activationDisplayStateVerb` turns any active state into `idle` once `displayIdleS(view) > 30`
  (`specialist-display.ts:229-239`), and `displayIdleS` is `now − lastActivityAt`
  (`:178-182`, threshold `:51-55`).
- `lastActivityAt` is refreshed at the top of `onSessionEvent` for **every** Pi session event
  (`src/activation/native-host.ts:2906`), including `tool_execution_start` and
  `tool_execution_end` (`:3006`, `:3011`), so a tool call restarts the clock.
- The transcript writes on the same boundaries. **verified by measurement**: of 37 tool calls in
  today's activation transcripts that took 25–900 s, 36 wrote zero entries between the call and
  its result (the longest is a 291 s `bash` call).

**inferred:** the two agree to within one message, because the runtime refreshes on
`message_start` while the file entry lands at `message_end`.

### 3.5 What this join cannot know, verified

- **No worktree, no session id, no attempt id** from the dispatcher transcript (§2.4). The row does
  not need them.
- **No state for a `starting` child** whose transcript does not exist yet: the row shows the
  dispatch's own `state: "starting"` (a `working` dot) until the file appears.
- **No reads, no model**: `resolved_model` and `thinking_level` are in the dispatch payload but
  are deliberately not on the row (§4.4).

### 3.6 A dispatch always has a dispatcher, verified (R4)

The activation host is in-process: `src/activation/native-host.ts` creates the specialist's Pi
session inside the process that dispatched it, surfaced through the dispatcher's Pi extension
(`config/pi-extensions/native-specialists/`) or Claude plugin (`plugins/specialists/`). There is
therefore no native activation without a dispatcher session, and no group for one. The only
dispatcher-less path is the deprecated `sp run` CLI, which is out of scope (§9).

### 3.7 A pane that starts a new transcript: attribution by process

**verified** the rotation is real and common: a Pi pane's file is the newest one in its cwd
directory and a Claude pane's file comes from its per-process registry, so a new session in the
same pane changes `ViewerAgent.sessionId`. On this host 65 Pi session directories and 11 Claude
project directories hold more than one transcript; one dispatcher worktree
(`-home-dawid-dev-specialists--xtrm-worktrees-specialists-sp-pr-r…`) dispatched 14 and 7 times
across two sessions, another (`-home-dawid-dev-xtrm--.xtrm-worktrees-xtrm-xt-pi-dz18`) holds
nine files from three sessions.

**verified** the transcripts carry no parent link: the Pi `session` header has no parent field
(eight files in `…xt-pi-dz18` started fresh with `parentId: null`), and the sampled Claude files
carry `sessionId`, `parentUuid` and `isSidechain` but no `logicalParentSessionId` or
`parentSessionId`.

**verified** the process is the link, measured on all eight live agent processes:

| pane | process | cwd | files in the cwd's transcript dir | files created after the process started |
|---|---|---|---|---|
| `%31` corefix | pi 2858602, started 12:00 | `…/core-xt-pi-corefix` | 1 | 1 |
| `%9` 9hym | pi 2412112, started 11-28 00:26 | `…/core-xt-pi-9hym` | 3 | 1 |
| `%7` dulu | pi 3333871, started 11-28 01:44 | `…/xtrm-xt-pi-dulu` | 1 | 1 |
| `%35` specnest | pi 1335204, started 14:49 | `…/xtrm-xt-pi-specnest` | 1 | 1 |
| `%0`, `%5`, `%11`, `%33` | claude | — | 1 each | 1 each |

No two live agent processes share a cwd (measured: every `shared_cwd` count was 1). So the rule
follows:

**proposal, adopted:** an activation belongs to the pane whose process it was dispatched by. Edges
are keyed by `paneId` and carried in memory across a `sessionId` change, so a rotation while the
viewer runs loses nothing. On a cold start, a pane's earlier transcripts are attributed by
**process start + cwd**: files in the pane process's cwd transcript directory that were created at
or after that process started (`/proc/<pid>/stat` start time + `btime`), and only when no other
live agent process shares that cwd. When a file predates the process, the process that wrote it
is gone — with it the extension that held the activations — so nothing is missing by ignoring it.
That is exactly what the table shows for `%9`: two older files, one current, no lost activations.

**rejected:** a sibling-file backfill by cwd alone, because a cwd directory can also hold the
transcript of a *different* pane in the same worktree; attributing across that boundary would
nest another pane's activations under this one. A wrong edge is worse than a missing one.

**stated residue:** if a viewer restart crosses a *process* restart, the earlier activations are
neither attributed nor shown (R4 allows this explicitly). Nothing else in the surface changes.

### 3.8 Visibility: live and blocked only (R9, superseding R3)

**decided by the operator, on the live preview:** "only live and blocked ones stay." The nest draws
`starting`, `running`, `stopping`, `needs_reply` and `escalated`; a `settled` activation has finished
its work and a `stopped` one was disposed, so neither keeps a row. R3 ("live plus resumable, until
stopped") is withdrawn: it made `%31` open onto fourteen finished executors whose work had ended
hours earlier, which the operator found misleading.

The filter is applied twice — `nestedActivations()` in `src/shared/specialists.ts` runs in
`server/specialists.ts` before the payload leaves the server *and* in `src/lib/tree.ts` before a row
is emitted — so a stale payload cannot resurrect a finished row.

Consequence, stated so it is not read as a bug: a nest can shrink while the operator watches it. An
activation that settles leaves the fold, and the count drops with it. The activation itself remains
in the runtime (and stays resumable through `specialist_resume`); the viewer simply stops listing
finished work.

### 3.9 Liveness belongs to the host process, verified

A native activation runs **inside the dispatcher's own process** — the Pi extension's activation
host or the Claude plugin's MCP server (§2.3). An activation dispatched before that process started
therefore cannot still exist: it was disposed with the host it belonged to, and no terminal fact
survives in the transcript because the process died mid-run.

**verified on live data (2026-11-29):** `%5` (`xtrm-xt-claude-25nn`, pid 763695) reported
`pr-reviewer XTRM-1137` running, dispatched 2026-11-27T10:44:21Z by a process that started
2026-11-27T13:14:58Z. The row is a ghost: nothing can service it, and `specialist_resume` has no
activation to resume. The join now drops any edge whose `resumedAt ?? dispatchedAt` precedes the
pane's host start by more than 5 s, reading the start from `/proc/<pid>/stat` field 22 against
`/proc/stat`'s `btime` (the same pid the pane already reports as `piPid`, or the Claude process pid).
An unreadable `/proc` drops nothing.

This rule is deliberately narrow. It does not judge silence: a live host whose activation has been
quiet for a day is still its host's activation (that is the `idle` verb, §3.4), and the escalation
recorded under `%7` (`XTRM-1156`, open `escalate_to_coordinator` since 2026-11-28T01:16:28Z, host
alive) is shown as blocked, because it genuinely waits for an answer.

## 4. Parity: the runtime's wording and the viewer's dot

### 4.1 The wording stays canonical, and stays off the row (R2)

The runtime's strings are the only labels the surface may show, and after R2 they appear in three
places only: the row's tooltip, the row's accessible label, and the activation header (`T4`). The
row itself shows no marker and no verb.

### 4.2 Every string, where it comes from

| what | value | source | where the viewer shows it |
|---|---|---|---|
| marker | `◐◓◑◒` spinner, `●`, `!`, `✓`, `✕` | `specialist-display.ts:207-220` | header only |
| verb | `starting running waiting needs reply escalated settled failed stopped idle blocked` | `specialist-display.ts:185-196` | tooltip, label, header |
| metrics | `2m14s 3 turns 12.3k`, `asked 19s`, `idle 42s` | `specialist-display.ts:248-266`, formats `:142-176` | tooltip, label, header |
| work ref | `issue_ref ?? bead_id ?? issue_id ?? —` | `specialist-display.ts:98-100` | the row (#3 slot) |
| identity | `specialist:shortId` (8 chars), plugin prints the full uuid in its pane row | `register.tsx:244`, `index.mjs:377-380` | tooltip, label, header |
| fleet header | `Specialists · N running`, ` • ` in the plugin, `blocked` prefix `! ` | `register.tsx:211-219,270`, `specialist-display.ts:274-295` | not used: there is no group (§3.6) |
| ask kind | `question`, `escalation` | `native-host.ts:2251` | label/header only |

### 4.3 Native state → the viewer's dot (the required table)

Specialists source for the state, `src/lib/status-dot.ts` for the dot. "Drawn" follows
`SIDEBAR_DOT_SHOWN`.

| native activation state | specialists source | viewer `AgentStatus` | dot | drawn | label |
|---|---|---|---|---|---|
| `starting` | `native-host.ts:2735` | `working` | `bg-accent viewer-pulse` 1.6 s | yes | Working |
| `running` | `native-host.ts:2261` | `working` | same | yes | Working |
| `running`, silent > 30 s (runtime prints `idle`) | `specialist-display.ts:229-239` | `quiet` | `bg-ink-muted` | yes | Quiet 42s |
| `needs_reply` | `native-host.ts:2251` | `attention` | `bg-accent viewer-fade` 1.8 s | yes | Needs you |
| `escalated` | `native-host.ts:2251` | `attention` | same | yes | Needs you |
| `settled` | `native-host.ts:2978,3412` | — the row is gone (R9) | — | — | — |
| `failed` | `native-host.ts:3281,3355,3889` | `error` | `bg-danger` | yes | Failed |
| `stopping` (transient, dispose in flight) | `native-host.ts:4192` | `working` | pulse | yes | Working |
| `stopped` | `native-host.ts:4210` | — the row is gone (R3, R9) | — | — | — |
| `waiting` | declared `types.ts:157-167`, never assigned | — not produced | — | — | — |
| `uncertain` (settlement status, lease state) | `types.ts:318` | `unknown` | hollow `ink-muted` ring | yes | Unknown |

Two consequences, stated so nobody reads them as omissions:

- **`waiting` never appears as a row.** It has no assignment site in the native host, and the
  operators' R9 removed the only derived path to it (`settled` → `waiting`). The dot table keeps the
  mapping for completeness; no live code path reaches it.
- **A nest disappears entirely when it has nothing live.** A dispatcher whose activations have all
  settled draws no chevron and no circle, exactly like a pane that never dispatched.

### 4.4 What the row does not show, and why

Model and thinking level are in the dispatch payload, and the worktree, session id and attempt id
are in the activation transcript — none of them is on the row. At 224 px of content the row holds
a name, a work ref and a dot; two `executor` rows stay apart by work ref (measured in `T3`), and
everything else is one level in: tooltip, accessible label, header.

## 5. The sidebar view

### 5.1 Disclosure

**proposal, revised by the operator (2026-11-29, R8):** a chevron immediately after the
dispatcher's own name — the position and rule the session and window rows already use
(`SessionTree.tsx`, `GroupRow`): 14 px, `ink-faint`, chevron click toggles only, row click still
selects. The chevron points right while the nest is folded.

**The count moved off the right cluster.** The operator: "the count of the specialists shoud go in
the second line of the dispatcher row, after the folder metadata, possibly inside of a circle with
the number inside, making sure the circle is no bigger than the folder icon." So: a `12px` circle
(`size-3`, 1 px `--x-border`, the number at 9 px tabular, 8 px above nine) on the dispatcher's metadata
line, after the repository (the folder glyph was removed on 2026-12-15). The metadata line is 16px, so
the circle fits its line height and adds nothing to the row's height. The right cluster ends at the
`14px` dot slot (`size-3.5`). That is why the pane's dot and every child's dot share one x column
again — the earlier count span pushed the pane's dot left of the column the agent rows use (measured
before the change: pane dot centre 238 → 245 with the count, child dot centre 245).

**The count is the unfinished work, and nothing else is a row.** The operator found the first
version misleading on the live preview: `corefix` showed `14` while every one of the fourteen had
finished at 11:15–14:06 and only two were still live when they were stopped (`%31`, 2026-11-29).
Verified against the runtime's terminal view (`sp ps --json --include-terminal`: all fourteen `done`,
none `stopped`). The answer is R9 (§3.8): the circle counts the nest's rows, and the nest holds only
live and blocked activations — so a dispatcher whose work has all settled draws no chevron and no
circle at all, exactly like a pane that never dispatched.

**Folded by default, always.** The operator: "the dropdown of the specialists has to be folded by
default." No nest opens itself, a live child included: the count circle and the dispatcher's own dot
carry the state, and the operator opens what they want to read. An explicit open persists in the
sidebar's existing localStorage preferences (`{ closed, open }`, keys `p:<paneId>` — §7 item 6). The
disclosure carries `aria-expanded`; the count is in the row's accessible name.

A pane with no activations keeps no chevron and no count — the row is what it is today.

### 5.2 Geometry: one full level below the dispatcher, connector on its text column (R6)

The operator rejected the first geometry: `C` (2026-11-29, §8.1). The children were drawn at the
dispatcher's own text column, which put the connector on the window's indent edge (16 px) and read
as if the nest hung off the window row, not off the agent row. The children must be **one full
indent step deeper than the dispatcher pane**, and nothing of the nest may sit in the window's
indent column.

Measured from the row box (`T5`):

| # | part | value | x | what sits there |
|---|---|---|---|---|
| 1 | row box padding | `px-2` | 8 | row edge |
| 2 | window text (level 2) | `8 + 8` | 16 | the window name — nothing of the nest sits here |
| 3 | pane text (level 3) | `16 + 8` | 24 | dispatcher name · **the connector's 1 px vertical** |
| 4 | child text (level 4) | `24 + 8` = `(4−1) × 8 + 8` | 32 | specialist name, one `INDENT_REM` right of the line |
| 4b | arm gap | `4` = `--sp-gap` | 28 → 32 | the arm's right edge stops at 28; the name starts 4 px later |
| 5 | dot slot | `size-3.5` = 14 | right − 8 − 14 | 6 px dot centred |

- The child is a real level-4 row: `--row-indent` for level 4 is 24 px, plus the row's own 8 px
  padding gives 32 px — the same arithmetic the session, window and pane rows already use, so the
  child aligns with the tree's own indent ladder rather than with an ad-hoc inset.
- Connector: 1 px `--x-border` down from the dispatcher row's bottom edge **on the dispatcher's
  text column** (24 px), with **a rounded elbow per child** (`R6 D`): a 4 px arm with a 4 px
  bottom-left radius that **ends 4 px clear of the child's name** — arm right edge at 28 px, name
  left edge at 32 px, the gap the operator asked for (`R7`) — at the row's centre (`y = 12` of a
  24 px row). The hairline never touches the text. Between two children a hairline carries on from one elbow into the next; the last
  child ends on its own elbow, so no line continues below it. Each attachment therefore reads as a
  corner at 1x in both themes, unlike a single bracket whose only corner is at the end.
- A pane at level 2 (single-pane window, `flatten()` in `src/lib/tree.ts`) puts its text at 16, so
  its connector sits on 16 and its children's text at 24: the rule is relative to the dispatcher's
  own text column, never a fixed inset.
- `--row-indent: (level − 1) × 8 px` (`INDENT_REM = 0.5`, `src/components/sidebar/geometry.ts`).

### 5.3 Child row content (R1, R2, R5) — revised 2026-12-12

The operator's ruling (2026-12-12, refined 2026-12-15): a specialist activation reads like an
interactive `xt` session in the same sidebar, not as a smaller, quieter row. It therefore takes the
pane row's grammar — two lines when no issue title is present, three with one (`ROW_TWO_LINE`, 44 px or
60 px, `rounded-lg`, `py-1`), the same `text-row` name (14 px / 19.6, medium) and the same dot column —
and carries its own facts:

```
pr-reviewer  act:9a61d0c4                         4m  ⚑
claude-sonnet-4-5 · core-sp-executor-core-2829   XTRM-1190  #2277
```

- **Line 1**: the specialist at `text-row` in medium weight, then the **activation id** — `act:` plus
  eight hex characters, `shrink-0`, the whole id in its tooltip. The id is what tells two activations
  of one specialist apart (operator 2026-12-12); the work ref moved to the tooltip and the accessible
  label. It wears the **role's own size, weight and ink** (`text-xs font-medium text-ink`, in mono)
  rather than a quieter token of its own, and the row carries **no role word** — the nest is the
  specialist's, and repeating `Specialist` on every row of it was noise (operator, 2026-12-12). The
  **status slot** (`specialist-row-activity`) is the trailing identity slot: the activation's real
  elapsed duration (`RowElapsed`, compact `42s` / `4m` / `1h05m`, from `dispatchedAt` to settlement or
  now, never the last-write timestamp) followed by the compact status mark at the row's right edge, in the pane's dot column.
  The status word is only in the mark's tooltip and the row's label. No metrics as status words.
- **Line 2 (optional)**: the Substrate **title**, alone at `text-xs text-ink-muted` with `truncate`,
  one line, omitted entirely when unavailable (operator, 2026-12-15). Never a placeholder.
- **Metadata line** (`specialist-row-line2`): the model (`activation.model`, `text-xs text-ink-muted`),
  a muted middle dot, and the worktree's last segment (no folder glyph), truncating. No age: the row's
  tooltip still carries the runtime's verb, metrics, turns and spend (§4.4). At the trailing edge the
  Substrate key as plain monospaced `text-2xs font-medium text-ink-muted` text (no pill or background),
  then the linked PR last and right-aligned.
- **The mark** is `SidebarDot` fed by `activationStatus`, inside the status slot at the row's right
  edge, in the pane's dot column, so a child's dot and its dispatcher's sit on one vertical line. A
  state that draws no mark (idle/waiting) draws no empty slot either.
- **Not carried**: the host glyph (an activation has no host of its own — it runs in its dispatcher's)
  and the count circle (it has no children). Neither has a meaning here.
- **The height is held at two lines** (`min-h-11`, 44 px): the host may not report a model yet (a
  starting activation), and an empty line would collapse the row and make the list jump.
- **Issue presence while Substrate knows something about the row** (operator, 2026-12-15, refined
  2026-12-15): the issue it holds as a claim, else the one it last journaled. The **id** is plain
  monospaced text in the muted ink on the metadata line before the PR (`specialist-row-issue-pill`),
  no pill or background; the **title** is the optional middle line at `text-xs text-ink-muted` with
  `truncate`. Rows without a title are 44 px; with one, 60 px. Pane rows carry the same pair
  (`pane-row-issue-pill`, `pane-row-issue-title`).
- **The pane name loses the launcher prefix** (`displayAgentName`, `src/lib/format.ts`): the
  `<repo>-xt-<provider>-` prefix repeats the session's repo and the provider on the row's line, so the
  row prints what is left (`market-data-xt-claude-MMD-6755-card-worker` → `MMD-6755-card-worker`) and
  keeps the full name in the tooltip. Only an exact own repo + provider prefix is stripped. Data: `server/issue-presence.ts` —
  `sb journal feed` (latest entry per `participantId` and per `activationId`) and one cached
  `sb issue show` per candidate ref for the title and claim; a live claim (`expiresAt` in the
  future, not released) beats the journal entry, an expired one falls back to it, and an issue shown
  once stays (sticky) until a newer claim or journal entry replaces it — a claim that expires with
  nothing after it no longer empties the line.
- **The issue's PR badge** (XTRM-1307, after t3code's `ThreadLinkBadge` and `pullRequestIcons`): when
  Substrate links a PR to the shown issue, t3code's glyph-and-number mark rides the metadata line after
  the repo and before the specialist count (`pane-pr-pill` / `specialist-pr-pill`): the state icon
  (`GitPullRequestArrow` open, `GitPullRequestDraft` draft, `GitPullRequestClosed` closed, `GitMerge`
  merged, `size-[0.75rem]`) followed by `#N`, in the state's own ink — `text-pr-open` (emerald),
  `text-pr-draft` (zinc), `text-pr-closed` (red), `text-pr-merged` (violet), the `--x-pr-*` tokens held
  to 3:1 as marks by `contrast-check.mjs`. No pill box. The state is GitHub's actual one: an `observed`
  Substrate state is used as read, an `assumed` one is re-read from `gh pr view` (60 s cache, fail-open
  to Substrate's record); while the badge still rests on Substrate's creation-time record its tooltip
  says `reported, not verified`. Link when the PR carries a URL; absence renders nothing.
- **No last-write age** (operator, 2026-12-15): the row shows no age derived from `lastWriteAt` or
  `lastActivityAt`; an elapsed duration is shown only when a real start exists — a specialist
  activation's `dispatchedAt` (`RowElapsed`, ticking each second) — and pane rows show none because the
  sidebar payload exposes no turn start.
- **A collapsed group counts what it hides** (XTRM-1307, t3code's project folder): a collapsed session
  row shows its agent count, a collapsed window row its pane count, in place of the hover `+` (the `+`
  takes its width; the count goes invisible on hover/focus). Beside the name it also rolls its hidden
  rows' state up in the sidebar's own dot language (`groupRollup` in `src/lib/status-dot.ts`,
  `group-rollup-dot`): the shield for an ask (`attention`), the danger dot for a failure (`error`), the
  pulsing accent dot for work in progress (`working`), in that priority (t3code's folder dot); idle,
  waiting, quiet and unknown hidden rows draw nothing. Pane agents and their nested activations count.
- **Selection** is `bg-selected`, the same as a pane row, and opens the read-only activation (§5.6).
- The mockup (`docs/design/mockups/specialists.{html,css,js}`) draws this row: `T2`, `T5`, `M1`.
- The elbow (`.sp-row::before`) is unchanged; its corner starts at the first line's height.

### 5.4 Many activations, `T3`

Nine children under one dispatcher, opened by hand, in the plugin's own order (`orderedOf`, `register.tsx`):
blocked first, then live, then the rest. Every state that can reach a row is visible at once:
`attention` (blocked), `working` (running, starting), `quiet` (silent 42 s), `error` (failed).

At the pane row's density the block is 432 px rather than 216 px. Nine children plus two panes still
fit a 1440×820 pane; a longer list scrolls the tree, the chevron folds the block, and the count circle
on the dispatcher is the number of children. No new container, no special case.

### 5.5 Keyboard and screen reader

- Each child is a `role="treeitem"` with `aria-level="4"`, `aria-posinset`, `aria-setsize`,
  `aria-selected`, and `aria-expanded` on the dispatcher. The dot is `aria-hidden` and its word is
  inside the row's label, so nothing is announced twice.
- Roving tabindex is unchanged: one tabbable row. `→` on a dispatcher with activations expands
  (already the tree's rule), `←` collapses, `↑/↓` move into and out of the child block, `Enter` /
  `Space` selects, `Shift+F10` opens the row menu.
- The row's label reads `executor, CORE-2834, specialists running 3m02s 6 turns 88k, act:…` — role,
  work and the runtime's wording, in that order, and no glyph names.
- A settled child is announced `Waiting`; an idle agent row is announced `Idle` today, so the two
  surfaces speak the same words.

### 5.6 Selecting a child, `T4`

A child row selects; the main pane replays the activation's transcript. The header is the surface
for the runtime's wording: marker, `specialist:shortId`, verb, work, metrics, then the dispatcher,
the activation id, the child session id and the worktree read from the transcripts.

Below the header sits the action bar (§9.1), one row, only the controls the state allows:

| state | controls |
|---|---|
| `needs_reply` / `escalated` | the ask's text, a textarea, **Send** (disabled until non-empty) |
| `starting` / `running` / `stopping` | **Stop**, after a confirm that names the activation and says the session is disposed |
| `failed` | **Retry** |
| `settled` / `stopped` / `waiting` | a prompt field and **Resume** |

A refusal keeps the host's own words ("activation is not running", "no pending ask") in a line under
the buttons; the view re-reads the activation after every action rather than predicting the result.

A blocked row read from the transcripts alone has no ask id, so it cannot be answered: the view then
shows the ask as text and says answering needs the runtime's control channel, instead of offering a
box that could never send. Resume and Stop still work there, because they name the activation only.

### 5.7 Mobile, `M1`, `M2`

390 px: the sidebar is the screen. The nest, the elbow, the 24 px rows and the dot are unchanged;
the name truncates and the work ref keeps its column. Selecting a child replaces the tree with the
transcript and a back control. The dot's animations already respect `prefers-reduced-motion`.

### 5.8 The activation's row menu (operator, 2026-12-12)

A child row opens the same Base UI menu as a pane row (right-click, long press, `Shift+F10`), and its
items act through the runtime's control channel (§9.1), never through a guess:

| Item | Offered when | Effect |
|---|---|---|
| Open activation | always | the read-only activation in the main pane |
| Copy activation id | always | the whole `act:` id |
| Reply to the ask… | blocked, with an ask id | opens the activation, where the reply box lives |
| Resume… | `settled`, `stopped`, `waiting` | opens the activation, where the prompt lives |
| Retry activation | `failed` | `retry` on the host |
| Stop activation… | live or blocked | `stop` with the reason `stopped from the viewer`, after a confirmation; the danger item, last |

- Reply and Resume need text, so they open the activation instead of asking in a 264 px menu; the menu
  never hosts an input.
- Every action posts to `/api/activation/action` and re-reads discovery; a timeout is reported as an
  unknown outcome (it may still apply), never as a refusal.
- No menu where the row is not local (`localActions` false) or the transport has no writes — the same
  rule every other row menu follows.
- A blocked row read from transcripts alone carries no ask id, so it offers Stop and not Reply
  (§9.1, the `%31` case).

`npm run test:specialists` asserts the row and the menu at 1440 and 390 in both themes (208 checks):
the two-line anatomy, no role word, the name then the id, the id at the role's size, weight and ink, the
model and the repository on line 2, the dot in the pane's column, and — on the mocked host — that the
menu opens, copies the whole id, offers Reply with an ask, offers Stop last, and that Stop posts `stop`
with the viewer's reason for that activation.

## 6. Cost on the 10 s poll

Measured on this host against the live viewer (read-only `GET /api/sessions`) and the transcripts:

| item | cost | note |
|---|---|---|
| baseline `GET /api/sessions` | 1.9 ms median (30.2 / 2.4 / 1.9 / 1.7 / 1.7), 8 108 bytes | the poll as it is today |
| cold parse of the 8 live pane transcripts | 722 ms total, `%0` alone 90.7 MB / 535 ms | the viewer's existing parse, not added here |
| full rescan of cached events for dispatch calls | 8.84 ms for 19 calls | rejected: too much for a 10 s tick |
| incremental filter over the newest entries | 0.005 ms per poll (0.11 ms per 20 reps) | the shape Phase 2 must use |
| activation-transcript discovery | 3.6–4.2 ms cold (511 dirs, 168 `-sp-`, 192 stats), ~0 warm | cache with a 60 s revalidate |
| cold parse of the activation transcripts in the measured set | 51 files / 31.4 MB / 135 ms (≈2.6 ms median each) | paid once per file; settled files never change again |
| host status read (one socket connect per pane with rows) | 0.3–0.9 ms, 300 ms deadline, 3 s cache, one in-flight call per pane | §9.1; an unreachable host leaves the transcript reading untouched |

So the join adds **microseconds per poll** plus a one-off parse per new activation file, and the
visibility rule of §3.8 does not add cost: the set is bounded by the dispatcher's own dispatch
calls (21 today), and every settled file is stat-only afterwards.

## 7. Phase 2 changes, as built

1. `server/specialists.ts` (new): the join of §3.1–§3.7. It tails each dispatcher transcript from a
   stored byte cursor (`appendedLines`), so a poll reads only the appended lines — never
   `ParsedFile.events`. Tool names are matched on their base (`/specialist_[a-z_]+$/`), so the Pi
   extension's `specialist_dispatch` and the Claude plugin's
   `mcp__plugin_specialists_specialists__specialist_dispatch` produce the same edge. The result
   payloads (`dispatch`, `stop`, `resume`, `retry`, `result`) and the two Pi wake cards
   (`specialist_settled`, `specialist_ask`) supply the dispatcher-side facts of §3.3; the child
   transcript supplies phase, turns, tokens, model and the open `ask_coordinator`
   (`escalate_to_coordinator`) call that carries `needs_reply` (`escalated`). Tool names are the
   names the hosts register — `specialist_stop_activation`, not a shortened form
   (`src/tools/specialist/activation.tool.ts:778`, `config/pi-extensions/native-specialists/index.mjs:3079`);
   the ask tools come from `src/activation/ask-tool.ts:53-54`. One index of
   `~/.pi/agent/sessions` (60 s TTL, only dirs containing `-sp-`) attributes each activation to its
   transcript (§3.7), and edges survive a transcript replacement in the same pane.
2. `src/shared/specialists.ts` (new): the runtime's own vocabulary and strings — `phase`,
   `activationVerb`, `activationMarker`, `activationMetrics`, `formatElapsed`, `formatSpend`,
   `formatTurns`, `activationId`, plus `activationStatus` (§4.3) and `activationLabel` (§5.5). No
   label is invented; each carries its `specialists` source citation.
3. `src/shared/types.ts`: `ViewerAgent.specialists?: SpecialistActivation[]`, and
   `ActivationPayload` for the read-only view.
4. `server/api.ts`: `GET /api/activation?p=<paneId>&id=<act:…>` → the activation, its dispatcher,
   and that activation's own transcript events (`activationEvents`, through the existing
   `normalizeEvent`). 404 when the id is not under that pane.
5. `src/lib/tree.ts`: `SpecialistNode`, keys `a:<paneId>:<activationId>`, `FlatRow["level"]`
   `1|2|3|4`, children at the pane's own level + 1, and the disclosure default of §5.1 read from
   `phase` (not from the dot).
6. `src/components/sidebar/SessionTree.tsx` and `Sidebar.tsx`: the chevron and count on the
   dispatcher row, the child rows (`sp-row`/`sp-last`, 24 px, `aria-level` one below the
   dispatcher), and `localStorage` `{ closed, open }` — an explicit open is remembered as well as a
   close, because the default is phase-derived and would otherwise reopen a nest the operator
   closed.
7. `src/components/ActivationView.tsx` (new) with `src/lib/api.ts#fetchActivation`: the thread of one
   activation, polling every 5 s while it is live, with the action bar of §5.6 (reply, stop, retry,
   resume) calling `activationAction`.
8. Geometry: `.sp-row::before` draws the 4 px arm with the 4 px corner on the dispatcher's text
   column (`left: var(--row-indent)`); `.sp-row:not(.sp-last)::after` continues the hairline at
   `top: 12px`.
9. Tests — 16 of these were new at Phase 2: `test/specialists.test.ts` (strings, the
   §4.3 mapping, the join for a Pi and a Claude dispatcher, rejected dispatch, stop/result,
   resume-lifts-stop, blocked) and `test/specialist-nest.test.ts` (levels, default, explicit close,
   ordering, promoted pane at level 3), and the two live defects found in the preview: the Claude
   `specialist_stop_activation` name (Pi and Claude transports) and the host-process rule of §3.9.
10. `server/specialists-control.ts` (new): host discovery, the `status` client (3 s cache, one
    in-flight call per pane, 300 ms deadline), `overlayRows` and `finalizeHostStatus`, and
    `actionForPid`. Wired into `server/discover.ts#discoverAsync` after the transcript projection.
11. `POST /api/activation/action` in `server/api.ts`: the write guard, shape validation, the
    404/409 guards of §9.1, and the host's refusal codes mapped onto HTTP.
12. Tests — 8 new in `test/specialist-control.test.ts` (channel round trip, timeout, liveness by PID
    and start tick, the overlay's precedence and ask attachment, the re-applied visibility rule, an
    unreachable host leaving the projection untouched, action routing and refusal codes).
13. Validation: `./node_modules/.bin/tsc --noEmit` clean; `vite build` clean; `node --test` 549
    pass; `scripts/specialists-check.mjs` 148/148 checks at 1440 and 390 in both themes
    (37 per viewport/theme: disclosure, folded by default, the count circle's line and size, chevron
    position, three 24 px rows, aria level and label, name at +8 px, connector on the dispatcher's
    text column, arm gap ≥ 4 px, 4 px radius, 1 px hairline, continuation at 12 px, shared dot
    column, settled child dotless with its slot, fold/unfold, ArrowDown, Enter opens the view, the
    ask and its reply box, Send disabled until answered, the reply and stop payloads the view posts,
    Back, no overflow, no console error).

## 8. Operator rulings (2026-11-29) and open items

### 8.1 Recorded

- **R1** child row: one line, 24 px. Accepted as built.
- **R2** equal treatment: no marker glyph and no state word on the row; the same dot the launcher's
  agent rows use, in the same slot, with the same colours and animation. Mapping in §4.3; the
  runtime's wording moves to tooltip, label and header. `D2` (the 220 ms marker frames) is void.
- **R3** visibility: live plus resumable until stopped; no time window. Row disappears when the
  runtime disposes the activation. `stopped` still derives from the dispatcher transcript (D1).
- **R4** no orphan group; a native dispatch always has a dispatcher; the dispatcher-less case was
  the deprecated `sp run` path; rotation keeps the nest by process lineage (§3.7), and an
  unattributable activation after a restart is not shown.
- **R5** child name on the dispatcher's text column, elbow on the indent edge. Superseded by
  `C`/`R6`: the first build read as a window-level indent.
- **R7** the elbow must not touch the specialist name: the arm's right edge stays at least 4 px
  left of the name's left edge (28 → 32 px), the connector stays on the dispatcher's text column
  and the child text stays one `INDENT_REM` right of it. Gate check in §7.7, both themes, 1440 and
  390.
- **R6** the children take one full indent level below the dispatcher pane (`C`): connector's
  vertical on the dispatcher's own text column (24 px), child text one `INDENT_REM` right of it
  (32 px), nothing in the window's column (16 px). **A rounded elbow per child** (`D`), the last
  child ending on its elbow with no line below, same 1 px `--x-border` and 4 px radius (§5.2).
- **D1** dispatcher-side stop/result fact wins over an error-terminated child transcript;
  `failed` is the fallback.
- **R9** only live and blocked activations keep a row (operator, on the live preview 2026-11-29);
  `settled` and `stopped` leave the fold, the count follows the rows, and a nest with nothing live
  disappears (§3.8, §5.1).
- **R8** the operator's row ruling on the preview (2026-11-29): every nest is **folded by default**
  (the earlier rule that opened a nest while a child was live is withdrawn); the count moves from
  the right cluster to a `12px` circle on the dispatcher's metadata line, after the repository (the
  folder glyph was removed 2026-12-15), fitting the line height; the pane's status dot therefore sits
  in the same column as every agent row's dot again; the work ref sits on the metadata line before the
  PR (moved off line 1 on 2026-12-15) (§5.1, §5.3, `T1`, `T2`).

### 8.2 Open

1. **Lifecycle control.** The operator: "the transcript way for managing them is quite weak, what if
   we wanted to manage their lifecycle just as we do with normal xt workers?" The transcript join
   can *read* a dispatch and its fate, but it cannot *act*, and it cannot prove a fact the host did
   not write (a stop issued from the CLI or the extension's own UI leaves no transcript entry). The
   honest answer is that managing specialists needs a control channel into the runtime, not more
   transcript parsing; §9 records the shapes that channel could take and why this PR stays read-only.

## 9. Follow-ups and non-goals

- **Non-goal:** the deprecated `sp run` CLI path (dispatcher-less activations). Out of scope.
- **Non-goal:** `observability.db` (`~/.local/share/specialists/observability.db`). It has no
  dispatcher column, and the operator ruled the transcripts are the source.
- **Non-goal:** `sp ps` on the poll path (6.2–10.8 s, no dispatcher field) and any Substrate
  provenance read (~1.0–1.5 s per call, remote).
- **Non-goal:** dispatch (starting a new activation) and steer (redirect a running one). The action
  bar covers the four verbs the host serves for an existing activation: reply, stop, retry, resume.
- **Non-goal:** any control on the 10 s poll. The poll reads; actions are explicit requests.
- **Known limitation, not introduced here:** `resolveSessionFile` picks the newest file in a cwd
  directory, so two panes sharing a cwd can resolve to the same transcript. The attribution rule of
  §3.7 refuses to nest across a shared cwd for the same reason.
- **Follow-up:** XTRM-1183 (specialists in the agent graph) reuses the join of §3.1–§3.2; the dot
  mapping of §4.3 is the same table for any specialist surface.

### 9.1 Managing a specialist's lifecycle, as built (operator, 2026-11-30)

The transcript join reads what the host wrote. It cannot act, and it cannot prove what the host did
not write: a stop issued from the CLI or from the extension's own UI leaves no entry, so the row
survived until the transcript happened to record one (the `%31` case of §3.9). Lifecycle control
needs a channel into the runtime, not a better parser. The operator approved building it —
*"yes please, we want it: build it, document it in specialists help surface and docs, then wire it
here for us"* — and it now exists in both repositories.

**The channel (verified, `~/dev/specialists` PR #592).** Every native activation host serves one
unix socket per process: `$XDG_STATE_HOME/specialists/control/<pid>.sock` (directory `0700`, socket
`0600`, `$SPECIALISTS_CONTROL_DIR` overrides the directory), with a `<pid>.json` record carrying the
process start tick, so a reused PID cannot hand a client a stranger's socket. One request per
connection, newline-delimited JSON, `v: 1`; verbs `ping`, `status`, `stop`, `resume`, `retry`,
`reply`; refusals carry `not_found`, `invalid_state`, `bad_request`, `unsupported_version`. `status`
answers from the live registry, so it is authoritative rather than reconstructed. Reads answer while
one mutation runs; mutations are serialized per host. The server is `unref`'d and unlinks its socket
on close or process exit. `sp control status|stop|resume|retry|reply` is the operator surface, and
the host is reachable from both frontends because the channel is started by the Pi extension, the
MCP v2 server and `src/server.ts` after construction — never by the constructor, so tests write
nothing into the home directory; `SPECIALISTS_CONTROL=0` disables it.

**Why a socket and not the CLI as a subprocess** (rejected): `sp stop <activation>` costs 6–10 s per
call (measured for `sp ps --json`), needs the CLI's own view of which host owns the activation, and
gives no state back, so the row would still be re-derived from transcripts. Asking the dispatcher
agent to stop it (rejected) turns a deterministic operator action into a model turn with no ordering
guarantee.

**The read overlay (verified in this tree).** `server/specialists-control.ts` asks the host that owns
a pane's process (`piPid ?? panePid`, the same rule as §3.9) for `status` once per 3 s, one in-flight
call per pane, 300 ms deadline. Where the host answers:

- the host's `state`, `last_activity_at`, turns, spend, model, thinking level, session id and
  worktree replace the transcript's reading;
- an open ask is attached from the host (`asked_at`, `kind`, `body`, `message_id`) — the transcript
  cannot see an ask the host raised after the last write, and cannot see one that was answered;
- an activation the host no longer lists is dropped: the host disposed of it, which is exactly the
  stop the transcript never records.

Where the host does not answer — no socket, a timeout, a refusal — the transcript projection stands
unchanged. A broken channel must never delete a live nest from the screen, so absence is evidence
only when the host answered. The visibility rule of §3.8 runs again after the overlay, because the
overlay can turn a transcript-live row into a settled one.

**The action path (verified in this tree).** `POST /api/activation/action` takes
`{ paneId, activationId, action, … }`, requires the write guard every mutating route uses, validates
the pane and the id's shape, refuses an activation the discovery does not attribute to that pane
(404) or a pane with no host (409), then forwards the verb and maps the host's refusal codes onto
HTTP (404 `not_found`, 409 `invalid_state`, 502 transport). The viewer never speaks to a host it
cannot address, and the UI never predicts an outcome: it re-reads the activation after the action.
