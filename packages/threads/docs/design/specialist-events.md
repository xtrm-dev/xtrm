# Specialists in threads: lifecycle events as agent rows

> **Status:** §4 revised 2026-12-02 by operator ruling — a specialist event is an **agent row**
> (the presence row's component, with the intercom card's two-party grammar), not the 24 px line
> this note first proposed and XTRM-1208 shipped. The shipped line is recorded in §9 as built; §4
> is the proposal that supersedes it. Mockup: `mockups/specialist-events.html`, frames R1 (the two
> existing components), T1 (rows between turns), T2 (in-turn and an opened event), M1 (390).

**Status:** approved by the operator 2026-11-30 ("ok, approved"), after five revisions on the
operator's rulings (no invented icon/font/weight; rows not nested in a turn; the ask addressed to the
dispatcher; the actor leads the row; the dispatch is its own row). **Built in XTRM-1208** — §9 is
the as-built record and the delta.
**Scope:** how a specialist's lifecycle appears in a thread's timeline, next to the agent's
own turns. The read-only nest in the sidebar is XTRM-1062; this note covers the reading
surface, not the tree.
**Mockup:** `docs/design/mockups/specialist-events.html` · shots in
`docs/design/shots/XTRM-1062/events-*.png`.
**Rule for every claim below:** **verified** (measured on live data, command cited once),
**inferred** (follows from code), **proposal** (mine, needs a ruling).

---

## 1. Summary

1. A specialist event is a **line, not a card** (proposal). The intercom card exists because a
   peer message is rare and its body is the point. A specialist produces a dispatch, a reply, a
   block, a settle and a stop per activation — around ten entries for one pr-reviewer run —
   so the same card repeated ten times would bury the conversation it is supposed to annotate.
2. The lines are the runtime's own words: **dispatched**, **asked**, **escalated**, **finished**,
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
5. Each line is a standalone row in the thread at its own timestamp, never inside a turn's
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

| Native state | Event line | Why |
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

**Proposal:** the line set is exactly `dispatched`, `asked`, `escalated`, `finished`, `failed`,
`stopped`, `resumed`, `retried`. Eight lines, each a word the runtime already uses: `asked` /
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

### 4.1 Anatomy

A lifecycle event is an **agent row**, built from the same parts as the presence row
(`src/components/presence/PresenceLine.tsx`) with the two-party grammar of the intercom card
(`src/components/IntercomCard.tsx`). Height 32 px (`h-8`), `gap-2`, `px-2`, `rounded-md`,
`hover:bg-hover` — the presence row's own values.

```
[dot 6] [mark 20] corefix → pr-reviewer   dispatched XTRM-1188        ⏱ 14:06  ⌄
 dot     monogram  └ from → to (intercom grammar)  └ step: verb + work  └ time  └ chevron

[dot 6] [mark 20] pr-reviewer → corefix   asked XTRM-1190             ⏱ 14:09  ⌄
         └ monogram of the specialist      └ one line of the ask under the row, when it has words
```

| Part | Source | Value |
|---|---|---|
| dot, 6 px | `src/lib/status-dot.ts` `STATUS_DOT` | §4.2's mapping; the live row only animates |
| monogram, 20 px | `PresenceLine.tsx` `Mark` | `size-5 rounded-md bg-control font-mono text-[0.625rem] text-ink-muted`, `monogram()` from `src/lib/format.ts` — the **specialist's**, always, so two dispatches of one specialist read alike and two specialists never share a tile |
| from → to | `IntercomCard.tsx` header | actor first (operator ruling 2026-11-30): `corefix → pr-reviewer` for `dispatched / stopped / resumed / retried`, `pr-reviewer → corefix` for `asked / escalated / finished / failed`; `text-xs text-ink` and `text-xs text-ink-muted`, `ArrowRightIcon` 12 px `text-ink-muted` |
| step | `PresenceLine.tsx` step slot | `text-2xs`: the verb at `text-ink-muted`, the work ref at `text-ink`. The presence row puts an agent's current step here at `text-ink-faint`; this row raises it one step because the step *is* the payload a reader scans for (`dispatched XTRM-1188`), and a faint payload is the same defect the first pass had in a different place |
| mark, 12 px | `IntercomCard.tsx` delivery mark | the outcome: `CircleCheck` `text-success` (finished), `CircleX` `text-danger` (failed), clock `text-ink-faint` (stopped, asked); absent when the row carries no outcome word. It is the card's own mark in the card's own slot, not a new glyph |
| time | `clock(at)` | `text-2xs text-ink-faint`, right, tabular — the presence row's elapsed slot and the card's `<time>` |
| chevron, 12 px | `src/shell/icon.tsx` `chevronRight` | opens the activation view — **only on rows that open something**: `dispatched`, the live row, `asked`, `escalated`. `failed`, `finished` and `stopped` carry **no** chevron: a terminal row would open a panel whose only content is the row again, and on `failed` the reason is already inline, so a chevron there would flip its meaning from "opens" to "collapses" while it means "opens" everywhere else. A chevron that teaches "nothing happens" costs every later chevron |

**Narrow, ≤ 639 px — the app's own adaptation, not a new one.** `PresenceLine.tsx` stacks on narrow
(`flex-col`, `min-h-11`); the event row does the same: line one is dot, monogram and
`corefix → pr-reviewer`, line two is the step, with the mark, time and chevron on the right of line
one. Measured at 390 px: nothing truncates.

**One adaptation that is not in the presence row.** An event that carries words puts them **under**
the row, aligned to the name column (`2.75rem` = mark 20 + gap 8 + padding 8), in
`text-xs text-ink-muted`, clamped to one line. No bubble, no inset surface, no footer: the card's
surface is what made ten events a wall.

- `asked`, `escalated`: the words are the *body*, and the body is what the activation view exists to
  show — one clamped line, the rest one click away.
- `failed`: the reason is shown **inline, opened by default**, because an error a reader has to click
  to read is the case where a collapsed default costs the most. One line, not a stack.

### 4.2 States and tones — the dot, never a new glyph

| Event | Dot status | Token (existing) |
|---|---|---|
| dispatched, told, resumed, retried | `working` at rest | `bg-accent` |
| running (the live row only) | `working` | `bg-accent viewer-pulse` |
| asked, escalated | `attention` | `bg-accent` (fade on arrival) |
| finished | `waiting` | `bg-success` |
| failed | `error` | `bg-danger` |
| stopped, uncertain | `unknown` | `border border-ink-muted/75 bg-transparent` |

**Verified.** Every entry is a literal from `src/lib/status-dot.ts`; the animations are
`viewer-pulse` (1.6 s) and `viewer-fade` (1.8 s), both suppressed under `prefers-reduced-motion`. The
pulse marks the **live** row only. No new hue, icon, font, weight or size: the scale is
`--text-xs: 0.72rem` and `--text-2xs: 0.625rem` (`src/styles.css:349`, `:351`), one medium weight,
and the only icons are `arrowRight`, `chevronRight`, `circleCheck` and `circleX`, all already in
`src/shell/icon.tsx`. **Operator rule (2026-11-30):** "do not invent new and non-fitting icons, fonts,
weights. everything MUST fit the apps style".

### 4.3 Why the agent row, and what the earlier line got wrong

The first proposal argued a lifecycle event is a **line, not a card**, because a peer message is a
body of prose and an event is a fact with a subject, a verb and a time. That argument still holds for
the *surface* — the card's bubble, monogram tile and footer cost ~66 px for a fact that usually has
no body. What it got wrong was the **component**: it then invented a 24 px row that exists nowhere
else, so the one thing a reader needs to recognise — "this is an agent, like the agents above" — was
the one thing the row did not say.

The agent row keeps the cheap surface (no bubble, 32 px, one line of words at most) and buys back
recognition with the parts the app already uses for an agent: the same dot, the same monogram tile,
the same name/two-party grammar, the same right-hand time, the same chevron. A reader who has seen a
presence row or an intercom card has already read this row.

---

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
- **One line, no card** (proposal): 24 px, no surface, no monogram, no delivery mark; the leading
  14 px slot carries the app's 6 px `StatusDot` (§4.1). The intercom card keeps its card because a
  peer message is a body; a lifecycle event is a fact.
- **Consecutive events of one activation fold** (proposal): a burst (dispatch in a turn, then
  finished and asked between turns) collapses only the **standalone** lines of that activation into
  `pr-reviewer · 3 events`, opening in place to the individual lines. The in-turn dispatch keeps its
  tool row and is never folded into the group.
- **`specialists` joins the AllEventsView filter** (proposal): the kind filter already lists
  `intercom`; a second chip hides or shows these lines, default on.
- **Not in the sidebar nest**: the nest answers "what is alive under this dispatcher"; the thread
  answers "what happened, when".
- **Read-only**: clicking a line opens the activation view (the panel XTRM-1062 builds). No buttons
  in the line — actions stay in the activation view, where the state is current.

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

Requested by a peer review of the proposal (2026-12-02), and taken as the minimum bar:

1. **The 390 stack first**, because that is where a new row shape breaks: at 390 the row is
   `flex-col`/`min-h-11` with the pair on line one and the step on line two, and no span truncates.
2. **The four slots** at 1440 and 390: dot, monogram tile, step, and the mark/time cluster, each in
   its measured x, in both themes.
3. **The mark slot distinguishes outcomes**: a `failed` row and a `finished` row must differ in that
   slot (cross vs check, `text-danger` vs `text-success`), otherwise the row is a uniform shape that
   happens to be pretty.
4. **The chevron is present exactly where something opens**: present on `dispatched`, the live row,
   `asked`, `escalated`; absent on `failed`, `finished` and `stopped`. On `failed` the reason is
   inline and not collapsible — a chevron there would mean "collapse" while it means "open" on every
   other row, and an error a reader can accidentally hide is the case the inline default exists to
   prevent. `failed` and `finished` must therefore differ in the mark slot, never in the chevron slot.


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

### 7.2 Open for the operator

- **Q1.** Is the eight-line set right, or should `told`/`resumed`/`retried` stay hidden and only the
  four classes show?
- **Q2.** Body on demand (a chevron) or the first line of the ask/error inline, always?
- **Q3.** Should an `asked` line also appear in the sidebar's dispatcher row as a marker (the
  nest already shows the dot), or is the thread the only place?
- **Q4.** Do `specialist_status` polls and `specialist_result` reads stay silent as proposed?

---

## 8. Sequencing

Nothing here starts before #592 merges and #539 lands (the nest and the activation view are its
context). The line work is one server projection plus one component; the mockup in this note is the
only artifact so far.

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
