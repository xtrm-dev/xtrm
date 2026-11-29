# Specialists in the sidebar: a dispatcher holds its activations

**Status:** Phase 1 design note, for the lead's review and the operator's approval. No code
is written. Phase 2 (server, client, tests, gate, PR) starts only after approval.
**Contract:** XTRM-1062 rev 2 (parent epic XTRM-1078). **Author:** specnest. **Date:** 2026-11-29.
**Mockup:** `docs/design/mockups/specialists.html?f=T1` — frames `T1`–`T5`, mobile `M1`–`M2`,
params `?w=390`, `?theme=light|dark`, `?f=<frame>`.
**Shots:** `docs/design/shots/XTRM-1062/xtrm-1062-<frame>-<theme>.png`.
**Verified against:** `~/dev/specialists` @ `c17901a9` (2026-11-20) and the live transcripts on
this host between 13:20 and 15:10 UTC on 2026-11-29, plus viewer `c92c84be`. Every statement
below is marked **verified** (read it in source or in live data), **inferred** (follows from
what is verified but was not observed directly), or **proposal** (a design choice to approve).

---

## 1. Summary of the proposal

1. The sidebar gains one row class: a **specialist activation**, drawn only as a child of the
   pane row of its dispatcher. **verified** the relationship exists in the runtime and in the
   dispatcher's own transcript; nothing else in the tree changes shape.
2. The dispatcher row gains a **disclosure chevron** after its name (the position and click
   rule the session and window rows already use) and a **count** in the right cluster before
   the status dot. Default: expanded while any child is live, collapsed otherwise; an explicit
   toggle wins and persists in the sidebar's existing store. **proposal**
3. The nest is a **rounded elbow** on the dispatcher's text column: children start at the x
   where the dispatcher's own text starts, exactly as Linear nests a sub-issue. Geometry in
   §5.2, measured from the row box: connector on the indent edge, content on the text column.
   **proposal**, derived from `packages/pi-viewer/src/components/sidebar/geometry.ts`.
4. The **data source is the session transcripts**, not `observability.db`, and the join is
   read from the **dispatcher's** transcript: every `specialist_dispatch` tool call and its
   result carry `activation_id`. **verified** on a Pi dispatcher (14 admitted activations,
   1 rejection) and on a Claude dispatcher (6 activations), §3.
5. The activation's **state comes from its own transcript** (a normal Pi session file): a
   pending `ask_coordinator` tool call is the blocked state, the last turn's stop reason is the
   settled/failed state, and an active activation whose newest entry is older than 30 s is
   `idle` — the runtime's own threshold on the runtime's own event basis, so the sidebar cannot
   contradict `specialist_status`. **verified** against three live activations, one blocked
   activation and 37 long tool calls, §3.3–§3.4.
6. **Every string the row paints is a runtime string**, copied from `specialist-display.ts`
   and its two front ends. §4 is the parity table; the row shows marker, specialist, verb and
   work ref, and the activation header adds the canonical metrics line. **verified** sources,
   **proposal** which subset the sidebar paints.
7. Cost on the existing 10 s poll: **< 0.1 ms** steady state per poll, one **3.6–4.2 ms**
   directory scan per minute, one **2.6 ms** parse per new activation. **verified by
   measurement**, §6. The join must be incremental; a full rescan costs 8.84 ms per poll and
   is rejected.
8. Activations whose dispatcher pane is not live go into one bottom group headed by the
   plugin's own header computed over that group's rows (`Specialists · 1 running`), not into a
   pane that has no row. **proposal** with the wording and the counting rule **verified** from
   the runtime and the plugin.
9. A pane that starts a new transcript (`/new`, `/clear`) keeps its edges through an in-memory
   per-pane carry-over; a sibling-file backfill is rejected because a cwd directory can hold
   another pane's transcript. Residue: after a viewer restart that spans a rotation the earlier
   activations appear unnested, not lost. **verified** on live directories, §3.7.
10. Out of scope, stated so it is not mistaken for a gap: read-tier activations that run in
   place under the dispatcher's own cwd, activations dispatched from a CLI or another host
   (§3.6), any control (reply, steer, stop), and the `observability.db` surface.

---

## 2. What the live data holds

### 2.1 Storage, verified

An activation runs in its own Pi session. That session is an ordinary Pi transcript, in the
same store the viewer already reads:

```
~/.pi/agent/sessions/<encodeCwd(worktree)>/<ISO-ts>_<pi-session-uuid>.jsonl
```

**verified**: `act:cea309f9-a5b` (CORE-2829) runs as
`…/--home-dawid-dev-core-.xtrm-worktrees-core-sp-executor-core-2829--/2026-11-29T11-15-16-033Z_01a22704-31c1-7060-8b3e-33fe80d8405a.jsonl`,
header `{"type":"session","version":3,"id":"01a22704-…","cwd":"/home/dawid/dev/core/.xtrm/worktrees/core-sp-executor-core-2829"}`,
383 entries. `sessionIdFromFile()` already returns that uuid, and `encodeCwd()` already
computes the directory slug (`packages/pi-viewer/server/discover.ts`).

The directory name is derivable: a write-capable activation runs in
`<main checkout>/.xtrm/worktrees/<repo>-sp-<role>-<issue>`
(`~/dev/specialists/src/activation/workspace-lease.ts:116,187`). **verified** against every
matched activation in §3.

The store is small enough to enumerate: 508 session directories, 192 transcript files under
the 168 directories whose name contains `-sp-`. **verified** by `readdir` on this host.

A Claude dispatcher's own transcript is `~/.claude/projects/<cwd-slug>/<session-uuid>.jsonl`
and its file stem equals the viewer's `ViewerAgent.sessionId` for that pane. **verified** for
panes `%0`, `%33`, `%5`, `%11` against `/api/sessions`.

### 2.2 What the activation transcript does not contain, verified

The activation's own transcript carries **no link back**: zero occurrences of `act:`, of the
dispatcher session id, or of `specialist_dispatch`. The host creates the session with tool and
model options only — no session name, no parent id, no metadata entry
(`src/activation/native-host.ts:2419`, `baseSessionOptions`). So the edge cannot be read from
the child; it must be read from the dispatcher. That single fact decides the whole design.

### 2.3 What the dispatcher transcript contains, verified

**Pi** (`~/.pi/agent/sessions/--home-dawid-dev-core-.xtrm-worktrees-core-xt-pi-corefix--/2026-11-29T11-00-18-595Z_01a226f6-….jsonl`,
904 entries): each `specialist_dispatch` call is an assistant part
`{type:"toolCall", id:"call_c54f653f1aec4ce0ad375939", name:"specialist_dispatch", arguments:{specialist, issue_ref}}`
and its answer is a `toolResult` entry whose text block is JSON:

```json
{"status":"dispatched","activation_id":"act:9a61d0c4-341","specialist":"executor",
 "bead_id":"CORE-2834","issue_ref":"CORE-2834","state":"starting","access":"write",
 "resolved_model":"…","turn_count":0,"step_contract":{…}}
```
Key set: `access, activation_id, bead_id, build, chain_reference, elapsed_s, issue_ref,
purpose, resolved_model, specialist, state, status, step_contract, thinking_level, turn_count`.
A refusal returns `{"status":"rejected","reason":"SPECIALIST_DISPATCH_REJECTED…","detail":{…}}`.
The same dispatcher made 41 `specialist_*` calls and received 16 wake messages.

**Claude** (`~/.claude/projects/-home-dawid-dev-xtrm--xtrm-worktrees-xtrm-xt-claude-threadlead2/45139127-….jsonl`,
1792 entries): the same edge in the MCP shape, tool name
`mcp__plugin_specialists_specialists__specialist_dispatch`, input `{specialist, issue_ref}`,
result `tool_result` with the identical JSON (6 activations today).

**Inferred from §2.3 and confirmed in §3:** the edge is one join over the dispatcher
transcript, and the shape is the same in both runtimes; only the envelope differs.

### 2.4 What the dispatcher transcript does not contain, verified

- **No `pi_session_id`, no `worktree_path`** in either the dispatch result or the
  `specialist_status` result. Those fields exist on the runtime's `ActivationView`
  (`src/tools/specialist/activation.tool.ts:78-127`) but the compact projection the front ends
  receive omits them. The child transcript is found by **worktree slug + creation time**
  (§3.3), not by an id.
- **A Claude dispatcher gets no wake card at all**: 0 `specialist_ask`/`specialist_settled`
  entries, and no `specialist_status` poll in that whole transcript. A Pi dispatcher does get
  them (`specialist_settled`, `specialist_ask`, wake types the viewer already treats as turn
  openers, `packages/pi-viewer/server/session.ts:663`). **Consequence:** a state source that
  depends on wake cards silently fails on the Claude side, so the design uses the child
  transcript instead.

---

## 3. The join, precisely

### 3.1 Edges

For each live pane, over the **dispatcher's** transcript, incrementally:

1. take new entries only (the server already tails files through `FileCache`/`parseSessionFile`);
2. keep assistant `toolCall`/`tool_use` parts named `specialist_dispatch` or
   `mcp__plugin_specialists_specialists__specialist_dispatch`, remembering `id`, `specialist`,
   `issue_ref`, and the entry timestamp;
3. match the result by `toolCallId`/`tool_use_id` — never by string search of the raw line,
   which also matches tool schemas and skill text (**verified**: the naive grep finds 15 calls
   but the structured match is what yields `activation_id`);
4. keep `{activation_id, specialist, work, dispatchedAt, paneId}`; ignore `status:"rejected"`.

**verified**: 15 Pi calls → 14 activations, 1 rejection; 6 Claude calls → 6 activations; each
activation appears exactly once, and no cross-pane duplicate was found.

### 3.2 Child transcript

`activationId → pi_session_id` comes from the matched child file, found by:

- slug from the worktree path implied by the payload (`<repo>` from the dispatcher's cwd,
  `<role>` = `specialist`, `<issue>` = `issue_ref ?? bead_id`), falling back to a scan of the
  `-sp-` directories;
- the file whose creation time is the smallest one **after** the dispatch timestamp, one file
  per activation directory. **verified** on all 20 activations: creation ≈ dispatch + 20 s,
  before the tool result.

**inferred:** a resume keeps the same session file (the host reuses the session), so the edge
survives resume and retry without new state.

### 3.3 State from the child transcript

**verified** signatures on live files:

| observation | meaning | evidence |
|---|---|---|
| last entry is an assistant `toolCall` `ask_coordinator`/`escalate_coordinator` with no `toolResult` | the activation waits for its dispatcher: `needs_reply` / `escalated`, displayed `blocked` | `act:b6f7e7e6-a29` (XTRM-939): ask at 00:46:55, answer 00:52:31 |
| last assistant turn `stopReason:"stop"`, no open tool call | turn ended: `settled` once the dispatcher has a `specialist_settled` or `specialist_result` fact | all 14 Pi activations |
| `stopReason:"error"`, empty content | abnormal end; **do not** promote it to `failed` without a runtime fact — a stopped activation also leaves this shape | 3 of 6 Claude-side pr-reviewer rows were stopped this way while the native state was `stopped` |
| newest entry within 30 s | the live state; older than 30 s, an active state reads `idle` | `DISPLAY_IDLE_AFTER_S = 30`, `displayIdleS()` (`specialist-display.ts:51-55`, `:178-182`) |

Precedence, **decided** as D1 in §8.1: the dispatcher-side terminal facts win — a
`specialist_stop` result
(`{"status":"stopped", …, "cancelled_asks":[…]}`) or a `specialist_result` (`{"status":
"completed"|"failed"|…}`) overrides a child-transcript `error`. **verified** both payload
shapes; **inferred** that this is enough to keep `stopped` and `completed` distinguishable
without a status poll.

### 3.4 Idle is the runtime's own rule, verified

**verified** the runtime never shows `running` for a silent activation either:

- `activationDisplayStateVerb` turns any active state into `idle` once
  `displayIdleS(view) > 30` (`specialist-display.ts:229-239`), and `displayIdleS` is
  `now − lastActivityAt` in whole seconds (`:178-182`, threshold `:51-55`).
- `lastActivityAt` is refreshed at the top of `onSessionEvent` for **every** Pi session event
  (`src/activation/native-host.ts:2906`), and the events it handles include
  `tool_execution_start` and `tool_execution_end` (`:3006`, `:3011`). So during a tool call the
  clock starts at the call, not at the last message.
- The transcript is written on the same boundaries: a tool call writes one assistant entry at
  its start, its result one entry at its end. **verified by measurement**: of 37 tool calls in
  today's activation transcripts that took 25–900 s, **36 wrote zero entries** between the call
  and its result — the longest is a 291 s `bash` call. So a 60 s test run makes the runtime read
  `idle 41s` (its own designed meaning: silent, not stopped) and makes the transcript's newest
  entry 41 s old at the same moment.

**inferred:** the two agree to within one message, because the runtime refreshes on
`message_start` while the file entry lands at `message_end`; a single long streamed message can
read up to one message behind in the sidebar. The threshold, the state vocabulary and the
meaning of the word are identical, which is what the row must not contradict.

### 3.5 What this join cannot know, verified

`waiting` is never assigned by the native host (`grep` finds no assignment in
`src/activation/native-host.ts`; it survives only in the display maps and in
`RESUMABLE_STATES`, `src/activation/registry.ts:94`). An attempt id, elapsed time per turn,
token spend and the result summary are not in the child transcript either. Anything the
sidebar wants beyond state must come from a runtime string already in the transcripts —
otherwise it is invented, and this note does not propose it.

### 3.6 Activations with no dispatcher transcript

A CLI or another-host dispatch has no dispatcher pane and no readable edge. **proposal:** such
activations stay invisible here and `sp ps` keeps owning them; the note records this as a
non-goal rather than guessing an owner.

### 3.7 A pane that starts a new transcript: the rule

**verified** a dispatcher pane can rotate its transcript under the viewer: the viewer resolves a
Pi pane's file as the newest one in its cwd directory (`server/discover.ts`) and a Claude pane's
file from the per-process registry, so a new session in the same pane (`/new`, `/clear`) changes
`ViewerAgent.sessionId`. **verified** on this host that cwd directories do hold several
transcripts — 65 Pi session directories and 11 Claude project directories have more than one file
— and that dispatcher worktrees are among them: two sessions in
`-home-dawid-dev-specialists--xtrm-worktrees-specialists-sp-pr-r…` dispatched 14 and 7 times, and
`-home-dawid-dev-xtrm--xtrm-worktrees-xtrm-xt-pi-dz18` holds three sessions with 3 dispatches
each.

**Rule (adopted; reviewable):** edges are read from the pane's **current** transcript, and the
edge set is carried **in memory per pane** across a `sessionId` change, so a rotation while the
viewer runs loses nothing — the poll is 10 s and the carry-over is a map entry, not a read.

**Rejected: a sibling-file backfill.** A cwd directory can also hold the transcripts of a
*different* pane in the same worktree (two panes on one branch is normal), so scanning siblings
can attach another pane's activations to this pane. A wrong edge is worse than a missing one.

**Residue, stated:** after a viewer restart that spans a rotation, the activations dispatched by
the earlier session are not nested — they remain visible in the bottom group (§5.5) as long as
they are inside the visibility window. Nothing is lost except the parent link, and the rule needs
no read to be honoured.

**Out of scope, noted:** `resolveSessionFile` picks the newest file in a cwd directory, so two
panes sharing a cwd can resolve to the same transcript. That is a pre-existing viewer limitation,
not introduced here.

---

## 4. Parity table: every string, where it comes from

Sources: `~/dev/specialists/src/tools/specialist/specialist-display.ts` (the runtime's own
display strings, SPECIALISTS-4365), the Pi extension
`~/dev/specialists/config/pi-extensions/native-specialists/index.mjs`, and the Claude plugin
`~/dev/specialists/plugins/specialists/hooks/register.tsx`.

### 4.1 State markers

| marker | when | source | sidebar |
|---|---|---|---|
| `◐ ◓ ◑ ◒` | state `running`/`starting` and not idle; frame advances every 220 ms | `specialist-display.ts:51-55`, `:207-220` | paints the same four frames at 220 ms for live children; `prefers-reduced-motion` pins `◐` |
| `●` | every other state | same | paints `●` |
| `!` | the activation has an open ask, any state | same | paints `!` in the accent ink |
| `✓` | state `settled` | same | paints `✓` |
| `✕` | state `failed` | same | paints `✕` in the danger ink |
| `○` | wake card for `asked`/`escalated` | `index.mjs:171-192` | not painted (wake cards are messages, not rows) |

### 4.2 State verbs

| verb | state that produces it | source | sidebar |
|---|---|---|---|
| `starting` `running` `waiting` `needs reply` `escalated` `settled` `failed` `stopped` `idle` `blocked` | `DISPLAY_STATE_VERBS` | `specialist-display.ts:185-196` | paints the verb verbatim |
| `blocked` | the activation has an ask, whatever its state | `:229-239` | paints it, accent ink |
| `idle` | active state, no entry for 30 s | `:229-239`, `:51-55` | paints it |
| `stopping` / `uncertain` | fall through to the state name itself | `:229-239` (`?? state`) | paints `stopping` / `uncertain` verbatim; `uncertain` is a settlement status, not a display state (`src/activation/types.ts:318`) |

The Claude plugin's fallbacks differ and are **not** copied: it joins with ` • `, uses
`waiting <elapsed>` for an ask and prefixes blocked with `! ` (`register.tsx:211-219`,
`:288-297`). Both front ends prefer the runtime's display block when present
(`register.tsx:160-192`, `index.mjs:339-395`), so the runtime string is the canonical one.

### 4.3 Metrics, work ref, header

| string | shape | source | sidebar |
|---|---|---|---|
| metrics | `2m14s 3 turns 12.3k` — elapsed, turns, spend | `specialist-display.ts:248-266`, formats `:142-176` | not on the row (no room, §5.3); on the activation header, unchanged |
| metrics, idle | `idle 42s` | same | same |
| metrics, ask | `asked 2m41s` | same | on the header; the row carries `blocked` |
| work ref | `issue_ref ?? bead_id ?? issue_id ?? —` | `:98-100` | row, right-aligned |
| fleet header | `1 running`, `N blocked` (blocked counts rows with an ask, so the three sum) | `:274-295` | bottom group header, `Specialists · <header>` |
| identity | `specialist:shortId`, short id = 8 chars of the activation uuid | `register.tsx:244`; `index.mjs:377-380` uses the full uuid | row shows `specialist` only; the short id and the full `act:` id live in the row tooltip, its accessible label and the header (§5.3) |

---

## 5. The sidebar view

### 5.1 Disclosure

- A chevron `▾`/`▸` sits **immediately after the dispatcher's name**, the position and rule the
  session and window rows already use in `SessionTree.tsx`: 14 px, `ink-faint`, and a chevron
  click toggles only (**verified** current behaviour: `GroupRow`'s chevron toggles; the row body
  selects).
- The **count** is the number of activations the row holds, in the right cluster before the
  status dot — the slot the window rows already use for a count (**verified** `Row`'s right
  cluster in `SessionTree.tsx`). `T1`, `T2`.
- **Default (proposal):** expanded when any child's display verb is `running`, `blocked` or
  `idle`; collapsed otherwise. An explicit toggle always wins, persists in the sidebar's
  existing `localStorage` entry (`{closed:[…]}`, key `sp:<paneId>`), and a state change never
  overrides it. Rationale: exactly one child class here is genuinely live, which is what makes
  the disclosure worth having.

### 5.2 Geometry: the elbow, from the dispatcher's text

Measured from the row box (row `px-2` = 8 px; `--row-indent` = (level − 1) × `INDENT_REM`,
`INDENT_REM = 0.5rem` = 8 px; `packages/pi-viewer/src/components/sidebar/geometry.ts`):

| level | indent | text x |
|---|---|---|
| session | 0 | 8 |
| window | 8 | 16 |
| pane (dispatcher) | 16 | **24** |
| specialist row | 16 + elbow | marker 30, text 42 |

- **Connector:** 1 px `--x-border` **on the indent edge** (x = 16 for a level-2 dispatcher,
  x = 8 for a level-3 one), an **8 px elbow** with a **4 px** bottom-left radius landing on the
  child's content start (x = 24). It starts at the dispatcher row's bottom edge and stops at the
  last child's centre (`y = 12` of a 24 px row), so the tree reads as one bracket, not as a
  stack of hanging lines. **proposal**; the elbow is a single pseudo-element on the block, so
  nine children cost one hairline.
- **Child row:** 24 px high (`h-6`), `gap 6px`, marker slot 12 px, text `text-xs` 12/16. No
  child row owns a disclosure or a status dot; its state is the marker and the verb.
- The result is the Linear sub-issue indent the operator asked for: the child's text starts
  exactly where the dispatcher's text starts. `T5` renders the guides at 8 / 16 / 24 / 30 / 42.

### 5.3 Child row content

`[marker] [specialist] [verb] … [work]`, left to right, all runtime strings (§4).
**proposal**, with the measured constraint that drives it: at the 264 px default the row has
224 px of content, and `pr-reviewer` + `settled` + `XTRM-1190` + slots already consume 200 px
(`executor` fits with 60 px spare). Four candidates were measured in the mockup: painting the
short id truncates the specialist name to `exec…` even at the default width, and painting the
metrics truncates both. So:

- the **specialist name is the flexible slot** (it is what the operator dispatched by) and the
  work ref is `shrink-0`;
- the **activation id** (short and full) goes to the row's `title`, its accessible label and
  the activation header — not the row;
- the **metrics** line goes to the header, where the runtime's own string fits unchanged (`T4`).

At 220 px (the sidebar's minimum) the name truncates and everything else stays.

### 5.4 Many activations, `T3`

Nine children under one dispatcher, every row 24 px, no scrollbar at 1440×820. Order is the
plugin's `orderedOf` (**verified** `register.tsx`): rows with an open ask first, then live rows,
then the rest. Visibility window (**proposal**): every non-terminal activation plus every
activation dispatched in the last 24 h — no invented "N more" label, because the runtime has no
such string. Two `executor` rows are distinguishable by their work ref; when role and work are
both identical, the row tooltip carries the ids.

### 5.5 Activations with no live dispatcher

**proposal:** one bottom group under the tree, header `Specialists · <fleet header>` (the
plugin's own string and separator). The header counts **only that group's rows**, with the
runtime's exclusive rule applied to the subset — `N running`, `N waiting`, `N blocked`, where
`blocked` is a row with an ask and `idle` stands for an empty group (`specialist-display.ts:274-295`,
`register.tsx:270`). Same 24 px child rows, count and chevron in the right cluster. This keeps
the operator's mental model — a specialist belongs to a dispatcher — while never inventing a
parent row. `T3` shows it with `Specialists · 1 running` over its single `executor` row.

### 5.6 Keyboard and screen reader

- Rows are `role="treeitem"` with `aria-level` = dispatcher level + 1, `aria-posinset`,
  `aria-setsize`, and the existing roving tabindex — children join the same flat sequence
  **immediately after** their dispatcher, which is what a tree expects (**verified**: `Sidebar`
  keeps one tabbable row and `SessionTree` navigates by index).
- `→` expands a collapsed dispatcher, `←` collapses or moves to the dispatcher, `↑`/`↓` walk
  through children, `Enter` opens the activation view, `Shift+F10` opens the row menu.
  **proposal** — the same keys the tree already implements for groups.
- The dispatcher's `aria-expanded` and its accessible label carry the count
  (`… , 3 specialist activations`); the child label is
  `${specialist}, ${verb}, ${work}, ${metrics}` — the four runtime strings, in the runtime's own
  order, so a screen reader hears the same sentence the fleet report prints.
- A child row is never a live region: the marker animates, the label does not.

### 5.7 Selecting a child, `T4`

A child selects; the main pane replays that activation's own Pi transcript, read-only, with the
same header the runtime prints (marker, identity, verb, work, metrics) plus the dispatcher, the
activation id, the session id, the worktree and the transcript path, all read from the join.
**proposal**; the read-only banner states whose session it is.

### 5.8 Mobile, `M1`, `M2`

390: the sidebar is the screen. The nest, the elbow and the 24 px rows are unchanged; the
dispatcher row keeps its chevron and count. Selecting a child replaces the tree with the
read-only transcript and a back control.

---

## 6. Cost on the 10 s poll

Measured on this host, 8 live panes, viewer on `127.0.0.1:5199` (**verified**):

| step | measured | when |
|---|---|---|
| baseline `GET /api/sessions` | 1.9 ms median (30.2 / 2.4 / 1.9 / 1.7 / 1.7), 8 108 B | every 10 s, today |
| incremental filter of a dispatcher's new entries | **0.005 ms** per poll (0.11 ms per 40 new entries) | every 10 s |
| full rescan of all cached events (all 8 transcripts, incl. a 90.7 MB one) | **8.84 ms** per poll for 19 calls | rejected |
| activation directory discovery (`readdir` 508 + 192 `stat`) | **3.6–4.2 ms** cold | once per 60 s revalidate |
| activation child parse | **2.6 ms** median per activation (51 files / 31.4 MB cold in 135 ms) | once per activation, then `stat` + delta bytes (0 while settled) |
| **added per poll** | **< 0.1 ms** steady; ≤ 4 ms on the revalidate tick; 2.6 ms once per new activation | — |

Design constraints that follow (**proposal**):

- the join is **incremental in the server**, keyed by transcript offset — never a re-scan of
  `ParsedFile.events` on the poll path (8.84 ms proves it);
- no subprocess, no `sp ps`, no `observability.db` read, no network call on the poll path —
  `sp ps --json` measured 6.2–10.8 s and carries no dispatcher field anyway; the Substrate
  binding costs ~1.0–1.5 s per call and is historical (XTRM-1181 §2.3);
- discovery is cached for 60 s and invalidated by a new dispatch edge, not by the poll;
- the child transcript parse reuses `parseSessionFile`'s `FileCache`, so a settled child costs
  one `stat`.

---

## 7. Phase 2 changes, for approval

**Server** (`packages/pi-viewer/server`):

1. `specialists.ts`: incremental dispatcher-edge extractor (both envelopes), child resolution by
   worktree slug + creation time, child state derivation, terminal-fact precedence.
2. `discover.ts`: attach `specialists?: SpecialistActivation[]` to `ViewerAgent` for panes that
   dispatched, from an edge map keyed by `paneId` that survives a `sessionId` change (§3.7); a
   bottom-level `orphans` array on the sessions payload.
3. `types.ts`: the activation shape — id, specialist, work, verb, marker, metrics, access,
   dispatchedAt, sessionId, worktree, state.

**Client** (`packages/pi-viewer/src`):

4. `tree.ts`: child rows under their pane, level + 1, `sp:<activationId>` keys, ordering and the
   visibility window; children are visible only when the dispatcher is expanded.
5. `SessionTree.tsx`: the chevron, the count, the elbow block, the 24 px row, the disclosure
   store, the keyboard rules, the labels.
6. `App.tsx`: the activation view for a selected child (reuses the transcript renderer), the
   read-only banner.

**Tests:** join tests over fixture transcripts for both envelopes (dispatch, rejection, resume,
stop with `cancelled_asks`, result); state-derivation tests for blocked/settled/failed/stopped;
tree tests for level, ordering, disclosure default and persistence; a cost test asserting the
poll path never re-parses an unchanged transcript.

---

## 8. Decisions and open questions

### 8.1 Decided after the lead's review (recorded)

- **D1 — `stopped` vs a transcript `error`.** A dispatcher-side terminal fact
  (`specialist_stop` or `specialist_result`) wins over an error-terminated child transcript;
  when no such fact exists the row shows `failed`. Accepted as proposed (§3.3).
- **D2 — animation.** Parity wins: the runtime's 220 ms four-frame sequence on running rows, and
  `prefers-reduced-motion` pins `◐` (§4.1).
- **D3 — transcript rotation.** Edges come from the pane's current transcript plus an in-memory
  per-pane carry-over; a sibling-file backfill is rejected (§3.7). Reviewable.

### 8.2 Open for the operator

1. **Row subset.** I propose marker + specialist + verb + work, with the id and metrics one
   level in (tooltip, label, header). The alternative is a two-line 40 px child row that paints
   metrics on the row — more information, half the children visible in a 700 px tree.
2. **Visibility window.** Is "non-terminal + dispatched in the last 24 h" right, or should
   settled children disappear as soon as their wake card is read?
3. **Orphan group.** Keep it (proposal, §5.5), or hide CLI-dispatched activations entirely?
4. **Child alignment.** The operator raised an alignment question with the lead; not yet
   answered here. §5.2 fixes the child's text x to the dispatcher's text x and §5.3 fixes the
   slot order — if the answer changes either, only the mockup and those two sections move.

---

## 9. Follow-ups and non-goals

- XTRM-1183 (specialists in the agent graph) reuse this join: the edge is the same, only the
  projector differs.
- Read-tier activations that run in place under the dispatcher's cwd have no separate worktree
  directory (`workspace-lease.ts:107` returns `{worktreePath: cwd}`), so slug-based discovery
  cannot resolve them. They are a follow-up, not a Phase 2 requirement, and the note does not
  claim them.
- No control surface: the viewer never replies, answers, steers, resumes or stops an activation.
