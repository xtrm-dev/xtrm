# Specialists in threads: lifecycle events as agent rows

> **Status:** §4 revised 2026-12-02 by operator ruling — a specialist event is an **agent row**
> (the presence row's component, with the intercom card's two-party grammar), not the 24 px line
> this note first proposed and XTRM-1208 shipped — and **revised again 2026-12-03** after an audit
> of the first revision against the shipped UI. That revision took its values from
> `ui/bubble.tsx`'s *default* props, which no rendered bubble uses, and from a redrawn intercom
> card; it also invented body copy for events that carry none. §4 now carries only measured
> values, §4.3 records what the first revision got wrong, and §7.2 records the operator's four
> decisions. The shipped line is recorded in §9 as built. Mockup:
> `mockups/specialist-events.html`, frames R1 (the three existing shapes), T1 (rows between
> turns), T2 (in-turn, a failure and a stop), M1 (390).

**Status:** approved by the operator 2026-11-30 ("ok, approved"), after five revisions on the
operator's rulings (no invented icon/font/weight; rows not nested in a turn; the ask addressed to the
dispatcher; the actor leads the row; the dispatch is its own row). **Built twice:** the 24 px line in
XTRM-1208 (§9 records it) and the agent-message row in XTRM-1300 (§10 records it, and it is the row
this note now specifies).
**Scope:** how a specialist's lifecycle appears in a thread's timeline, next to the agent's
own turns. The read-only nest in the sidebar is XTRM-1062; this note covers the reading
surface, not the tree.
**Mockup:** `docs/design/mockups/specialist-events.html` · shots in
`docs/design/shots/XTRM-1062/events-*.png`.
**Rule for every claim below:** **verified** (measured on live data, command cited once),
**inferred** (follows from code), **proposal** (mine, needs a ruling).

---

## 1. Summary

1. A specialist event is an **agent message, not a card** (proposal). The intercom card exists
   because a peer message is rare and its body is the point. A specialist produces a dispatch, a
   reply, a block, a settle and a stop per activation — around ten entries for one pr-reviewer run
   — so the same card repeated ten times would bury the conversation it is supposed to annotate.
   The row borrows the agent turn's skeleton and draws a bubble **only where the event records
   prose** (§4.1); a dispatch or a finish is a header and a meta row.
2. The rows are the runtime's own words: **dispatched**, **asked**, **escalated**, **finished**,
   **failed**, **stopped**, **resumed**, **retried** (§3.4). The ask is addressed to the
   **dispatcher**, never to the operator: the operator's ruling is "a specialist doesn't 'need me',
   but the dispatcher", and the native extension already says `asked` in its wake card
   (`config/pi-extensions/native-specialists/index.mjs`, `WAKE_VERB`).
3. Every event, dispatch included, is one **standalone row in the thread** at its own timestamp
   (operator ruling: "corefix dispatched pr-reviewer can be an independent row, please, in the
   normal thread, same style as the other events"). Later events arrive while the dispatcher is
   idle and **wake** it, so they sit between turns, where an intercom card lands; the dispatch row
   sits at the call's time. The turn keeps its tool call untouched — the app renders every tool
   call that way — and the lifecycle row is the separate, lighter fact (§5).
4. One gap is real: a Claude dispatcher writes no wake cards, so an ask or a settle in a Claude
   pane has no durable thread record; the control socket's ask list and the live status supply it
   while the host runs (§7.1).
5. Each row is a standalone row in the thread at its own timestamp, never inside a turn's
   activity run (§5); consecutive rows of one activation fold locally into `N events`.
6. Cost: zero new reads. The events are already in `ParsedFile.events`; rendering adds no request
   and no parse (§6).

---

## 2. What the thread already shows

**Verified.** A run of the viewer against a live Pi dispatcher (`%31`, transcript
`/home/dawid/.pi/agent/sessions/--home-dawid-dev-core-.xtrm-worktrees-core-xt-pi-corefix--/2026-11-29T11-00-18-595Z_01a226f6-8022-7222-9e49-c3f107b0032d.jsonl`)
renders each `specialist_dispatch` call as a generic tool call: a monospace tool name, a chevron,
and the raw JSON input behind it. Forty-one specialist tool calls sit in that one transcript, all
rendered the same way as any `bash` call.

**Verified.** The same transcript carries sixteen `custom_message` wake cards (`specialist_settled`,
`specialist_ask`) whose `content` is already prose ("`! pr-reviewer:act:0320ec83-595 failed
XTRM-901`"). The viewer treats those custom types as turn-opening (`WAKE_CUSTOM_TYPES`,
`packages/pi-viewer/server/session.ts:663`) and renders them as ordinary user text — the card's
wordings, not the runtime's structured fields.

**Inferred.** So today a specialist's life is legible only to a reader who knows that a tool call
named `specialist_dispatch` started it, that a JSON blob carries `activation_id`, and that a
later custom message is the settle. Nothing links the two, and the thread reads as tool noise.

---

## 3. The events, and where each one comes from

### 3.1 The operator's four classes

> "all events: agent x dispatched specialist y, specialist messages to its agent, specialist errors
> or warnings, specialist stops/closures"

### 3.2 Source per class (**verified** unless marked)

| Event | Source entry | Shape |
|---|---|---|
| dispatched | assistant `toolCall` `specialist_dispatch` | input `{specialist, issue_ref, model_override?}`; result JSON `{status:"dispatched", activation_id, specialist, issue_ref, state, access, resolved_model}` |
| told (answer) | assistant `toolCall` `specialist_reply` | input `{message_id, body}`; result `{status:"replied", …}` |
| told (steer) | `specialist_steer` | input `{activation_id, message}` |
| asked / escalated | Pi `custom_message` `specialist_ask` | `details {activationId, attemptId, specialist, beadId, issueRef, kind: question\|escalation, body}` |
| finished | Pi `custom_message` `specialist_settled`; else `specialist_result` / `specialist_status` results | `details {activationId, specialist, issueRef, outcome: completed\|failed, error?}`; result JSON `{status: completed\|failed\|uncertain, output}` |
| stopped | `specialist_stop_activation` | result `{status:"stopped", cancelled_asks:[…]}` |
| result read | `specialist_result` | the output text — **not** an event; it is reading, not lifecycle |

**Verified on a Claude dispatcher** (`%33`, transcript
`~/.claude/projects/-home-dawid-dev-xtrm--xtrm-worktrees-xtrm-xt-claude-threadlead2/45139127-3ec1-4083-a2ce-585321b9b353.jsonl`):
tool names arrive as `mcp__plugin_specialists_specialists__specialist_*`, dispatch and stop results
are present, and there are **zero** wake cards — a blocked specialist never appears in a Claude
thread until the coordinator answers it.

### 3.3 The bound on volume

**Verified.** One corefix transcript: 41 specialist tool calls (16 dispatches, 15 status polls,
a handful of results and stops) across 904 entries. **Inferred:** the lighter the line, the more of
these the thread can carry; a card per call is out of the question, and status polls are not events
at all (§3.4, last row).

**Verified, Claude side:** wake is a Channel push or an `asyncRewake` hook exit — a prompt to the
model, not a transcript entry — so `asked` and `finished` have no durable Claude record. The
live socket (§7.1) is the only truthful source there.

### 3.4 Which native states are events

| Native state | Event row | Why |
|---|---|---|
| dispatched, `starting`/`running` | **dispatched** | the edge exists; state is the row's tail |
| `needs_reply` | **asked** | addressed to the dispatcher, not the operator; tone accent |
| `escalated` | **escalated** | the specialist escalated past its dispatcher; tone accent |
| `settled` (result `completed`) | **finished** | terminal, quiet tone |
| `settled` (result `failed`/`uncertain`) | **failed** | terminal, danger tone; body = the error |
| `stopped` | **stopped** (proposal) | a closure the operator performed; must be visible, else the row vanishes without trace |
| `starting` → `running` → idle | nothing | a spinner in a past turn would lie about "now" |
| `specialist_status`, `specialist_result` reads | nothing | reading is not a lifecycle event |
| `specialist_resume`, `specialist_retry` | **resumed** / **retried** (proposal) | they reopen a finished activation; the thread should show the reopen next to the finish |

**Proposal:** the row set is exactly `dispatched`, `asked`, `escalated`, `finished`, `failed`,
`stopped`, `resumed`, `retried`. Eight rows, each a word the runtime already uses: `asked` /
`escalated` / `finished` / `failed` from the Pi wake card's `WAKE_VERB`
(`config/pi-extensions/native-specialists/index.mjs`), `resumed` / `retried` from the tool results
`specialist_resume` and `specialist_retry` return. The coordinator's answer is its own
`specialist_reply` call, so it needs no line: it is already a tool row in the answering turn.

---

## 4. The row: an agent row (**proposal, replaces the merged 24 px line**)

**Operator ruling, 2026-12-02 (verbatim):** "the lifecycle lines work need to be edited, it doesn't
fit the overall design. i now believe they should be treated the same as other xt agents, so same
component, visual, slightly adapted to respect what specialists do, so the other events. now they're
out of line, too different etc." The merged `SpecialistEventRow` (24 px, 14 px leading slot, no
monogram, no mark) is therefore **withdrawn as a proposal**: it invented a row shape next to the two
the app already has. What follows reuses an existing one.

**Audit, 2026-12-03.** The first agent-row revision was checked against
`packages/threads` at `a72aa4b4`. It took the bubble from `ui/bubble.tsx`'s default props
(`rounded-xl px-3 py-2 text-sm leading-relaxed`) although neither rendered bubble uses them, drew
the operator message with a tile it does not have, redrew the intercom card as a header above a
bubble, and filled bubbles for verbs that record no text. Every value below is the class the app
actually renders; §4.3 lists the corrections.

### 4.1 Anatomy

A lifecycle event is an **agent message**. It takes the skeleton of an agent's turn in the thread
(`src/components/ChannelView.tsx:237-292` with `src/components/ui/message.tsx`), the two-party grammar
of the intercom card (`src/components/IntercomCard.tsx`) and the bubble a message draws
(`src/components/ui/bubble.tsx`). Revised after the operator's review of the first draft (2026-12-02):
"the role not displayed? the activation? the bubble? you've got the time on the right, yet we put that
things under the bubble for messages, the alignment must be respected, the cloud size as well."

```
[24] corefix → pr-reviewer  Specialist  ●  act:9a61d0c4
     14:06 · dispatched XTRM-1188                     ⌄

[24] pr-reviewer  Specialist  ●  act:9a61d0c4
     ┌────────────────────────────────────────────┐
     │ The diff touches App.tsx after the base    │
     │ moved. Rebase, or review against the merge │
     │ base?                                      │
     └────────────────────────────────────────────┘
     14:09 · asked XTRM-1190                          ⌄
```

Two shapes, one component: a header and a meta row, with a bubble only when the event records
text. The dispatch above has none — the call in the turn already carries it (§5) — the ask does.

| Part | Source | Value |
|---|---|---|
| tile, 24 × 24 | `ChannelView.tsx:29-35` `AgentMark` | `size-6 shrink-0 rounded-md bg-control font-mono text-2xs text-ink-muted`, `mt-0.5`, `monogram()` from `src/lib/format.ts` — the **specialist's**, always, so two dispatches of one specialist read alike and two specialists never share a tile |
| header line | `ChannelView.tsx:242-246` + `IntercomCard.tsx:104-107` | one line at `text-xs` (**11.52 px**, `src/styles.css:357`) with `gap-2` (8 px). Reading order (operator, 2026-12-12): the role word `Specialist` at `text-ink-muted`, the specialist's **name in the chip**, the `StatusDot`, the **activation id** in `font-mono text-2xs` (10 px) `text-ink-faint`, then `ArrowRightIcon` `size-3` (12 px) `text-ink-muted` and the dispatcher at `text-ink-muted` — `Specialist pr-reviewer act:9a61d0c4 → corefix` on every verb. The specialist leads every row, so the id sits on the party it identifies and never trails a dispatcher name; the 2026-11-30 actor rule is withdrawn |
| role and name | `RoleChip.tsx` (styling) | The role word `Specialist` is plain `text-xs text-ink-muted`; the **name carries the chip** (operator, 2026-12-12): `inline-flex h-4 rounded-[4px] bg-control px-1.5 font-mono text-2xs font-semibold text-ink` with `truncate` (16 px, mono 10 px, ink tone so the name stays the brightest token). `RoleChip` itself is unchanged and stays the app's role pill in the turn header |
| bubble | `ui/bubble.tsx` at the radius the app renders | `w-fit max-w-[80%] rounded-lg border border-transparent px-3 py-2.5 text-[0.875rem] leading-relaxed`, surface `bg-inset/70`: **10 px** radius (`rounded-lg`, this app's `--radius-lg` at `src/styles.css:321`; the operator message and the intercom card both render it), **14 px** text (the operator message's `text-[0.875rem]`, `ChannelView.tsx:160`; `text-sm` is 13 px here), the intercom's padding. Not `rounded-xl`: that is `BubbleContent`'s unused default |
| meta row | `ChannelView.tsx:196-205` (the operator's action row) | **under** the bubble, left-aligned with the bubble's left edge, `xtrm-meta flex items-center gap-1.5 text-xs tabular text-ink-muted` (11.52 px): `stamp(at)` (day-aware, `src/lib/format.ts`), the verb, the work ref in `font-mono` 11 px, then the chevron. Never right-aligned against a bare row |
| state mark | `StatusDot.tsx` + `src/lib/status-dot.ts` | **one** mark, the 6 px dot in the header (§4.2). The intercom's `CircleCheck` is a *delivery* mark, a different fact; drawing both would show `finished` as a green dot and a green check — two marks for one state |
| chevron, 12 px | `src/shell/icon.tsx` `chevronRight` | opens the activation view — **only on rows that open something**: `dispatched`, the live row, `asked`, `escalated`. `failed`, `finished` and `stopped` carry **no** chevron: a terminal row would open a panel whose only content is the row again. The body is never behind the chevron; it is inline or absent |

**Narrow, ≤ 639 px — the app's own adaptation.** The header wraps to a second line instead of
truncating (`flex-wrap`), and the meta row keeps its order. The bubble keeps `max-w-[80%]`, the
same cap the operator message and the intercom card use at every width; it does **not** expand to
the full column. Measured at 390 px: no span truncates and nothing right-aligns against the edge.

**Tones inside the bubble, not new surfaces.** `failed` draws the bubble in the danger tone
(`bg-danger/10`, `text-danger`) and carries no chevron; `stopped` draws it muted (`text-ink-muted`);
every other event uses the standard inset surface. The bubble is where an event's words live, so the
words are visible without a click — the operator's objection to the earlier design was precisely that
the words sat in a panel nobody had a reason to open.

**Body policy.** A bubble appears exactly where the event records prose: `asked` (the question),
`escalated` (the escalation), `failed` (the reason). `dispatched`, `resumed` and `retried` are the
tool call itself and record no separate sentence; `finished` and `stopped` record an outcome word,
not text. `specialistEventBody` in `src/shared/specialist-events.ts` is the single source for this,
and the note's earlier mockup copy ("Dispatched to review XTRM-1188.", "Completed: one blocker…")
is withdrawn: the runtime never wrote it.

### 4.2 States and tones — the dot, never a new glyph

| Event | Dot status | Token (existing) |
|---|---|---|
| dispatched, resumed, retried | `working` at rest | `bg-accent` |
| running (the live row only) | `working` | `bg-accent viewer-pulse` |
| asked, escalated | `attention` | `bg-accent` (fade on arrival) |
| finished | `waiting` | `bg-success` |
| failed | `error` | `bg-danger` |
| stopped | `unknown` | `bg-ink-faint/30` |

**Verified.** Every entry is a literal from the `STATUS_DOT` table in `src/lib/status-dot.ts:13-21`.
The hollow ring (`border border-ink-muted/75 bg-transparent`) is `SIDEBAR_DOT['unknown']`, the
sidebar's variant, not the thread's; the first revision of this section mixed the two tables and
mapped `waiting` to grey, which the thread never draws. The animations are `viewer-pulse` (1.6 s)
and `viewer-fade` (1.8 s), both suppressed under `prefers-reduced-motion`. The pulse marks the
**live** row only (`pulse={row.live === true}`); every past `working` row draws `bg-accent` at rest,
so scrollback never animates. No new hue, icon, font, weight or size: the scale is
`--text-xs: 0.72rem` and `--text-2xs: 0.625rem` (`src/styles.css:357-360`), one medium weight, and
the only icons are `arrowRight`, `chevronRight` and the marks the app already has. **Operator rule
(2026-11-30):** "do not invent new and non-fitting icons, fonts, weights. everything MUST fit the
apps style".

### 4.3 Why the agent message, and what the first revision got wrong

The first proposal argued a lifecycle event is a **line, not a card**, because a peer message is a
body of prose and an event is a fact with a subject, a verb and a time. The second argued the opposite
extreme — the presence row — which got the component right and the content wrong: it put the event in
a step slot, right-aligned the time against a bare row, and showed neither the role, nor the
activation, nor the words.

Neither was the app's shape for *a thing an agent says*. An agent's turn is a tile, a header with the
name and its role, a status dot, the content, and a row **under** it carrying the time; a message from
another party is the same skeleton with a bubble, an arrow between two names and a mark. A specialist
event is exactly that: one party telling the other something, with a body that may be absent, one line
or a paragraph. So it is a message — the same tile size, the same gap, the same bubble radius, the
same bottom row — with the specialist as the speaking party. A dispatch is the call's echo, not a
card; a finish is a state, not prose.

The 2026-12-02 revision stated this correctly and then drew it from the wrong sources. The audit
found seven faults, all corrected above:

1. **Bubble values came from `BubbleContent`'s defaults** (`rounded-xl`, 13 px in the mockup),
   which neither rendered bubble uses. The app draws `rounded-lg` (10 px, `src/styles.css:321`) and
   14 px text in both the operator message and the intercom card; the audit measured 8 px from
   Tailwind's default instead (§10.4). The mockup's own header comment claimed "every value is copied…
   none invented"; the radius, the size, the padding and the line height were not.
2. **The reference frame invented an operator tile.** `UserMessage` renders no tile
   (`ChannelView.tsx:154-209`); R1 gave it an `op` tile and left-aligned its meta under a right-side
   block.
3. **The intercom card was rearranged.** It is one tinted container with the `from → to` header,
   the mark and the time inside it (`IntercomCard.tsx:93-147`); R1 drew a header above a separate
   bubble and a meta row below.
4. **Bodies were invented for verbs that record none.** Five of eight rows are the call or a state
   word; only `asked`, `escalated` and `failed` carry text (`specialistEventBody`).
5. **The role chip sat on the tail name and hardcoded its role** (`Worker` when the dispatcher led,
   `Specialist` when it trailed), so `corefix → pr-reviewer [Worker]` labelled pr-reviewer a Worker.
   The row carries no role field; the chip must come from the specialist's own record.
6. **The dot was a private table** — grey `waiting`, a hollow `unknown` borrowed from the sidebar,
   and `working` pulsing on past rows, against `status-dot.ts` and the `live` guard.
7. **State was drawn twice** (header dot and a meta mark) with disagreeing values (`finished` = grey
   dot, green check), and the doc's §5 still carried the superseded "one line, no card" bullets.

Cost: a dispatch row is ~52 px rather than 32, and an ask with a four-line bubble is ~120 px. That is
the price of the recognition the operator asked for, and §3.3 already bounds the volume: one
dispatch, one wake per activation, and the `told`/`result` reads are silent.

## 5. Placement and behaviour

**One placement now: a row in the thread (operator ruling, 2026-11-30).** "corefix dispatched
pr-reviewer" is an independent row "in the normal thread, same style as the other events" — the
earlier split (dispatch inside the turn, the rest between turns) is withdrawn. The rule that
survives from it: a row is never nested in a turn it did not happen in; it is ordered by its own
timestamp among the turns, and a row whose time falls before a dispatcher turn that started after it
renders immediately above that turn, so the reader sees the wake and then the response.

- **The tool call is not replaced**: `specialist_dispatch` still renders wherever the app renders
  tool calls, inside the turn's activity run. The lifecycle row is a second, lighter read of the
  same fact, at thread level — the call is what the agent did; the row is what happened.
- **The row is a header and a meta row, with an optional bubble.** No surface, no card, no tile
  variant: the 24 px `AgentMark`, the `text-xs` header, the 6 px dot in the header, the bubble only
  where §4.1's body policy records text, and `stamp() · verb · work` under the bubble's left edge.
  A dispatch is therefore the same width as a turn's header line, and an ask is as tall as its
  question.
- **Consecutive rows of one activation fold** (proposal): a burst (dispatch in a turn, then
  finished and asked between turns) collapses only the **standalone** rows of that activation into
  `[Specialist] pr-reviewer act:9a61d0c4 → corefix · 3 events`, opening in place. The group keeps
  the tile, the header and the `act:` id; the opened events are **compact lines** — bubble where one
  exists, then `stamp · verb · work` — indented one tile (36 px) so they line up under the group's
  own text, with no repeated header or tile (operator, 2026-12-12). The in-turn dispatch keeps its
  tool row and is never folded into the group. Rows of one activation stack 8 px apart (the thread's
  24 px between turns would read as separate cards).
- **`specialists` joins the AllEventsView filter** (proposal): the kind filter already lists
  `intercom`; a second chip hides or shows these rows, default on. Not built in XTRM-1208.
- **Not in the sidebar nest**: the nest answers "what is alive under this dispatcher"; the thread
  answers "what happened, when".
- **Read-only**: clicking a row opens the activation view (the panel XTRM-1062 builds). No buttons
  in the row — actions stay in the activation view, where the state is current. The row's words are
  the `button` (XTRM-1208's keyboard affordance); the chevron opens the same view and appears only
  where §4.1 says it does.

## 6. Cost

**Verified** (uncounted against the poll, because nothing new is read): the entries already exist in
`ParsedFile.events` — `server/session.ts` keeps every assistant `tool-call` part
(`assistantParts`, `TOOL_INPUT_CAP` 2 000) and every `custom_message`. Deriving a line is a filter
over entries the poll has already parsed; the earlier measurement of the same shape (filtering 41
specialist calls out of the corefix transcript's cached events) was **8.8 ms cold on 1.9 MB** and
**0.005 ms per poll** incrementally. The rendering adds DOM rows only for the visible window.

---

## 7. Gaps and open questions

### 7.0 What the layout gate must assert when this replaces the shipped row

Requested by a peer review of the proposal (2026-12-02), extended after the operator's review of the
agent-message revision, and re-based on the measured values after the 2026-12-03 audit:

1. **The 390 stack first**, because that is where a new row shape breaks: at 390 the header wraps
   instead of truncating, the bubble keeps its 80 % cap, and no span overflows its box.
2. **The five slots** at 1440 and 390 in both themes: the 24 px tile, the header line (role chip,
   specialist, dot, activation id, arrow, dispatcher — 11.52 px, in that order), the bubble (the
   operator message's **10 px** radius, **14 px** text, only where §4.1 records a body), and the meta
   row with the chevron — each at its measured x.
3. **The time is under the bubble**, in the meta row, left-aligned with it: its `y` must be greater
   than the bubble's bottom, and its `x` must equal the bubble's left edge. A time right-aligned
   against the row is the defect this revision removes.
4. **One state mark**: the 6 px dot in the header. A terminal row must not also draw a check or a
   cross; `finished` and `failed` differ by the dot's colour (`bg-success` vs `bg-danger`).
5. **The chevron is present exactly where something opens**: present on `dispatched`, the live row,
   `asked`, `escalated`; absent on `failed`, `finished` and `stopped`.
6. **The role and the activation are on the row**: the role word before the name, the name in a 16 px
   chip, and an `act:` id in `font-mono` 10 px between the dot and the arrow, on every verb.
7. **A bodyless row has no bubble**: a `dispatched` row is header + meta at the turn's 36 px text
   start, and an `asked` row adds the bubble. A gate that finds a bubble on a dispatch is a gate that
   accepts invented copy.
8. **Rows align to the turn grid**: the turn's content starts at the same x as a row's content
   (tile 24 + `gap-3` 12 = 36 px), so the two shapes read as one column.

### 7.1 Gaps

1. **Claude dispatchers write no wakes** (verified). A blocked specialist on a Claude pane is
   invisible in the thread until answered. The reason is structural, not a bug: Claude Code wakes a
   session through a **Channel push** (`notifications/claude/channel`, `src/mcp/channel.ts`) or,
   when a capability gate is closed, by the `asyncRewake` hook exiting 2
   (`plugins/specialists/scripts/wake-watch.mjs`, whose header calls itself "RECOVERY PATH, NOT THE
   PRIMARY WAKE"). Both are prompts to the model; neither writes a transcript entry, so there is
   nothing for the viewer to read after the fact.
   Resolution, now that #592 exists: the viewer derives `asked` from the **host's own ask list**
   (`pendingAsks` over the control socket, already in the read overlay as `askMessageId`/`askBody`),
   not from the transcript. That covers a live Claude or Pi pane without any runtime change. What it
   cannot do is history: once the ask is answered, the socket no longer reports it, so a past
   `asked` line survives only where the transcript recorded it (Pi). Stated as a limit, not
   papered over.
2. **`stopped` outside the transcript** (verified in XTRM-1062): a stop issued from the CLI leaves no
   entry. The thread can only show stops the dispatcher performed. With the control channel, the
   activation view knows; the thread line cannot without a runtime emit.
3. **Retry/resume of a finished activation** produces a second dispatch-less run. The proposal adds
   `resumed`/`retried` lines so the thread does not read as a duplicate.

### 7.2 Decided with the operator (2026-12-03)

- **Q1 — the eight verbs, with a body only where one is recorded.** `asked`, `escalated` and `failed`
  carry the bubble; `dispatched`, `resumed` and `retried` are the tool call itself and render as
  header + meta; `finished` and `stopped` render as header + meta. Uniform bubbles for all eight
  were rejected: five verbs have no text, and filling them means the server inventing copy.
- **Q2 — the body is inline, never behind the chevron.** An ask shows its first lines in the bubble
  and folds the rest with the intercom's existing three-line fold; the chevron opens the activation
  and nothing else. The ask is the reason the row exists, so hiding it defeats the row.
- **Q3 — the marker goes on the dispatcher's row, not the specialist's.** The specialist has no
  sidebar row; the pending ask is addressed to the dispatcher. The marker is the existing attention
  state on that row, sourced from `pendingAsks`; no new icon. This is the only cross-scope signal,
  and it is the same `pendingAsks` derivation §7.1 already needs for Claude.
- **Q4 — reads stay silent.** `specialist_status` and `specialist_result` are inspection, not
  lifecycle; recording them would fill the timeline with polls. `specialist_reply` is the transition
  that closes an ask and already appears as the answering turn's tool row, so it needs no row of its
  own.

---

## 8. Sequencing

**Built.** The 24 px line (XTRM-1208) stayed until the agent-message revision landed in XTRM-1300
(§10). The row model, the server derivation, the wake placement and the fold are unchanged; what
changed is `SpecialistEventRow`'s rendering (the agent mark, the header, the bubble where a body
exists, the meta row) and the two helpers it reuses (`AgentMark`, `LineFold`). #592 merged, so the
socket derivation behind Q3 and §7.1 is available; it was not needed for the rendering change. The
mockup and the eight shots in this note remain the design record.

---

## 9. As built (XTRM-1208)

Implemented on `xt/specnest-events-build` as the note specifies. This section records what shipped,
where it lives, and the parts of the note that changed or were wrong.

### 9.1 Files

- `src/shared/specialist-events.ts` — the row model: the eight verbs, which actor leads, the status
  per verb, the word a live row says (`running`), tokens, detail, body.
- `server/specialists.ts` — derivation. The scan that already reads the dispatcher transcript
  (`appendedLines`, one `Scan` per pane) now also records a row per event: `dispatched` from the
  dispatch call, `asked`/`escalated` and `finished`/`failed` from `specialist_ask` /
  `specialist_settled` custom messages, `stopped` from a stop result, `resumed`/`retried` from those
  calls. Row ids are `<edge>:<verb>:<at>`, so re-reading the same events never duplicates a row.
  `live` and `dispatcher` are stamped on read, not stored, so a poll cannot rewrite history.
- `server/thread-cache.ts` — the `/api/thread` payload gains `specialists`, derived from the pane
  state for the agents in scope. No new transcript read, no subprocess on the poll path.
- `src/shared/specialist-events.ts` also carries `groupTokens(row)`: the fold line's grammar
  (`pr-reviewer XTRM-1190 → corefix`) comes from one place, not a second copy in the component.
- `src/lib/specialist-events.ts` — timeline merge: rows join the ordered channel items by
  timestamp, waking rows are lifted directly above the turn they woke (2000 ms forward, 500 ms
  backward slack), then runs of consecutive rows of one activation fold into one line.
- `src/components/SpecialistEventRow.tsx` — the row and the fold, using `DISCLOSURE` (14 px) for
  the status slot, `text-xs`/`text-2xs`, one weight (500 on the leading name), `clock(at)`
  right-aligned. The 6 px `StatusDot` sits **inside** the 14 px slot (§4.1), the body chevron sits
  at the end after the time, and the row's words are a real `<button>` that opens the activation —
  so the row is reachable from the keyboard, not a bare `div` with `onClick`.
- `src/components/StatusDot.tsx` — new `pulse` option: a working dot draws at rest
  (`bg-accent`, no animation) unless the row is live (§4.2).
- `src/components/ChannelView.tsx` — renders both kinds; consecutive lifecycle rows stack 8 px
  apart instead of the thread's 24 px, so they read as one run of events; clicking a row opens the
  activation view read-only.

### 9.2 Behaviour pinned by tests

`test/specialist-events.test.ts` (15 tests): the eight verbs and their dots; agent-first vs
specialist-first tokens, including the no-dispatcher fallback (no arrow, no invented name); the live
word; detail (ask's first sentence, failure's first line) and its disclosure; one row per event from
a Pi transcript and from a Claude MCP transcript; a refused stop, a status poll and a result read
are not rows; placement at own time, the wake lift, and that a turn in another pane never adopts a
row; folding of consecutive same-activation rows, and no fold across a turn; the pane's own name
stamped on its rows and the live flag on the newest row of a running activation; a row leaving with
a host that is gone; the `/api/thread` payload carrying exactly the rows of the dispatchers in
scope; `specialistRowsChanged` answering for a poll with no new event; and the fold line's grammar
coming from `groupTokens` (specialist-first, no verb, same no-dispatcher fallback as a row).

### 9.3 Gate

`scripts/specialists-events-check.mjs` (`npm run test:specialists:events`): boots the app in-process
on its own port with a mocked API and checks, at 1440 and 390 in both themes, the row count and
fold, the 24 px line, the 11.52 px body text, the single 500 weight, the 10 px work ref, the 6 px
dot **contained** in the 14 px slot and centred there (a descendant test plus a centre offset, not
two independent widths), actor-first and dispatcher-addressed wording, `N events`, the waking row
above its turn, no row inside a turn, fold open/close, click-through and Back, that the row's open
control is a focusable button that takes focus and opens on Enter, no horizontal overflow, and a
clean console. 99 checks. It also asserts the derivation has no `node:child_process` import
and still goes through the incremental scan. The script refuses to run outside the gate budget
(load1 15, CPU PSI 10, 4 GB available) before it boots anything.

`--measure <pi.jsonl> <claude.jsonl>` is the live-transcript half of the validation, on recorded
dispatcher transcripts from both providers: it derives rows, prints them, and times the cold
derivation against a warm poll. Measured 2026-12-01 on the corefix Pi transcript (`%31`) and the
`threadlead2` Claude transcript (`%33`): 1 042 Pi entries → 36 rows (16 `dispatched`, 16 `finished`,
2 `asked`, 2 `stopped`) in 3.3 ms cold; 3 187 Claude entries → 21 rows (7 `dispatched`, 14
`stopped`) in 2.7 ms. After one discovery pass the poll serves those rows in **0.030 ms** (Pi) and
**0.007 ms** (Claude), because it is a map walk over pane state and opens no transcript.

### 9.4 Where the note was wrong, or went beyond what could be verified

- §1.5 (old wording) said the lines live inside a turn's activity run, contradicting §1.3 and §5.
  The built row is standalone; the sentence is corrected above.
- §8 required #592 to merge first. It did not need to: on a Pi dispatcher the ask and the settlement
  are `custom_message` entries in the transcript the viewer already parses, so rows are derived
  without the control socket. #592 remains the only source for asks in a *Claude* pane, which is
  still §7.1's gap.
- §5's `specialists` chip in AllEventsView is not built. The rows live in the Channel; the filter
  stays a proposal.
- The fold label is `<name> <work> → <dispatcher> <N> events`; the counts vary, so the note's
  `pr-reviewer · 3 events` is an example of the shape, not a fixed string.
- Row spacing in the thread is 8 px between consecutive lifecycle rows (the thread's 24 px between
  turns would read as separate cards, against §1.1). This is presentation, not a new token.
- **The rows are refreshed on a poll with no new event.** §6 assumed a poll always carried the rows;
  the client dropped them whenever `unchanged` was set, so a live line could outlive its run and a
  row whose host had restarted could stay on screen. `specialistRowsChanged` compares the incoming
  array and the thread takes it when it moved. This is the one place the rows are updated outside
  the event stream, and it costs one array comparison per poll (0.030 ms measured above, rows
  included).
- **Fix round (review after `be6a4467`), five changes.** (a) CodeQL opened a high-severity alert on
  this PR: alert 25, `js/unvalidated-dynamic-method-call` (high), on the mockup gallery's
  `(frames[frame] || frames.t1)()` call, where a query key reached an inherited function via
  `?f=constructor`. `Object.hasOwn(frames, wanted)` did not satisfy that query: the computed read
  `frames[wanted]` stays reachable behind the guard. The alert cleared only when the computed lookup
  was removed; the frame is now selected by name, so no query key indexes an object. (b) §4.1's "the dot
  inside the 14 px slot" was not true of the first build: the dot was a *sibling* of the slot, and the
  gate measured the two widths independently, so it could not see the difference. The dot is inside the
  slot and the gate proves containment and centring; with the dot moved back out, 8 checks across the
  four viewports fail. (c) The unit test for the wake rule was theatre: its fixtures put the row before
  the turn, so plain timestamp order satisfied the assertion. The turn now carries its settling anchor
  200 ms *before* the wake, and deleting `wakePlacement` fails exactly that test. (d) The fold line's
  grammar comes from `groupTokens` in the shared module, not a second copy in the component. (e) The
  dispatcher name is stamped once, by the scan that produced the rows; the `/api/thread` payload no
  longer re-stamps it (the fallback was unreachable, so it was a second source of truth for nothing).
- **Rows are not windowed to the thread page** (recorded, not fixed here; XTRM-1212). `/api/thread` sends every
  row of every dispatcher in scope, and the client merges the whole set into a timeline built from a
  windowed event page. On a dispatcher whose transcript predates the loaded window, those rows render
  above the earliest loaded turn and "Load earlier" never pages them. The gate's mock has one window,
  so the path is untested; it needs a row window or a row cursor, which is a paging change rather than
  a rendering one.
- **A row's `live` flag is the only animated one.** §4.2 puts the pulse on the live line; the
  built row draws `working` at rest everywhere else, so a scrollback full of past dispatches does
  not pulse.

## 11. A dispatch made inside a `codemode` cell (XTRM-1279)

The join in §3.1 reads an assistant `toolCall` named `specialist_dispatch` from the dispatcher's own
transcript. Programmatic tool calling breaks that premise: the tool runs inside a `codemode` cell, so
the transcript records a `codemode` call and the cell's result, not a top-level dispatch. Measured on
one dispatcher transcript: `bash` 83, `codemode` 7, `specialist_result` 1, `specialist_dispatch` 0 —
and therefore zero rows, while two activations had in fact run.

The cell result already carries what the join needs, so no store and no new channel is required:

```
message.nestedCalls = { complete: true,
  calls: [ { id, name, status, arguments?, argumentsBytes?, durationMs } ] }
```

Two facts decide the shape of this join.

- **The nested RESULT is not recorded.** `activation_id` lives in the tool's result, and for a nested
  call the result is not written. It therefore cannot come from the nested call, and it must never be
  read from the cell's printed output: that text is the model's own `console.log`, and one capture on
  this host was truncated by the model itself with `slice(0, 2500)`.
- **The activation id arrives anyway, from the wake.** A settlement or ask wake is a `custom_message`
  the runtime writes, and its `details` carry `activationId`, `specialist`, `issueRef`/`beadId` and
  `outcome` — the runtime's own record, not the model's prose.

So the scan holds each nested `specialist_dispatch` as a *pending* dispatch (specialist, work ref, and
the call's own start from the result's timestamp minus `durationMs`) and consumes it when the wake
names the activation. The resulting row is exact for activation, specialist, work ref and outcome. Two
limits are recorded rather than papered over:

- With no wake, a nested dispatch states nothing: no row. A dispatch that is still running is not
  visible until it settles or asks. Closing that gap needs the nested result to be recorded upstream.
- A call whose `arguments` exceed a size threshold carries `argumentsBytes` instead of `arguments`
  (measured: an 8432-byte inline contract). There is then no specialist name to hold, so the wake's
  own timestamp stands in as the dispatch time and the row appears one moment late, not missing.
  Matching on a timestamp alone is the heuristic §3 refuses, so it is not attempted.

The lifecycle row renders outside the turn body (`ChannelView` draws `SpecialistEventGroup` above the
transcript), so a dispatch is legible at rest in a focused chat as soon as the join lands: a run's
steps may stay folded, the row does not (XTRM-1280's decision, recorded here).

**Not covered: AgentRun and any other programmatic caller.** The join reads a Pi dispatcher
transcript (`ingestNested` and the wake branch of `onWake` are both Pi shapes). A dispatch made by an
AgentRun workflow, a script driving the specialists CLI, or any other surface that does not write
`nestedCalls` to a Pi transcript yields no row. Covering those means the same treatment on their
transcript shape, not a wider match here.

---

## 10. As built (XTRM-1300): the row as an agent message

Implemented on `xt/specnest-events-v2`, rebased on `main` at `037b5b6d5`. §4 is now the rendered row;
§9 remains the record of the 24 px line it replaces.

### 10.1 Files

- `src/components/SpecialistEventRow.tsx` — the row as §4.1 draws it. `Message` / `MessageContent`
  with the 24 px `AgentMark` and the 12 px gap, the `text-xs` header (the role word, the specialist's
  name in the chip, the 6 px `StatusDot`, the `act:` id in `font-mono text-2xs`, then the
  `ArrowRightIcon` at 12 px and the dispatcher), a bubble only where `specialistEventBody` records
  text, and
  the meta row (`stamp` · verb · work ref · chevron) under the bubble, aligned to its left edge. The
  fold group is the same anatomy with `N events` in the verb's place.
- `src/components/AgentMark.tsx` — the turn's 24 px tile, extracted from `ChannelView` so the row
  and every turn share one mark.
- `src/components/LineFold.tsx` — the three-line fold (clip, fade, "Show more"), extracted from
  `IntercomCard` so the ask and the intercom card fold identically (§7.2 Q2). `IntercomCard` renders
  it unchanged.
- `src/shared/specialist-events.ts` — `specialistParties` (the specialist leads, the dispatcher is
  the address),
  `specialistEventOpens` (the chevron rule) and `shortActivationId` (`act:` plus eight characters).
  `specialistEventDetail`, `specialistEventExpandable`, `specialistEventTokens` and `groupTokens` are
  withdrawn: the verb moved to the meta row and the body is the bubble, not a truncated detail.
- `test/specialist-events.test.ts` — the parties, the chevron rule, the short id and the body
  policy; the derivation, placement and fold tests are unchanged.
- `scripts/specialists-events-check.mjs` — the browser gate, rewritten for the measured row.

### 10.2 Behaviour

- **Two open controls, one destination.** The header's words and the meta row both open the
  activation read-only (§5). The bubble is a sibling of both, so the fold toggle inside it is never a
  button inside a button. Terminal rows keep the click-through and lose only the chevron (§4.1).
- **One state mark.** The 6 px dot in the header; `working` pulses on the live row only. A failure
  differs from a finish by the dot's hue, never by a second glyph.
- **Body and tone.** `asked`, `escalated` and `failed` draw the bubble; the failure in the danger
  tone (`bg-danger/10 text-danger`), the others on the standard inset surface. The body is inline and
  folds at three lines. The other five verbs are header plus meta; no copy is invented.
- **The row is the specialist's message.** The role word opens the row and the specialist's name
  follows in the chip, so the reading order is the same on every verb — `Specialist pr-reviewer
  act:… → corefix` (operator, 2026-12-12; the actor-first rule of 2026-11-30 is withdrawn). The tile carries the
  specialist's monogram, never the dispatcher's.
- **The fold keeps one header.** The group draws the tile, the header and the `act:` id; its opened
  events are compact lines indented one tile (36 px), each a bubble where one exists plus
  `stamp · verb · work`, so an opened fold reads as that activation's events rather than as seven
  more rows repeating the same header (operator, 2026-12-12).
- **Placement unchanged.** Rows join the ordered timeline at their own time, a waking row renders
  above the turn it woke, and consecutive rows of one activation fold into `N events` (§5, §9).

### 10.3 Gate

`npm run test:specialists:events` — 167 checks at 1440 and 390 in both themes, mapped to §7.0:

1. the 390 stack: no horizontal overflow, the bubble keeps its 80 % cap, and no span spills past the
   row's column;
2. the five slots: 24 px tile, 11.52 px header, 10 px bubble radius and 14 px text measured against
   the operator message, the meta row with its chevron;
3. the meta row sits under the bubble (its `y` below the bubble's bottom) and shares its left `x`;
4. exactly one 6 px dot per header and no delivery check or cross anywhere in the row;
5. the chevron on `dispatched`, the live row and `asked`, absent on `failed` and `stopped`, and
   absent on an opened terminal row;
6. the role word, then the specialist's name in a 16 px mono chip, then the dot, the `act:` id in
   mono 10 px and the arrow to the dispatcher — the same order on every verb;
7. a bubble on the ask and the failure and on no other row, with `Show more` clipping and revealing
   the ask;
8. the row's content starts on the turn's content grid (same `x`), and the header may wrap.

The same script keeps the derivation checks (§9.3): no subprocess, the incremental scan, the payload
from pane state. The fold's own checks assert the compact lines: two of them, no repeated header or
tile inside the group, one tile of indent, and their meta aligned with the group's header text.

### 10.4 Where the note was wrong

- **The bubble radius is 10 px, not 8 px.** This app's `--radius-lg` is 10 px (`src/styles.css:321`);
  the operator message and the intercom card both render `rounded-lg`. The 2026-12-03 audit read
  Tailwind's default instead. §4.1, §4.3 and §7.0 now say 10 px. The mockup's `.bub` still draws
  8 px; the built row follows the app, per this note's own rule that every value is the class the app
  renders.
- **`text-sm` is 13 px here** (`--text-sm: 0.8125rem`), so the bubble uses the operator message's
  explicit `text-[0.875rem]` (14 px). §4.1's `text-sm` label is corrected to that class.
- **The header order became specialist-first, with the chip on the name (2026-12-12).** §4.1's actor
  rule put the dispatcher first on `dispatched / stopped / resumed / retried`, which left the `act:`
  id trailing a name it does not identify and the chip on the second name. Every verb now reads
  `Specialist pr-reviewer act:… → dispatcher`, and the chip sits behind the name, with the role word
  as a plain muted label before it.
- **`resumed` and `retried` stay off §4.1's chevron list.** They reopen a finished activation and the
  newest row of that run is the live row, which carries the chevron; a terminal row carries none.
- The earlier build's `detail` disclosure is withdrawn: the ask's first line and its fold now live in
  the bubble (Q2), so a second body toggle would duplicate it.
