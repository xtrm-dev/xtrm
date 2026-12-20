# pi viewer — design document

Version 2, 2026-11-26 (XTRM-1068). Supersedes the draft of 2026-11-25 (XTRM-1049).

This document records what the viewer is and how it is built. Every behavioural claim cites a file and
line, or a Substrate journal entry. Line numbers refer to the tree that carries this document. Where a
value lives in CSS, the citation is `src/styles.css`; where it lives in a component, the citation is that
component. Nothing here is a proposal: proposals and unresolved gaps are in §11.

The design language is the console's. `packages/xtrm-app/docs/design/console-ui-system.md` is the
authority for the language; this document is the authority for the viewer's use of it.

## 1. Purpose and scope

The viewer is a local web application that renders the work of one tmux session as a channel. One tmux
session is one channel; the agents are the `pi` and Claude Code panes inside it. The server reads the
agents' transcripts from disk, never attaches to a pane and never owns an agent process
(`README.md:6`). The only write it can perform is `tmux send-keys` for a message the operator sends from
the composer (`README.md:140-141`). It binds to `127.0.0.1` and has no authentication
(`README.md:53`).

In scope: the reading experience of one operator watching several agents, and answering them.

Out of scope, by decision: starting, steering or approving an agent. Stopping is in scope since
2026-11-26: Escape to the agent's own pane, from the composer, while it works (XTRM-1088). Rows for an interrupt and
a pending approval are designed but not built, because nothing may change agent state (XTRM-1024 seq3,
§11).

The document covers the browser client, the shape of the server it depends on, the design system it
wears, and the evidence behind each. Sibling documents go deeper in one area each:
`docs/design/working-presence.md` (turn state model), `docs/design/palette-console.md` (region and
contrast audit), `docs/design/t3code-chat-audit.md` (the restyle audit), `docs/design/console-shell-spike.md`
(the shell), `docs/design/spacing-reference.md` (a density guide, not a source of truth).

## 2. Principles

1. **Restraint.** No new colour and no new tint outside the console's token set. Every surface either
   wears an existing token or explains its scoped departure here (console-ui-system.md §2.3).
2. **One shape per state.** A state looks the same on every surface that shows it. The status dot is the
   one place this is enforced in code: a single table serves the thread, the presence line and the
   sidebar (`src/lib/status-dot.ts:13`, `:44`).
3. **The transcript is the source of truth.** The interface derives rows from records and never guesses
   an outcome. A prompt is `Sent` when the keys reached the pane, `Seen` when the record exists,
   `Replied` only when a later turn settled (`src/lib/delivery.ts:13-49`).
4. **The reader's place is not disturbed.** No layout animation, no row that changes height when it
   enters the viewport, no scroll that fights the reader's own gesture
   (`src/styles.css:728-729`, `src/lib/stick.ts:8`).
5. **Motion carries meaning or it does not happen.** Opacity and a translate of at most 4px, nothing
   that changes layout, and every animation has a `prefers-reduced-motion` branch
   (console-ui-system.md §18; `src/styles.css:732-766`, `:792-802`).
6. **A word can leave the screen, never the accessibility tree.** The sidebar dropped the state word in
   favour of the dot; the word stayed as the dot's `aria-label`, its tooltip and part of the row's label
   (XTRM-1048; `src/lib/status-dot.ts:71-90`).
7. **Every value is a token.** No component holds a raw colour; the `@theme` block is the only bridge
   from `--x-*` to utility classes (`src/styles.css:303-393`).
8. **Quiet by default.** Chrome does not shout: metadata reveals on hover except where the operator
   ruled that it reads at rest, and the transcript itself is the only loud element.

## 3. Architecture

### 3.1 Server (`packages/pi-viewer/server`)

The server is a Vite plugin that answers `/api/*` and nothing else (`server/plugin.ts:24`). It runs under
`npm run dev` and under `npm run preview` alike, because the middleware comes from the plugin
(`README.md:24-25`).

| module | responsibility |
|---|---|
| `server/api.ts` | HTTP routes and payload shaping: `/api/health`, `/api/sessions`, `/api/thread`, `/api/event`, `/api/send`; the only writer is `/api/send`, which runs `tmux send-keys -l` then `Enter`. Also the scope parameters, the encoded-frame cache and the discovery snapshot (XTRM-1066). |
| `server/discover.ts` | `tmux list-panes -a` → each pane's process descendants → the `pi` or `claude` process → its cwd, repository and session file. `discoverAsync` runs on a timer off the request path; `discover` stays synchronous for callers that cannot await (XTRM-1066). |
| `server/session.ts` | incremental JSONL parsing and event normalisation; the one effect classifier `entryEffect` (`:625`); the status derivation `statusOf` (`:701`) with the 15-minute quiet window (`QUIET_MS` `:574`) and the write clock `lastWriteAt` (`:691`). |
| `server/claude.ts` | Claude Code transcript resolution, pane naming (`custom-title`, else `agent-name`, else the cwd basename plus short session id), and conversion of Claude records to the Pi event model (`normalizeClaudeEvent` `:810`). |
| `server/intercom.ts` | peer-message normalisation for the envelopes (`cross-session-message`, Claude Code `teammate-message` and `agent-message`), delivery pairing by tool call id, and the pair key that merges the two sides of one message. |
| `server/peers.ts` | resolves a `uds:` socket address to a peer name, so a card never shows a socket path. |
| `server/repo.ts` | the repository name of an agent cwd, from the git common dir (`:34`). |
| `server/thread-cache.ts` | per-agent and per-session caches, one monotonic event cursor per event, a `ScopeView` per (scope, agent set), and turn paging (`ThreadQuery`, `cachedThread`) and idle release (`releaseIdleThreadCaches`). |
| `server/stat-pass.ts` | one `statSync` and one `readdirSync` per file or directory per discovery pass, so a poll does not stat the same path again (XTRM-1066). |
| `server/attention.ts` | the only behavioural read of a live pane: `tmux capture-pane -p -J` of the visible screen, 5 s after a turn opens and every 2 s after that, at most 4 reads in flight, parsed for a permission prompt and applied on top of the state model (`:231`). It never sends a key. |

### 3.2 Client (`packages/pi-viewer/src`)

`src/App.tsx` is the shell and the owner of all polling. Its render tree is the console shell
(`src/App.tsx:458`), the header (`:472`), the scroller provider (`:515`), the Channel or All-events view
(`:528`, `:552`), the presence line (`:574`) and the composer (`:590`). The All-events view is a lazy
chunk (`:51`).

| part | source |
|---|---|
| shell: resizable sidebar plane, collapse, Ctrl/Cmd+B, narrow overlay | `src/shell/ConsoleShell.tsx:50-65`, `src/shell/layout.ts:12-93`, `src/shell/resizable.tsx` |
| sidebar tree: tmux session > window > pane, keyboard tree | `src/components/sidebar/Sidebar.tsx:33`, `src/components/sidebar/SessionTree.tsx:202` |
| scope: URL, fallback, poll grace | `src/lib/scope.ts` |
| thread model: effects, turns, timeline order, intercom pairing | `src/lib/thread.ts` |
| turn state machine (status, grouping) | `src/lib/turn-state.ts:66`, `:99` |
| delivery: what the operator can know about a prompt | `src/lib/delivery.ts:13-60` |
| status dot: one table for every surface | `src/lib/status-dot.ts:13-90` |
| presence model: live entries, stopped rows, split | `src/lib/presence.ts` |
| read state: last seen, new-since index | `src/lib/readstate.ts:69-103` |
| chat width: presets, custom, one lane variable | `src/lib/chat-width.ts:12-18`, `src/styles.css:1063-1084` |
| palette: five palettes, soft-text layer | `src/lib/palette.ts`, `src/styles.css:222-279` |
| composer: target row, agent menu, reply bar, send | `src/components/Composer.tsx`, `src/lib/composer-meta.ts`, `src/lib/reply.ts:14-41` |
| scroll policy: follow, pin on send, anchors | `src/lib/stick.ts:8`, `src/components/ui/message-scroller.tsx` |

### 3.3 Data flow, transcript to row

<!-- diagram: architecture -->

The Channel is a settle-time timeline: an operator message sits at its send time, an agent turn sits at
the event that settles it (the final reply), and a running turn is always last. Ordering among items of
different rank is fixed by `compareChannelItems`: user, inbound, optimistic, turn, sent
(`src/lib/thread.ts`).

### 3.4 Incremental polling and the scope-aware window

The browser loads the newest 150 turns, then polls with `since=<cursor>&revision=<id>`; a poll returns
only new or changed events, `before=<cursor>` pages backwards, and the client never starts a poll while
one is in flight (`README.md`, "Data model"). The thread poll backs off to 5 s above 800 ms and 10 s
above 2 s of response time; discovery runs on the server.

Since XTRM-1066 the request carries the reading scope: `p=<paneId>` or `w=<windowIndex>` narrows the
window server-side, a malformed scope is a 400, and the revision is tagged per scope, so a scope change
is a fresh window rather than a client-side filter over a session-sized payload. Repeat polls at the
same cursor are answered from a cached encoded frame keyed by (query, scope, agent-list hash, cursor,
revision); a changed agent set returns a reset rather than merging across a broken cursor space
(`server/thread-cache.ts`, `server/api.ts`; XTRM-1066 journal).

A scope change inside one session keeps the previous screen until the scoped window arrives, and does
not clear optimistic messages (`src/lib/api.ts`, `src/App.tsx`; XTRM-1066). Rows therefore never flash
empty on a click.

## 4. Design language

The [Threads token reference](tokens.md) records the current values, the Mercury Library component rules,
and the checks for adopting those rules under XTRM-1210. It uses the Threads stylesheet and palette
cascade as the implementation baseline.

### 4.1 Colour: five palettes, one token set

All colour is a CSS variable on `:root` (`src/styles.css:40-150` light, `:129-180` dark), exposed to
Tailwind v4 through `@theme` so no component holds a raw colour (`:271-357`). A palette is a set of
region assignments and, for Desktop, plane values; a theme is light or dark; a soft-text variant is a
text-only layer on top of a base palette.

Five palettes ship: **Threads** (default), **Threads · soft text**, **Console**, **Console · soft text**
and **Desktop** (`src/lib/palette.ts:15-17`; operator ruling 2026-11-26, §10). The header's Colours
control sets `data-palette` on `<html>` and the choice persists in `localStorage`; a theme sets
`data-theme`; a soft-text palette keeps its base's `data-palette` and adds `data-text="soft"`
(`src/lib/palette.ts`, `src/styles.css:266-275`). A switch rewrites variables only: no component fork,
no reload, no scroll change.

#### 4.1.1 Threads — the full token set

Every token below is declared in `src/styles.css:40-150` (light) and `:129-180` (dark).

| token | light | dark | role |
|---|---|---|---|
| `--x-deep` | `#f4f4f5` | `#0d0d0d` | page plane under everything |
| `--x-sidebar` | `#f4f4f5` | `#151515` | the sidebar plane |
| `--x-surface` | `#ffffff` | `#151515` | cards, composer, quiet panels |
| `--x-raised` | `#ffffff` | `#1e1e1e` | popovers, presence panel |
| `--x-control` | `#efeff1` | `#262626` | controls, code chips |
| `--x-operator-bubble` | `#009fe5` | `#009fe5` (Threads dark override) | operator message surface, operator-selected blue in every theme with white operator ink |
| `--x-agent-bubble` | `#ececef` | `#2a2a2a` | the agent's prose bubble (operator's experiment, 2026-12-12): a neutral grey per theme, held to 4.5:1 or better for every ink the prose can print; capped at `--x-agent-bubble-wide` `75%` of the content column. Dark is a plain grey on purpose: `#242426` read as the control plane, a blue-leaning neutral read as blue |
| `--x-agent-code` | `#ffffff` | `#414141` | the inline code pill inside that bubble, the operator's value: a step off the bubble and lighter than it in dark (the code well `#151515` punched a hole), with a hairline, because a 1.2:1 step is thin on its own |
| `--x-segment` | `--x-surface` | `--x-surface` | selected segment: surface on a control track, ringed in `--x-border-muted` (Mercury Library `.ml-seg`) |
| `--x-hover` | `rgb(15 15 20 / 0.045)` | `rgb(255 255 255 / 0.03)` | hover wash, selected row in list |
| `--x-pressed` | `rgb(15 15 20 / 0.08)` | `rgb(255 255 255 / 0.06)` | pressed state, track |
| `--x-ink` | `#18181b` | `#ececef` | primary text |
| `--x-ink-muted` | `#5f5f68` | `#a0a0a8` | meta, time, resting icons, quiet text |
| `--x-ink-faint` | `#94949c` | `#6a6a72` | third text step; not used for the sidebar dot |
| `--x-icon-ink` | `#5f5f68` | `#a0a0a8` | chrome marks: header icon buttons, the sidebar's collapse control, the host glyph. A 3:1 role, not text; the row counters count as text and stay on `--x-ink-muted` (XTRM-1155) |
| `--x-border-muted` | `rgb(15 15 20 / 0.07)` | `rgb(255 255 255 / 0.08)` | default hairline |
| `--x-border-subtle` | `rgb(15 15 20 / 0.04)` | `rgb(255 255 255 / 0.06)` | table grid only |
| `--x-border` | `rgb(15 15 20 / 0.11)` | `rgb(255 255 255 / 0.12)` | control border |
| `--x-border-strong` | `rgb(15 15 20 / 0.2)` | `rgb(255 255 255 / 0.18)` | focus ring, soft separator |
| `--x-github` | `#24292f` | `#f0f6fc` | the send glyph, bare since XTRM-1149 |
| `--x-github-hover` | `#32383f` | `#ffffff` | send glyph hover |
| `--x-github-ink` | `#ffffff` | `#24292f` | ink on a filled github button; unused since XTRM-1149 |
| `--x-accent` | `#4f46e5` | `#818cf8` | selection, focus, references, working dot |
| `--x-accent-ink` | `#4338ca` | `#a5b4fc` | accent as text and links |
| `--x-accent-soft` | `rgb(79 70 229 / 0.1)` | `rgb(129 140 248 / 0.12)` | accent tint, selection |
| `--x-danger` | `#c42b2b` | `#f58f8f` (Threads dark override) | failure, error dot |
| `--x-success` | `#1b7f46` | `#5ccb8a` | success, waiting dot |
| `--x-success-ink` | `#146839` | `#5ccb8a` | success as text (4.5:1 on its tint) |
| `--x-role-manager` | `#2563eb` | `#2563eb` | Manager chip fill |
| `--x-role-lead` | `#15803d` | `#15803d` | Lead chip fill |
| `--x-role-worker` | `#52525b` | `#52525b` | Worker chip fill |
| `--x-role-manager-ink` | `#2563eb` | `#6b9bff` | Manager label as text |
| `--x-role-lead-ink` | `#15803d` | `#5ccb8a` | Lead label as text |
| `--x-diff-add` / `--x-diff-del` | `#1b7f46` / `#c42b2b` | `#5ccb8a` / `#f07171` | diff counts |
| `--x-shadow-float` | `0 10px 30px -12px rgb(15 15 20 / .22), 0 0 0 1px rgb(15 15 20 / .06)` | `0 18px 44px -12px rgb(0 0 0 / .72), 0 0 0 1px rgb(255 255 255 / .08)` | floating layers |
| `--x-shadow-panel` | `0 10px 30px -12px rgb(15 15 20 / .22)` | `0 18px 44px -12px rgb(0 0 0 / .72)` | panel without a hairline |
| `--x-strip` | `var(--x-raised)` | `#1c1c1c` | foot strip |
| `--x-strip-open` | `var(--x-control)` | `#262626` | foot strip, open |
| `--x-strip-ink` | `var(--x-ink-muted)` | `rgb(255 255 255 / 0.72)` | foot strip text |
| `--x-strip-ink-strong` | `var(--x-ink)` | `#ffffff` | foot strip emphasis |
| `--x-strip-ink-faint` | `var(--x-ink-faint)` | `rgb(255 255 255 / 0.45)` | foot strip meta |
| `--x-strip-rule` | `var(--x-border-muted)` | `rgb(255 255 255 / 0.12)` | foot strip hairline |
| `--x-strip-chip` / `--x-strip-chip-ink` | `var(--x-pressed)` / `var(--x-ink-muted)` | `rgb(255 255 255 / 0.12)` / `rgb(255 255 255 / .78)` | foot strip chips |
| `--x-rail-indent` | `calc(1rem - 1px)` | same | nav rail geometry (`:79`) |
| `--x-rail-gutter` | `1.125rem` | same | nav rail label inset (`:80`) |
| `--x-rail-marker` | `2px` | same | active marker width (`:81`) |
| `--x-rail-pull` | `calc(var(--x-rail-indent) + 1px)` | same | a child row's fill pull (`:85`) |
| `--x-rail-text` | `calc(var(--x-rail-pull) + var(--x-rail-gutter))` | same | aligned label column (`:86`) |

The rail tokens exist for the console's NavRail; the viewer keeps them so a shared token file stays
identical. The viewer draws no rail.

#### 4.1.2 Region roles — which plane each region wears

Region roles are the one indirection that makes a palette a palette (`src/styles.css:130-148`,
`:169-181`). A component asks for a role, never for `--x-surface`.

| role | Threads | Console | Desktop |
|---|---|---|---|
| `--x-canvas` (page, header, thread, presence line, composer margin) | `--x-deep` #f4f4f5 / #181818 in Threads dark (base #0d0d0d) | `--x-surface` #ffffff / #151515 | `--x-deep` #1f1f1f |
| `--x-composer-fill` | `--x-surface` #ffffff / #333333 in Threads dark (base #151515) | `--x-raised` #ffffff / #1e1e1e | `--x-surface` #333333 |
| `--x-composer-focus` | `--x-raised` #ffffff in light; #383838 in Threads dark (focus rises a plane; in light, white is the ceiling and the shadow deepens) | `--x-raised` (the fill cannot step: the shadow deepens) | `--x-control` #383838 |
| `--x-composer-shadow` | a light two-part shadow | the same two-part shape at dark alpha | the dark pair |
| `--x-composer-shadow-focus` | the same shape, deeper | the same shape, deeper | the same shape, deeper |

The composer carries no border and no ring in any palette, preset, theme or state (XTRM-1087): the fill
step and the drop shadow are its only separation, and focus either rises a plane or deepens the shadow.

| `--x-inset` (activity detail, intercom card) | `--x-surface` | `--x-control` | `--x-surface` |
| `--x-code` / `--x-code-edge` | `--x-surface` / `--x-border-muted` (light), `transparent` (dark) | `--x-deep` / `--x-border-muted` | `--x-deep` / `--x-border` |
| `--x-read` (thread prose and every sidebar name since XTRM-1155) | `--x-ink` | `--x-ink` | `#c8c8c8` |
| `--x-icon-ink` (chrome marks) | `--x-ink-muted` | `--x-ink-muted` | `#8e8e8e` |
| `--x-selected` (selected list row) | `--x-hover` | `--x-hover` | `#454545` |

#### 4.1.3 Console — differences from Threads

The console palette changes assignments and the dark sidebar only; every other token already equals the
console's (`src/styles.css:222-229`). Light: canvas becomes the surface `#ffffff`, the composer steps up
to `#ffffff` with a barely visible hairline (`--x-border-muted`), inset panels become `--x-control`
`#efeff1`, and the code frame becomes the deep plane `#f4f4f5`. Dark: sidebar `#232323`, canvas
`#151515`, composer `#1e1e1e` with no hairline, inset `#262626`, code `#0d0d0d`.

#### 4.1.4 Desktop — the operator's Claude Desktop values

Desktop is dark-only and replaces planes and text roles; region assignments stay the Threads ones
(`src/styles.css:238-255`). In the light theme no block matches, so Desktop in light is the Threads light
set.

| token | value |
|---|---|
| base / canvas (`--x-deep`) | `#1f1f1f` |
| sidebar | `#242424` |
| surface and raised | `#333333` |
| control (input) | `#383838` |
| segment and selected row | `#454545` |
| border | `#383838` |
| ink (names, titles) | `#e4e4e4` |
| read (prose) | `#c8c8c8` |
| ink-muted (meta) | `#a1a1a1` |
| ink-muted inside a selected row | `#c8c8c8` |
| icon ink (chrome marks) | `#8e8e8e`, `#c8c8c8` inside a selected row |
| danger | `#f58f8f` |

Not supplied by the operator and therefore inherited from the dark base, marked inferred in
`docs/design/palette-console.md`: `--x-border-muted`, `--x-border-subtle`, `--x-border-strong`,
`--x-ink-faint`, `--x-hover`, `--x-pressed`, `--x-accent`, `--x-danger`. The danger value above is the
one inference that changed: `#f07171` measured 4.1:1 on the focused composer fill `#383838`, so the
palette uses `#f58f8f` at 5.1:1 (`src/styles.css:253`).

#### 4.1.5 Soft text — one text-only layer

A soft-text palette keeps its base's surfaces, borders and accents and overrides five ink variables
only (`src/styles.css:266-275`; `test/palette.test.ts` holds the block to that list). Dark only.

| token | value | role |
|---|---|---|
| `--x-ink` | `#e4e4e4` | titles, the top-bar labels |
| `--x-read` | `#c8c8c8` | thread prose, every sidebar name; the operator bubble reads `--x-operator-ink` on `--x-operator-bubble` |
| `--x-ink-muted` | `#a1a1a1` | meta, time, unselected labels |
| `--x-ink-muted-selected` | `#c8c8c8` | muted text inside Desktop's `#454545` row |
| `--x-icon-ink` | `#8e8e8e` | chrome marks: header icon buttons, the collapse control, the host glyph |

The chrome marks take their own variable because an icon only needs 3:1 (WCAG 1.4.11) and the muted
**text** role cannot follow the tone down: Desktop's `#383838` composer fill pins `--x-ink-muted` at
`#a1a1a1` (4.54:1). `#8e8e8e` reads 5.42:1 on the sidebar, 5.93:1 on the canvas and 3.58:1 on that
control, and Desktop's selected row lifts it to `#c8c8c8` (5.73:1) like muted text.

`#a1a1a1` is one step above the operator's original `#a0a0a0` so muted text reaches 4.5:1 on the
`#383838` input fill (operator ruling 2026-11-26, XTRM-1053).

### 4.2 Type scale

Four steps plus one sub-step, all in `rem` so they follow the operator's root size
(`src/styles.css:385-392`). The console's ladder is console-ui-system.md §3.3; the viewer instantiated
it at these values.

| class | size | line height | px at a 16px root | use in the viewer |
|---|---|---|---|---|
| `text-2xs` | `0.625rem` | `0.875rem` | 10 / 14 | timeline `now` marker, mouse hints, sidebar monograms, intercom floor text |
| `text-xs` | `0.72rem` | `1rem` | 11.52 / 16 | row meta (sidebar line 3, the issue pill is 10 px), tabs, menu captions |
| `text-sm` | `0.8125rem` | `1.25rem` | 13 / 20 | control labels, buttons; the body default (`:324-325`) |
| `text-base` | `0.875rem` | `1.375rem` | 14 / 22 | composer target row, chat-width values |
| `text-row` | `0.875rem` | `1.4` | 14 / 19.6 | **sidebar row primary labels** — session, window, pane and specialist names — the chat body's own size and line height (operator, 2026-12-15; t3code's sidebar row uses its chat markdown's `text-sm`) |
| prose | `0.875rem` / `1.55` | — | 14 / 21.7 | `xtrm-prose` body, operator bubble, intercom body; independent of the sidebar row scale |

The composer's prompt is the one step above `text-base`: `0.9375rem` / `1.5rem` (15 / 24), set on the
textarea (`src/components/Composer.tsx:237`). The under-row is one step down at `text-base` (14px), so
the prompt reads as the subject and the target as its caption.

Headings inside rendered markdown: `1.25rem`, `1.125rem`, `1rem`, `0.875rem` with weight 600
(`src/styles.css:455-472`). Code: `0.85em` inline, `0.75rem`/`1.15rem` in a frame (`:465-484`).

### 4.3 Spacing and radii

The spacing scale is the 8px system the operator supplied as a density guide
(`docs/design/spacing-reference.md`): 4, 8, 12, 16, 20, 24, 32, 40, 48; the values in use are 4, 8, 12,
16, 24 and 32. Tailwind's own scale provides them; no spacing token is declared.

| element | value | source |
|---|---|---|
| composer box padding | `12px` all round (`p-3`), right `56px` for the send button | `src/components/Composer.tsx:254` |
| composer text padding | `3.25px` above the line, `4.75px` below (optical centring, XTRM-1087) | `src/components/Composer.tsx:261` |
| composer box, empty | `56px`: `12px` + a `32px` textarea (line `24px` + `8px`) + `12px` | `src/components/Composer.tsx:254` |
| composer send button | `32px` hit area, `16px` bare glyph in the github tone (no fill, no box), `12px` above the box's bottom edge, centred on the text line | `src/components/Composer.tsx:308-319` |
| composer under-row | `6px` below the box, `12px` between items, left at the 12px text inset, right edge at the send glyph's right edge (20px inset) | `src/components/Composer.tsx` |
| composer stop control | `32px` hit area beside send, a bare `14px` outline square in ink (no fill, no box), drawn only while the target works; Esc in an empty box is the same action | `src/components/Composer.tsx:290-306` |
| sidebar row padding | `8px` horizontally on the tree, `4px` vertically on a pane or specialist row | `src/components/sidebar/geometry.ts` |
| thread content padding | `3rem` on a wide screen (`sm:px-12`) | `src/styles.css:1063-1084` |
| chat lane | `46rem` default, `72rem` wide, custom from `36rem`, Full | `src/lib/chat-width.ts:12-18` |

Generic radii stay at 6/8/10px (`src/styles.css:377-379`). The 2026-12-17 operator ruling refines
surface roles: agent/Intercom/specialist 16px, operator 18px (joined corners 6px), composer 20px,
popup 14px, sidebar row and code frame (including Mermaid diagram frames) 10px. Shared avatar monograms
(including stopped-turn monograms) are circular (50% radius) at their existing dimensions; badges and
inline code keep 4px. Compact controls retain their original radius.

### 4.4 Icon ladder

The registry, the sizes and the stroke rule are the console's (`src/shell/icon.tsx:14-64`). A glyph never
exceeds its row's text (console-ui-system.md §3.4).

| step | class | px | use |
|---|---|---|---|
| `micro` | `size-[0.75rem]` | 12 | inline marks inside a label |
| `text` | `size-[0.8125rem]` | 13 | hover actions, delivery marks |
| `xs` | `size-[0.875rem]` | 14 | row chevrons, fold chevron |
| `sm` | `size-4` | 16 | inline chrome, the composer's send glyph |
| `nav` | `size-4` | 16 | nav-level chrome |
| `md` | `size-[1.125rem]` | 18 | panel headers |
| `lg` | `size-5` | 20 | empty states |

Stroke width is 2 at `micro` and `text`, 2.25 above, against lucide's default 2
(`src/shell/icon.tsx:66-67`). The registry carries only the names the viewer uses; a missing name is a
type error, not a runtime fallback.

### 4.5 Motion

Every animation, its reason, and its reduced-motion branch. All of it is in `src/styles.css:732-766` and
`:792-802`; the rules are console-ui-system.md §18.

| name | timing | carries | reduced motion |
|---|---|---|---|
| `viewer-pulse` | `1.6s ease-in-out infinite`, opacity 0.35→1, scale 0.85→1 | a working agent's dot | no animation, opacity 1 |
| `viewer-fade` | `1.8s ease-in-out infinite`, opacity 0.45→1 | a dot that needs the operator; a fold row's `Working` word | no animation, opacity 1 |
| `presence-in` | `150ms ease-out`, opacity 0→1 | a presence row that starts | none |
| `xtrm-shimmer` | `2.2s steps(30) infinite` | a stepped sweep over muted text while a step runs; pauses off-screen via `data-paused` | none |
| `xtrm-fade-in` | `600ms ease-out both` | a block that arrives after first paint; never replays on reopen | none |
| `.xtrm-meta` | — | row metadata, always visible (the hover reveal left an empty gap; operator, 2026-12-01) | — |
| composer box | `150ms` background and drop shadow | focus state | none needed (not motion) |
| shell resize | `250ms cubic-bezier(0.32, 0.72, 0, 1)` | the sidebar plane and its collapse, never during a drag | none needed (a user gesture) |
| fold fade | static mask, 4rem eased stops | the cut of a folded message | none needed (not motion) |

The fold fade is a mask, not an overlay colour, so no colour has to match the bubble or card behind it
and the cut has no visible edge (`.xtrm-fold-fade`, `src/styles.css:862-875`). Its stops are eased over
`4rem`: `0.92`, `0.74`, `0.48`, `0.22`, `0.06`, transparent.

### 4.6 Status colour

Status is carried by a dot, never by a word. The mapping is one table per surface, both in
`src/lib/status-dot.ts`.

Sidebar `attention` is the one state that is not a dot: the row draws the permission card's own
`ShieldAlert` in `danger` on the dot's 14px slot (operator, 2026-12-01 — a worker waiting for approval
must be unmistakable, and the accent hue is also `working`'s). Every other state keeps the dot, so the
tree still reads as one language with a single, earned exception.

| state | thread and presence (`STATUS_DOT` `:13`) | sidebar (`SIDEBAR_DOT` `:44`) | word (`:24`, `:71`) |
|---|---|---|---|
| working | `bg-accent viewer-pulse` | `bg-accent viewer-pulse` | Working |
| attention | `bg-accent` | the shield mark (`SIDEBAR_MARK`), `danger` | Needs you |
| quiet | `bg-ink-faint` | `bg-ink-muted` | Quiet, plus the age from the server's note |
| waiting | `bg-success` | `bg-ink-muted/75`, no dot drawn | Waiting |
| idle | `bg-ink-faint/50` | no dot drawn | Idle |
| error | `bg-danger` | `bg-danger` | Failed |
| unknown | `bg-ink-faint/30` | hollow ring `border-ink-muted/75` | Unknown |

Two differences between the surfaces are deliberate. The sidebar plane is small and every dot must keep
the 3:1 non-text minimum against it, which `ink-faint` misses at 2.74:1 in light and 2.93:1 in the
console dark plane, so the sidebar uses `ink-muted` (`npm run test:contrast`,
`scripts/contrast-check.mjs`). And the sidebar draws nothing for `idle` and `waiting`: the absence of the
dot is the state (operator ruling 2026-11-26, XTRM-1058). The pane and specialist rows' inline
activity slot draws no empty slot for those two states (operator, 2026-12-15), and the row draws no
status text: the mark is the state, and the word lives in the mark's tooltip, the slot's title and the
row's `aria-label` (`SIDEBAR_DOT_SHOWN` `:60`, `src/components/sidebar/SidebarDot.tsx`).

The dot's label is `Working`, `Needs you`, `Quiet 16m`, `Waiting`, `Failed`, `Idle` or `Unknown`
(`sidebarDotLabel`, `:85-90`). `Quiet` takes its age from the server's note, so the tooltip answers "for
how long" without opening the presence panel. The sidebar shows an elapsed duration only when the
payload carries a real start — a specialist activation's `dispatchedAt` (`RowElapsed`, compact `42s` /
`4m` / `1h05m`) — and never derives one from the transcript's last-write timestamp.

## 5. Layout

### 5.1 The shell frame

| part | value | source |
|---|---|---|
| header | `44px` (`h-11`), `12px` padding, `16px` from `sm` | `src/components/ViewerHeader.tsx:190` |
| sidebar plane | default `264px`, limits `220`–`360`, persisted as `sidebarWidth` in `xtrm.console.layout.v1` | `src/shell/layout.ts:12-15` |
| resize handle | `8px` hit area, absolutely positioned on the panel's edge and centred, so content starts at the panel's width | `src/shell/resizable.tsx:157-160` |
| resize keyboard | ArrowLeft/Right move `16px`; Home and End go to the limits; the handle is a focusable `separator` with `aria-valuemin/now/max` | `src/shell/resizable.tsx:21`, `:110-160` |
| collapse | the plane animates to `0` width, focus moves to the reopen button, `Ctrl/Cmd+B` toggles | `src/shell/ConsoleShell.tsx`, `src/shell/layout.ts:20-93` |
| narrow screen | below `768px` the sidebar is an overlay that starts closed, is never persisted, and closes with the same key | `src/shell/layout.ts:74-93` |
| shortcuts | suppressed while a text field, dialog, menu or listbox has focus | `src/shell/layout.ts:27-31` |

### 5.2 The reading lane

One variable drives the thread, the composer and the presence line, so they always align
(`src/styles.css:1063-1084`): `--chat-lane`, set from `src/lib/chat-width.ts`. Thread content carries its
own `3rem` side padding, so its box is the lane plus `6rem` and its text column equals the lane. Below
`640px` the lane is the full column and the setting has no effect. Presets: Comfortable `46rem`
(default), Wide `72rem`, Full, and a custom value from `36rem` up to the Full width
(`src/lib/chat-width.ts:12-18`).

### 5.3 Row densities

| surface | height | source |
|---|---|---|
| sidebar session and window rows | `28px` | console `sidebar` density, console-ui-system.md §4.2 |
| sidebar pane and specialist rows | `44px` without an issue title / `60px` with one (`2.75rem` / `3.75rem`: identity/status, optional title, metadata, `py-1`) | `src/components/sidebar/geometry.ts:33-40` |
| presence agent rows | `32px`, `44px` on a narrow screen | console-ui-system.md §4.2.1; `src/components/presence/PresenceLine.tsx:283` |
| thread tool-call, grouped tool-call and turn-fold lines | `24px` (`min-h-6`) | console-ui-system.md §4.2.1; `src/components/ActivityDisclosure.tsx:74`, `:161`, `:235` |
| operator message recipient | one `text-xs` line inside the bubble; delivery in its lateral rail | `src/components/ChannelView.tsx` |

The 24px lines are a documented, height-only exception: they are a log read in sequence, so they need no
28–32px pointer target, their type stays on the ladder, and their text stays `ink-muted`, never
`ink-faint` (console-ui-system.md §4.2.1; reasoning in `docs/design/t3code-chat-audit.md` §3.3 and §10).

### 5.4 Narrow screens

At `390px`: the sidebar is an overlay, the chat lane is the full column, the composer's mouse hint is
hidden (`sm:block`) while the target, model and effort stay on the under-row, presence rows grow to
`44px`, the operator bubble is capped at `80%` of the lane, and every table in rendered markdown scrolls
inside its own box. The sidebar gate and the rows gate run at `1440` and `390` in both themes
(`scripts/sidebar-gate.mjs`, `scripts/rows-check.mjs`).

## 6. Components

Shared primitives (`src/components/ui/*`) are the shadcn AI Elements chat patterns on the console tokens:
`Message`, `MessageContent`, `Bubble`, `BubbleContent`, `Markdown` and the scroller.

### 6.1 Sidebar tree and its rows

Purpose: the tree of sessions, windows and panes, and the scope picker.

States: expanded or collapsed plane; overlay on a narrow screen; selected scope; focused row; hovered
row; and a per-agent status dot with the seven states of §4.6, `idle` and `waiting` drawing nothing.

Tree rows keep a 4px interline so adjacent hover and selected fills stay distinct rather than merging.
Rows: a session or window row is one 28px line — name, chevron, and on hover the row's own `+`; a window
with one pane has
no row of its own. A pane row has a 20px identity/status line, a 16px issue-title line when a
Substrate title is known, and a 16px metadata line. With 4px vertical insets this is 44px without a
title or 60px with one at a 16px root. Line 1 keeps the host, the agent name in reading ink at
regular weight and the specialist disclosure on the left; the native status mark sits on the right
(operator, 2026-12-15). A state that draws no mark (idle, waiting) draws no empty slot or text either:
the state word lives in the tooltip and the row's `aria-label`, not as `Failed`, `Waiting` or any other
word on the row. An activity timestamp is not an open-turn start; no working duration is inferred from
it. The payload exposes no real turn start for an agent row, so the pane row shows no duration.
Line 2 is the Substrate title at text-xs in ink-muted, one truncated line; when the title is unavailable
the line is omitted entirely (never a placeholder). A missing title never adds height.
The last line uses text-xs in ink-muted: a 10px neutral provider glyph immediately before the role, the
role at regular weight in muted ink, a muted middle dot, and the repository name
truncating. The folder glyph is gone. The specialist count, when present, sits between the agent name
and the disclosure chevron on row hover or focus-within, with no reserved slot at rest; the Substrate
key follows the repository in the leading group after the same muted middle dot as the plain compact
monospaced muted-ink reference (no pill or background), and only the linked PR takes the trailing edge, right-aligned with its
state-colored glyph and readable number. Pi and Claude use T3 Code's SVG geometry with Threads' icon-ink and currentColor,
not brand colors. A claim/journal association is not a lifecycle state. PR glyph color comes from the
existing state tokens; the number uses readable muted ink at `text-2xs`, matching the Substrate
key so the two references share one size. Existing PR links remain usable.
The indented row's own width controls truncation: the repository truncates in place; at the narrowest
container (≤ 11rem) the issue reference yields so the provider, role, repository and the PR glyph with
its number stay, with no horizontal overflow at 220, 264 or 360px sidebar widths. No
provider-specific breakpoint or extra backend lookup is introduced.
Every role is regular weight in muted ink; transcript chips and marks retain the role colours.
Specialist hierarchy, menus, launcher and host rules remain unchanged. Specialist rows follow the same grammar where applicable: status mark and real elapsed
duration (from `dispatchedAt`) on line 1, the issue title in the same text-xs ink-muted single line on
line 2 when present, and model · repository · plain issue reference with only the PR at the trailing
edge of the metadata line.

The tree is keyboard operable with roving focus: one `treeitem` per row, Arrow keys move, and the row's
accessible name includes the provider, associated issue when known, native state and host words.

**Host glyph.** Every row that speaks for a window carries one glyph before the name: the lucide `monitor`
when every agent in that window runs on the machine that serves the viewer, the lucide `server` when it runs
on another host (XTRM-1155, for XTRM-1139). A single-pane window has no row of its own, so its stand-in pane
row carries the glyph. A window that mixes hosts draws no window glyph: each pane row then carries its own,
in front of the agent name. The glyph paints in the row's chrome ink role (`text-icon-ink`, `--x-icon-ink`)
and never exceeds the name's line; it is decorative, and the row's accessible name ends with the host in words
(`this machine`, `host <id>`). Every name in the tree — session, window and pane — paints in the reading role
(`text-read`), so the sidebar follows the same Standard/Soft choice the chat follows; the row level then reads
from weight, indent and the chevron. The rule
is one function over `ViewerAgent.host` (`src/lib/host-glyph.ts`): an absent host is this machine, so every
row draws the monitor until XTRM-1139 stage 1 reports hosts. The glyph sits in the leading text run, so moving
it to the row's right edge, beside the status dot, is a single call-site change.

### 6.2 Shell frame, switcher and header controls

Purpose: the console frame around the viewer, and the controls that change how the thread is read.

`ConsoleShell` owns the 44px header, the drag-resizable sidebar plane, the collapse-to-zero state and the
reopen button (`src/shell/ConsoleShell.tsx:50-65`, `src/shell/layout.ts:12-93`, `README.md:34-38`).
`HalfSwitch` is the Work / Threads switcher; its selected colours follow the top-right view control per
palette (XTRM-1024 seq13, seq14).

`ViewerHeader` (`src/components/ViewerHeader.tsx:155`) holds the trail, the view tablist (Channel, All
events; `:31`), the chat-width control (`:74-153`), the Colours control and the theme toggle; it also
carries the sidebar's reopen button while the sidebar is closed, and the phone's New thread button. States:
current view, current palette, width preset or custom, a closed sidebar (which swaps the collapse control
for the reopen button), and a suppressed shortcut while a text field has focus. The collapse tooltip opens
on hover and keyboard focus only, never on shell focus, and never covers the Sessions heading (XTRM-1044).

**The trail.** The bar's left edge names the scope as a breadcrumb: session, then window, then agent — one
crumb per level the scope sits under, built by `scopeTrail` (`src/lib/scope.ts`) and rendered by
`Breadcrumbs` (`src/components/Breadcrumbs.tsx`). Every crumb but the last is a button that selects that
level's scope (`trailCrumbs`, same module, owns the wiring); the last is text carrying `aria-current="page"`,
so the current page is never a link to itself. The host is not a step: the operator dropped it on
2026-11-28 because the sidebar's host glyph already carries it (§6.1), and the agent count left the bar on
the same day because it repeats the count the sidebar shows. With no resolved scope the bar shows `No agent`
in the leaf's place.

**One row, one geometry.** The bar is the sidebar's row (operator ruling 2026-11-28: "imagine an Excel
sheet and a row on it"): 44px high, 13px text in a 20px line box, every mark centred on the row's centre
line. Two ladders share that line: a chrome control's glyph is the console's 16px (`IconButton`, size `sm`,
the console's own 28px box with a 16px glyph — operator ruling 2026-11-30 that the viewer's chrome matches
the console's), and the chevrons inside the trail are row glyphs at 14px (`xs`). The rule reaches the
tablist, the crumbs, the icon buttons, the Colours trigger and the chat-width control, and
`scripts/sidebar-gate.mjs` asserts it by measurement rather than by reading class names.

**The sidebar's action rows.** Above the Sessions header the sidebar draws two action rows of its own:
`+ New thread` and `Agent graph`, in that order, with a half row of air between the actions and the header
(`src/components/sidebar/ActionRow.tsx`; operator ruling 2026-11-30, which moved them above the header from
their first placement below it). Their labels paint in the reading role, so they follow Standard/Soft
with the tree (operator ruling 2026-11-30). Each
is a 28px row in the tree's geometry (`geometry.ts` `ROW_BASE`/`ROW_ONE_LINE`), labelled in the console
sidebar header's weight (`text-sm font-medium text-ink`, xtrm-app `AgentSidebar.tsx:238`), with a 14px
leading glyph in `ink-muted`; the graph row carries `aria-pressed` while the graph is open. They replaced
the 20px `+` and graph affordances that sat on the Sessions header itself, so the header now carries no
button. Both rows are real buttons in the tab order, unlike the pointer-only affordances they replace, and
each row's `data-testid` (`new-thread-row`, `graph-button`) is what the launch, draft-row, row-menu and
graph gates drive.

**The settings row.** The foot of the sidebar carries the appearance settings, in the console's
`SourceFooter` shape (`packages/xtrm-app/src/shell/ContextSidebar.tsx`, the `ExpandPopover` in
`ui/expand-popover.tsx`): one 28px `bg-strip` row with the gear, the word *Settings*, the value it
currently holds and a chevron that flips when it opens. The row's copy is drawn again inside the
popover as its header, so the panel grows out of the row's outer edge: same width, same corners, and
the console's two strip shadows (the row rests at `shadow-strip`, the open panel lifts to
`shadow-strip-open`). The panel holds Theme, the five palette presets, the Mix rows (Sidebar, Chat,
Text) and Chat width, so the top bar carries no appearance control at all; that is the point of the
move, and what lets the two sidebars converge when the apps merge (operator, 2026-12-01). Every
control in it is the same segmented composition the top bar's switcher uses.

**The Sessions header.** A static section header, not a control: the console's `SectionHeader` type
(`text-xs` medium, `packages/xtrm-app/src/ui/section.tsx:57`) in a 32px box whose 12px text offset matches
the action rows, in `--x-ink-muted` rather than the console's `--x-ink-faint`, because faint is 3.31:1 on
the sidebar plane and the header is 11.52px text. It carries no count — the agent count left the rows and
the header on 2026-11-30, since the tree's own rows say what a fold holds and the count repeated it — and no
focus stop: it is out of the tab order and draws no hover. A right-click or a long press still opens the
session-scope menu (`Collapse all`, `Expand all`), which is now its only entry point. Simulation:
`scripts/sidebar-gate.mjs` asserts the 11.52px size, the weight, the muted ink against the row's own role,
`tabIndex -1`, zero child spans, and that no `[data-count]` survives in the tree.

### 6.3 The resize split

Purpose: one draggable pane boundary, with the console's geometry.

`ResizableGroup` provides the width and the drag state; `ResizablePanel` writes the size during render;
`FillPanel` takes the rest; `ResizeHandle` is the `8px` separator (`src/shell/resizable.tsx`). States: at
rest; hovered (the handle shows its `accent` line on focus); dragging (no width transition); focused
(keyboard operands); collapsed (the handle is hidden and focus moves to the reopen button).

This component replaced `motion-panels` in XTRM-1067: the library cost a `151 kB` chunk, `51 kB` gzip, for
a width, a clamp, a drag, two arrow keys and a collapse. The console's values are unchanged
(`264` / `220`–`360` / `250ms` / `cubic-bezier(0.32, 0.72, 0, 1)`) and the sidebar gate checks the drag,
both clamp edges, persistence, the keyboard path, the collapse and the reopen.

### 6.4 Thread rows: the operator message

Purpose: show what the operator sent, as one scan-friendly block.

States:

| state | what shows | source |
|---|---|---|
| at rest | recipient inside the bubble; delivery mark to its left, centred | `src/components/ChannelView.tsx` |
| hovered / focused | Copy and the outgoing timestamp appear without geometry changes | `src/components/TranscriptMessageActions.tsx` |
| sending | spinner in place of the mark; reduced motion disables spinning | `src/components/ChannelView.tsx` |
| seen | double check in `ink-muted` | same |
| replied | double check in `accent-ink` | same |
| not sent | reason and danger X together in the left rail; dismiss on hover or focus | same |
| folded | clamped at `11rem` with the eased mask; the fold control remains inside the bubble | `src/styles.css:877-881` |
| joined | consecutive operator messages retain the joined-corner shape | `src/components/ChannelView.tsx` |

The operator bubble is #009fe5 blue with white ink; the recipient is always readable or available in full
via its tooltip. A normal bubble caps at 80% of the lane and leaves enough room for the lateral
rail; a failed delivery can narrow the bubble to fit the persistent reason beside the X.
No permanent time/action footer remains. Actions reveal on pointer hover or keyboard focus,
and touch surfaces keep them available. The outgoing timestamp is positioned below the bubble,
right-aligned with the message text inset rather than the bubble's outer edge; the inter-message
gap is 0.875rem, not a row reserved for metadata.

### 6.5 Delivery marks

What the operator can know about a prompt sent through `tmux send-keys` (`src/lib/delivery.ts:4-19`). Only
the newest operator message per agent carries a state; older ones are history (`latestUserIds`, `:52`).

| mark | icon | word | colour | when |
|---|---|---|---|---|
| Sending | `loader` (spinning) | Sending | `ink-muted` | the send request is in flight; an optimistic row |
| Sent | `check` | Sent | `ink-muted` | `send-keys` returned; the transcript has no echo yet |
| Seen | `checkCheck` | Seen | `ink-muted` | the prompt is in the agent's transcript |
| Replied | `checkCheck` | Replied | `accent-ink` | the same agent has since settled a turn |
| Not sent | `circleX` | Not sent | `danger` | the keys did not reach the pane; the reason is shown as text |

Each mark is `role="img"` with the word as its accessible name and a sentence as its tooltip: for
example "Sent: the keys reached the pane. The prompt has not appeared in the transcript yet."
(`src/components/ChannelView.tsx:32-38`). A failure is the one case that also carries text, because the
reason is what the operator needs to read.

### 6.6 The agent turn and the tool fold

Purpose: one scannable line per event, and the machine's own work collapsed behind it.

States: running (the fold row reads `Working` with the `viewer-fade` animation); settled (the fold row
reads `Worked for 1m 12s`, or `N steps` when the turn has no usable duration, with a detail suffix);
failed (`<n> failed` in `danger` with a dot); expanded (the activity rows); collapsed. `ActivityRow` is
one tool call, `GroupRow` groups repeats as `label ×N`, and all three line kinds are `24px`
(`src/lib/fold.ts:14-70`, `src/components/ActivityDisclosure.tsx:74`, `:161`, `:235`).

A settled turn's detail opens inside the thread as `--x-inset` panels; the thread itself never navigates.

**Narration stays in the flow.** An assistant message that carries text and a tool call in one record
narrates while it works; that text used to be dropped, so the channel showed only tools, thinking and the
settled reply (defect fixed 2026-11-30). `addPart` now records a `text` activity item
(`src/lib/thread.ts:112-126`), and `turnBlocks` splits the turn body at each narration into prose and runs
(`src/lib/fold.ts:24-64`): the narration renders as ordinary prose, and each run keeps its own fold line
with its own duration and tool count. The settled reply's own text parts are excluded, so nothing is
repeated. The operator asked for narration inline rather than folded, because it is the agent saying what
it is doing, not another tool. Each prose block and the settled reply now sit in the agent's own bubble
(operator's experiment, 2026-12-12): a neutral grey at most three quarters of the content column, wrapping
prose only — a tool run keeps its full-width card. Inline code inside that bubble takes the code frame's own
plane, because the bubble grey and `--color-control` are within two steps of each other and the chip
disappeared.

### 6.6a A diagram in a reply

Purpose: a ```mermaid fence in a reply is a picture, not source (operator, 2026-12-04).

States: idle off-screen (nothing drawn, nothing loaded); drawing; drawn; failed. Only a fence near the
viewport is drawn, so one diagram in a long transcript costs nothing up front — the library is imported
on demand and arrives as its own chunk (§8.1). While a redraw runs the previous drawing stays on screen.
A theme, palette or text change redraws it in place; the block never returns to source between draws.

Look: the code frame's own family (`src/components/Mermaid.tsx`). The frame is `.xtrm-code` (`.xtrm-diagram`
beside it), the meta row is the same `[data-action-row="code"]` line with the word `mermaid` where a code
frame names its language, and the actions are the code frame's copy — which copies the source, since the
source is what a reader can use again — plus one toggle the code frame has no use for: fit to the lane, or
original size (`src/shell/icon.tsx:48-50`). The chart uses the document's tokens at draw time, so all five
palettes and both themes come out right with no second palette to maintain. Titles are ink, labels are ink
or muted, and a note or a critical bar keeps the token that already means it. There is no gradient and no
drop shadow, because the console paints with planes and hairlines. A diagram label never goes below
`11px`.

Width: a wide diagram keeps its natural size and scrolls inside its own frame, the rule every table in
rendered markdown already follows (§5.4). Fit-to-lane is a reader's choice, not the default, because
scaling a wide diagram down turns its words into a grey smear.

An author's own fill is theirs to keep. A reply may write `classDef bad fill:#fde8e8`, and that tint
carries the meaning the diagram was drawn to show, so the console does not override it. A
`%%{init: themeVariables}%%` directive is the other route to the same thing and also repaints a box
(`mainBkg` reaches every node rectangle), which is why the pass below measures the ground a label lands
on rather than knowing where the colour came from. What the console owes a reader is the other half: the label
on that shape must still read. Mermaid colours a label from its theme and does not follow a fill the
author supplied, so before the drawing is placed every label's actual ground is measured and a label
under the contrast floor is repainted with whichever token reads best on that ground — never a new
colour, only `--x-ink`, `--x-deep`, `--x-surface`, `--x-control` or `--x-raised`, which is why one pass
resolves correctly in all five palettes and both themes. Without it, a light author fill under a dark
transcript came out as pale text on a pale box at about 1.1:1 (operator, 2026-12-04).

A reply may also steer the renderer itself with a `%%{init: ...}%%` directive, and mermaid merges a
directive into its config for that render. Two of those keys would take the console's styling away from
it: `themeCSS` replaces the scoped stylesheet above (measured: a directive painting `#ff00ff` recoloured
every node box) and `htmlLabels` moves labels into a foreignObject, where a remote `<img src>` is
fetched. The render therefore names a `secure` list — `theme`, `themeCSS`, `themeVariables`,
`htmlLabels`, `look`, `layout` — so those keys are dropped before the render and a drawing is always the
console's. Three of those entries are the security half (`themeCSS`, `htmlLabels`, and `theme`, which
would otherwise let a directive regenerate the palette); `themeVariables` is a design decision on top —
a directive's values are already character-filtered by mermaid, so blocking them is "the console owns
the palette", not a closed hole. `securityLevel: "strict"` is the other half: mermaid's DOMPurify pass strips handlers and
scripts, and what survives a hostile reply is at worst a fetched image, not executed code.

Failure: a fence mermaid cannot parse keeps its source on screen with a quiet `Shown as source: <reason>`
note. The block is never an empty box and never throws into the thread.

The colours mermaid bakes past its theme variables — a sequence actor box, the ER cardinality markers,
the journey palettes, the gantt axis — are reached by a small scoped stylesheet the library accepts, where
every value is still a `var(--x-*)` resolved against the document; the journey palettes it keeps in a
separate config are set the same way, and its actor marks are `circle.actor-N` as well as `rect.actor-N`,
because a journey with several actors draws both (`src/lib/mermaid.ts`). `npm run test:mermaid` draws a
flowchart, a journey, a sequence, an over-wide one and one carrying a `%%{init}%%` directive that tries to
replace `themeCSS`, and asserts that every colour the theme's drawings paint is a token value, that a
wide drawing scrolls rather than clips, and that the directive's magenta appears nowhere, in both themes
and across the palettes. That breadth is the point: a journey's actor circles were
still mermaid's chartreuse and lawn green for one round because the gate drew only a flowchart, and a
chartreuse circle is invisible to a test that reads one frame.

### 6.6b Agent message highlighting

There are no chain lines in the avatar gutter. Clicking a non-interactive part of an agent turn, an Intercom
message, or a specialist prose bubble pins the sender: the clicked message's surface gets a strong
inset accent ring and tint on its own rounded edge (`data-agent-highlight="selected"`; inset, not an
offset outline, because the surfaces carry no border for an outline to attach to), and every other
loaded message from the same sender gets the same accent treatment at matched strength, so they stay
findable while scrolling. Hover highlights nothing. Clicking the same sender again, clicking outside
any message, or pressing Escape clears the pin; Copy, Reply, rich-reference controls, and active
text selection never toggle it. The highlight is ring/tint only (no layout shift, no geometry measurement); a
MutationObserver reapplies it when earlier history prepends rows, and the selected marker follows the
clicked element itself, not its position. `scripts/rows-check.mjs` asserts hover is a no-op, the
selected/matched counts per sender, sender switching, pin persistence after pointer leave, and every
clear path.

### 6.7 Intercom cards

Purpose: peer traffic shown as a card, not folded into tool noise (`README.md:177`).

States: collapsed to three rendered lines (`3 * 25.6px`) with the eased mask and `Show more`; expanded
with `Show less`; failed (danger mark, the reason as text); reply requested (an accent dot and `reply
requested`); and the ordinary accepted state.

Layout: a 24px monogram, then `from → to`, a delivery mark and the time on the same line, then the body,
then the optional delivery/reply-request status and the lateral actions (`src/components/IntercomCard.tsx`). The card shows `Sent` or `Received`
as the mark's label.

Width: the bubble hugs its text and caps at `80%` of the row, the operator bubble's own cap, so a peer
message reads as a message and not as a full-width panel (operator, 2026-11-30).

The message id and runtime remain transport detail. Copy is available on hover or focus; Reply is available only when the author is verified and the channel can route a reply. The peer is a resolved session
name, never a socket path (`server/peers.ts`).

When both sides of one message are present, one card is shown: the send keeps its timestamp and position,
the receiver supplies the message id (`src/lib/thread.ts`, `README.md:177`).

### 6.8 Answering a permission prompt

Purpose: a gated command is answered from the viewer, not from the terminal (operator, 2026-11-30).

Where: a card above the composer, shown while any agent's pane holds an open permission prompt — the
same detection that paints the row `needs you` (`server/attention.ts`) — naming the agent that is
waiting. A gated command blocks its agent, so the card follows the prompt rather than the selection; the
first live test showed a prompt raised in the terminal and never surfaced, because another agent was in
view. The pane is read after 0.5 s of silence and at most every 0.8 s (was 5 s and then 1.2 s): a dialog waits for input, so it is silent the
moment it opens, and the slower guard delivered the card after the operator had already answered in the
terminal. A failed or timed-out pane capture is not cached: a waiting dialog freezes `window_activity`, so
caching a failed read at a later clock second would suppress retries and lose the alert. The card carries the
tool, the command the prompt is about, and four answers: `Allow`, `Always`, `Deny`, `Deny & stop`
(`src/components/PermissionCard.tsx`, mounted in `src/App.tsx`).

Look: the danger ink, not the accent, because the row it answers is `needs you` and the threat is the
command (operator, 2026-11-30: the panel is right, the rendering was not — too loud, wrong colours,
shapes too big). One header line at 13px (`danger` mark, `Needs you`, `· Bash`, the command in mono), one
action line at 24px — the activity row's rhythm, not a control row — and `Deny & stop` the only action in
`danger`. The command is extracted from the captured dialog by `permissionCommand`
(`src/lib/permission.ts`), so the card never pastes the terminal's frame; the captured dialog itself is
detail and sits behind `Show prompt`, the same affordance the tool fold uses.

Safety: the server never sends a key blind. `/api/attention/answer` re-discovers the pane, re-captures its
screen, and refuses with 409 unless the prompt is still open, because a key sent after the dialog closed
would type into a running agent's prompt field (`server/permission-answer.ts`, `server/api.ts`). The key
is provider dialog detail, so it lives on the server: Pi answers `y`/`a`/`n`/`s`, Claude Code answers the
number of the option whose own text says `Yes`, `Yes, and don't ask again` or `No`, and an action the
dialog does not offer is refused. Every answer writes one audit line with the action, the pane and no
prompt text. The route is a write: it needs the same-machine verdict, exactly like a send.

Speed: the route resolves the pane from the cached discovery and reads the fleet again only when that
cache cannot answer, because a forced `tmux` plus `ps` sweep is seconds spent behind a spinner
(operator, 2026-12-01). After the key it captures the screen once more and returns `cleared`, so the card
knows whether the dialog actually closed instead of waiting for the next poll to guess. The card itself
holds three states — idle, sending, answered-and-waiting — with a spinner on the pressed answer, a pulse
in the progress line, and, after six seconds still open, the sentence that says so. A session poll is ten
seconds; an answer reads again immediately and a few more times while the pane settles.

### 6.9 Presence line and panel

Purpose: what is running right now, above the composer, without a spinner in the thread
(`docs/design/working-presence.md`).

The collapsed line presents active agents, their monograms, and status dots
(`src/components/presence/PresenceLine.tsx`). It is transparent and ghost-like at rest and takes
zero height when no agent or specialist is active and no settled detail is open (supersedes the
earlier reserved-empty-line rule). On desktop, it expands upwards using
`src/shell/expand-popover.tsx` with its opt-in attached variant: one agent opens activity directly,
multiple agents open a list, and selecting an agent replaces the list with detail in the same
shell. The portal panel shares the composer dock surface's width, fill, blur, elevation, and outer
radius; its shell paints no independent fill, shadow, radius, or border, and decorative surfaces
stay pointer-transparent. The summary remains the bottom edge of the surface. On roomy mobile the
panel attaches upward in the same dock; insufficient space, including short viewports and virtual
keyboards, falls back to the existing bottom sheet. The summary derives from `presenceLine`
and membership changes are announced through `presenceAnnouncement` with `aria-live="polite"`.
Monogram pills wear a 2px canvas-coloured cut-out ring while the row rests on the canvas, and
drop it while the row wears the hover/focus wash or sits on the glass drop-up
(`docs/design/palette-console.md`).


### 6.10 Composer, target row and menus

Purpose: send one operator message to one agent, and answer a specific agent without retyping.

Geometry: a 56px one-line box that grows to `max-h-52` (`208px`), no border and no ring in any palette or
state, a fill one step above the canvas, a slight drop shadow, `16px/24px` prompt, a 32px bare send glyph
at the box's bottom right, and an empty attach slot on the left for a control that does not exist yet
(`src/components/Composer.tsx:225-319`). The box carries `--x-composer-fill`, `--x-composer-focus`,
`--x-composer-shadow` and `--x-composer-shadow-focus` (`src/styles.css:137-145`; `.xtrm-composer-box`, `src/styles.css:913-928`), so
a palette decides the step, the elevation and the focus signal without touching the component.

The two controls are bare glyphs (XTRM-1149). Send is a `16px` `CornerDownLeftIcon` — a return arrow, the
gesture the button sends — in `text-github`, whose hover steps to `text-github-hover`; Stop is a `14px`
outline `SquareIcon` in `text-ink`, whose hover shifts opacity. Neither draws a background box, both keep a `32px` hit area, their `aria-label` and `title`, and
a `focus-visible` accent ring; a disabled control fades to `opacity-30`, and the working spinner replaces
the glyph unchanged.

The box centres the painted band, not the line box. Inside a 24px line box a font's descender ink is
shallower than its cap height, so an evenly padded line draws its ascenders and descenders slightly low
in the box; the operator sees that as text sitting under the middle. The textarea therefore carries
`3.25px` above the line and `4.75px` below, and the measurement that binds is the rendered band: at a 2x
device ratio the placeholder and a typed line both paint across `20.5–35px` of the 56px box, the send
glyph across the same band, and every gap is within 0.25px of centre (`npm run test:composer` asserts
this on pixels, not on rects).

The target row sits under the box, right-aligned, 12px apart: the target (status dot, name, chevron),
its model, and its bare effort — for example `lead  claude-opus-4-8  high` (`:264-341`). The values come
from the agent's `model` and `thinkingLevel` through `composerMeta` (`src/lib/composer-meta.ts`); a missing
value is omitted, never invented. The row is 14px against the 16px prompt, muted, with no chips and no
borders.

Beside the model name the composer draws the agent's context usage (XTRM-1087): a 14px ring whose arc is
the fraction of the model's window the transcript fills, with the track at 22% of the tone colour. The
tone steps from `ink-muted` under 75% to `ink` from 75% and `danger` from 90%, and the accessible name and
tooltip carry the number, for example `46% of 200k tokens` (`src/components/ContextRing.tsx`). The
fraction is the newest assistant message's input plus its cached prefix, read from either runtime's
transcript, and the window comes from a model table in `src/lib/context-usage.ts`; a model the table does
not know, or an agent with no usage, draws no ring rather than a guess.

The agent menu opens upward from the target it belongs to, anchored to the right edge of the target group
so it meets the send button's right edge, sizing to its rows between `14rem` and `20rem` and never wider
than the screen (`:270-300`). The status word sits on each row's right.

The two controls keep their names: `aria-label` for the screen reader and a `title` naming the key, `Send
(Enter)` and `Stop (Esc)` (`:290-320`).

Other states: empty with a placeholder and the mouse hint (`@ to mention`, `text-2xs`, hidden below
`sm`, starting on the box's own 12px text inset so it lines up with the prompt above and the effort text
opposite, XTRM-1153); draft; addressed; sending (the send glyph becomes a spinner); error
(`text-2xs` in `danger` under the box); gone (the target pane left — the composer disables and the reply
bar drops, `src/lib/reply.ts:14-27`).

The composer addresses the pane itself, else the most recently active agent of the scope; `@` opens the
agent list; Escape clears the reply bar before it clears the draft (`src/lib/reply.ts:41`). Newlines
flatten to spaces for this version (`README.md:121`). The optimistic user row disappears when the matching
user event appears in the transcript.

### 6.11 Scroll pill, new-since divider and the follow policy

Purpose: keep a reader's place, and show what arrived while they were away.

The pill appears only when the reader is not at the end; it reads `Scroll to end`, adds `· N new`, and
never steals the composer's focus (`src/components/ui/message-scroller.tsx:640-660`). The follow policy is
one function (`src/lib/stick.ts:8`): smooth only while at the end and content is arriving, never for a
reader who scrolled up, and the reader's own input ends it. A send is the one exception: it pins the
viewport to the end even when the reader had scrolled up, and the intent survives the optimistic-to-echo
swap and the reply; a wheel, touch, pointer or key gesture clears it so a deliberate scroll-up wins
(XTRM-1064).

The new-since divider is a single line, `New · N`, placed at the first item after the scope's last-read
time. The baseline is frozen for the visit, so the divider does not walk away while the reader reads
(`src/components/ChannelView.tsx`, `src/lib/readstate.ts:69-103`). Operator rows never count as unseen
(`unseenTimelineItems`, `:92`).

### 6.12 All-events view

Purpose: the raw event log, for debugging rather than reading.

Loaded on demand as its own chunk (`src/App.tsx:51`, `:552`), with a light `Loading events…` line as the
Suspense fallback. It is the one view that renders the model as data: effect, time, agent, payload.

## 7. Interaction and accessibility

**Keyboard.** The sidebar is a `tree` with roving focus (`src/components/sidebar/SessionTree.tsx:202`);
the presence panel is a `listbox` with its own key handler; the view control is a `tablist` with two
`tab`s (`src/components/ViewerHeader.tsx:31-40`); the chat-width control is a `radiogroup` with `radio`
items and a custom field (`:104-142`); menus are buttons with `aria-expanded` that open upward. `Ctrl/Cmd+B`
toggles the sidebar; Escape clears the reply bar, then the draft, then closes an open menu.

**Focus.** One global `:focus-visible` rule draws a 2px accent ring with a 1px offset
(`src/styles.css:420-422`). No component removes an outline without replacing it: the resize handle
replaces it with an accent line on its own edge (`src/shell/resizable.tsx:160`), the composer with its
inset ring. Collapsing the sidebar moves focus to the reopen button, so focus is never lost.

**Labels.** Every dot is `role="img"` with a state word, and carries a `title` (`src/components/sidebar/SidebarDot.tsx`,
`src/components/presence/PresenceLine.tsx`). The sidebar row's accessible name ends with that word, so a
screen reader hears `lead, Claude, pi-viewer, Quiet 16m` even though the row shows no word. Delivery marks
carry their word and a sentence. Status is never conveyed by colour alone: the dot differs in shape,
animation and label.

**Live regions.** The presence line announces changes politely (`aria-live="polite"`) and never
interrupts typing. Nothing else in the viewer is a live region: the thread changes under the reader
without announcement, which is correct for a transcript and wrong for an alert.

**Contrast.** Text meets 4.5:1 and every non-text mark meets 3:1 against the plane it sits on. Two gates
hold this: `npm run test:contrast` measures the status dots in five palettes and both themes, and
`npm run test:palette` measures the palette's text roles per palette and theme. Both fail the run rather
than warning.

**Reduced motion.** Every animation has a branch (§4.5). Under `prefers-reduced-motion: reduce` the dots
stay at full opacity, the shimmer and fades stop, the metadata transition is removed, and colour alone
still distinguishes every state.

**Pointer.** A coarse pointer reveals row metadata at rest (`@media (pointer: coarse)`,
`src/styles.css:833-837`), because hover does not exist there. The resize handle is `8px` wide with a
`16px` keyboard step; the composer's send button is `32px`; no transcript row is a pointer target.

**Motion and layout stability.** No row changes height on entering the viewport — `content-visibility` is
deliberately not used (`src/styles.css:724-725`). The scroller owns anchoring: rows are indexed once per
mutation, offsets are cached, and a reader's position is restored by index rather than by pixel.

## 8. Performance

### 8.1 What ships to the browser (XTRM-1067)

One chunk of `766.22 kB` (`240.10 kB` gzip) became four, and the heaviest view, the fonts and the resize
library each lost their weight. Numbers from the XTRM-1067 journal, measured with `npm run build` on
private ports.

| asset | before | after | gzip after |
|---|---|---|---|
| react + react-dom + scheduler | in the single chunk | `210.54 kB` | `65.70 kB` |
| the markdown stack | in the single chunk | `172.39 kB` | `52.00 kB` |
| app | `766.22 kB` | `228.36 kB` | `72.00 kB` |
| runtime | — | `1.09 kB` | `0.61 kB` |
| All-events view | in the single chunk | `4.77 kB`, loaded on demand | `1.81 kB` |
| CSS | `78.00 kB` | `90.36 kB` | `15.82 kB` |
| fonts | 8 subsets, `101.4 kB` | 2 latin faces, `43.27 kB` | — |
| app as built today | `307.21 kB` | `325.51 kB` | `102.24 kB` |
| mermaid (diagram fences, §6.6a) | not shipped | `5,386 kB` total, split into lazy chunks | — |

The split is a table of matchers in `vite.config.ts` (`build.rollupOptions.output.manualChunks`): react,
the markdown stack and motion. Mermaid is deliberately **not** in that table, and the next paragraph
explains why, because the obvious thing to do is wrong.

A named chunk is not neutral for a package that is imported dynamically. Naming mermaid made Vite hoist
its `__vitePreload` helper *into* the mermaid chunk, after which the entry chunk imported that helper
statically and the emitted `index.html` carried `<link rel="modulepreload" href="/assets/mermaid-*.js">`.
Every cold load therefore fetched 5.4 MB before the thread appeared — measured at `6,306,618` bytes
transferred for a page with no diagram at all. Left out of the matcher table, Rollup keeps the
dynamic-import boundary and mermaid is a request a reader makes only when there is something to draw:
the mermaid graph, `elk` (`1,503.47 kB`), `cytoscape` (`441.71 kB`) and mermaid's own chunks are fetched on
first draw, not on load. Served from `dist/`, a cold load is `13` requests and about `925 kB` to the
first thread, with no request for any mermaid asset (`scripts/load-check.mjs` is the instrument; a
served `dist/` is what proves the boundary, not the chunk names). Do not re-add the entry without
re-measuring.

The app chunk grew from `307.21 kB` to `325.51 kB` (`96.45 kB` to `102.24 kB` gzip) because the frame, the
token bridge and the fence detection are ordinary code. The fonts are two `@font-face` rules against the pinned fontsource
packages (`src/styles.css:15-29`): Figtree Variable 300–900 and Geist Mono Variable 100–900, latin only.
The viewer reads English tmux and agent text, so the four latin-ext and cyrillic faces were 58 kB of build
weight for nothing.

### 8.2 Cold load, measured

`npm run measure:load` (`scripts/load-check.mjs`) records requests, bytes and the time to the first
message bubble.

| serve | requests | bytes | first message bubble |
|---|---|---|---|
| dev (`npm run dev`) | 75 | 15,541,167 | 2,075 ms |
| preview (`npm run build && npm run preview`) | 10 | 669,909 | 2,060 ms |

The preview row's remaining bytes are dominated by the thread JSON: two `/api/thread` calls, `422 kB` in
that run (`README.md:44`). That is server territory, not bundle weight. `npm run preview` is the whole
production serve, because the `/api` middleware comes from the Vite plugin (`README.md:24-25`).

This table was taken before the diagram block (§6.6a) and its numbers still hold for it: mermaid is not
in any asset the cold load fetches, which is the whole point of the chunking note in §8.1.

### 8.3 The request path (XTRM-1066)

Measured on one session of 13 agents, gzip bytes per response:

| scope | before (scope ignored) | after |
|---|---|---|
| session | `376,410 B` | `377,505 B` |
| window of 6 panes | `376,410 B` | `316,955 B` |
| window of 2 panes | `376,410 B` | `80,991 B` (−78%) |
| pane, 75 events | `376,410 B` | `22,023 B` (−94%) |
| pane, 4,048 events | `376,410 B` | `246,637 B` (−34%) |

Warm response time fell from `0.11–0.32 s` for every scope to `2.1–4.3 ms` on a cached frame. The event
loop no longer blocks on discovery: `discover()` blocked `78–127 ms` per pass, `discoverAsync()` blocks
`14–20 ms`. Cold first request on a fresh server: session `1.36 s` → `1.19 s`; a 2-pane window
`0.141 s` → `0.017 s`.

Mechanism: the scope is applied server-side; one `ScopeView` per (scope, agent set, cache counter) holds
the filtered list and the memoized cut windows; discovery runs on a `2 s` async timer with an idle stop
after `60 s`; encoded frames are cached by (query, scope, agent-hash, cursor, revision) with async gzip,
16 frames or 24 MB; one stat pass per discovery (`server/stat-pass.ts`).

### 8.4 Render cost (XTRM-1065)

The thread no longer remounts on a scope change: the provider is not keyed by scope, and a thread-key
effect restores the new thread's position. Rows are memoized, the timeline is built once per payload, and
the presence line derives from the same timeline instead of building a second one. Measured on a
re-baselined worktree: idle `TurnView` renders under live writes fell 75% (`1128` → `282` in a 4.5 s
window), and 93% in a quiet window; a heavy scope switch stayed fetch-bound at `50–100 ms` with 106 row
renders, i.e. no regression. The first measurement in that issue was discarded because its baseline had
no rendered turns, and the corrected numbers replaced it (XTRM-1065 journal, seq 3).

The operator bubble's fold is decided from a text estimate rather than a `getComputedStyle` +
`scrollHeight` pair per mount, which removed one forced layout per operator message
(`src/components/ChannelView.tsx:145-148`).

### 8.5 Gates

| gate | checks |
|---|---|
| `npm run measure:load` | cold-load requests, bytes, first paint |
| `node scripts/perf-check.mjs` | idle turn renders, scope-switch time and renders, console errors |
| `npm run test:scope` | the thread request carries pane and window scope; frames differ per scope |
| `npm run build` | no chunk above `500 kB`; a warning fails review |

## 9. Turn state model

Summary of `docs/design/working-presence.md` §8 (authority: XTRM-1043). Three review rounds failed
heuristic classification (XTRM-1037, 1040, 1041), so one explicit state machine replaced them (code:
`src/lib/turn-state.ts`).

- **One effect per record.** The server classifies every transcript record as `open`, `step`, `reply`,
  `abort`, `fail`, `compact` or `none`, and carries it on the event (`entryEffect`,
  `server/session.ts:625`; `ViewerEvent.effect`). The table of which records produce which effect, and the
  three cases the record alone does not settle (Claude slash commands, Pi `custom_message` wake-up types,
  Claude `stop_sequence`), is `docs/design/working-presence.md:326-356`.
- **States.** `phase` is `none`, `open`, `settled`, `aborted` or `failed`; an open turn also records
  `loop`, and a failed one whether the error was a context overflow (`src/lib/turn-state.ts:42-54`).
  Transitions are `nextTurnState` (`:66`); `none` never changes the state.
- **Status.** The status and its note derive from the phase and the silence: `attention` on an open
  question or plan approval, else `quiet` after 15 minutes without a turn-moving write, else `working`;
  `waiting` when settled, `error` when failed, `idle` otherwise; permission prompts from the pane capture
  are applied last (`server/attention.ts:231`).
- **Time.** No timer enters the machine. The clock is `ViewerAgent.lastWriteAt`, the write time of the
  newest turn-moving record, a running maximum, clamped to the file time (`server/session.ts:691`).
- **Grouping.** The browser folds the same effects with the same machine (`groupAgent`,
  `src/lib/thread.ts`; `splitPresence`, `src/lib/presence.ts`), so the presence line and the thread cannot
  disagree about a turn. Meta events that carry an effect reach the browser; rendering still skips meta.
- **Proof.** The replay harness writes a transcript one record at a time and checks, after each record,
  that a fresh parse equals the incremental one, that no stopped row disappears, and that an open turn
  exists exactly while the status is live (`test/replay/harness.ts`). The server reads only trailing
  records (`resolveTurnState`, `src/lib/turn-state.ts:99-118`), which equals a fold from the start.
- **Known limits.** The model does not guess a retry before it is written, and an overflow reads as
  `error` until its compaction arrives (`docs/design/working-presence.md:481-497`).

## 10. Decisions log

Operator rulings that shape the app, with the durable record. "seq" is a journal entry of that issue.

| date | ruling | record |
|---|---|---|
| 2026-11-18 | Restraint: no new colour, no new tint; the console's six principles govern every component | console-ui-system.md §2.3, §2.1 |
| 2026-11-23 | The XTRM-853 design page is superseded by console-ui-system.md | console-ui-system.md §16 |
| 2026-11-25 | Working presence: build option B, the agent list above the composer | XTRM-1024 seq3 |
| 2026-11-25 | A read-only `tmux capture-pane` may detect permission prompts; nothing may send keys for them | XTRM-1024 seq3 |
| 2026-11-25 | Interrupt and approve/deny are shown, never clicked | XTRM-1024 seq3 |
| 2026-11-25 | Restyle = the t3code audit's top ten plus delivery state, new-since divider, quiet hint, failure roll-up; the contrast fix is ink-faint → ink-muted for text | XTRM-1024 seq3 |
| 2026-11-25 | The user bubble and composer radius was 10px (superseded by the 2026-12-17 surface-radius ruling) | XTRM-1024 seq2 |
| 2026-11-25 | 24px tool rows are a documented transcript exception | XTRM-1024 seq2 |
| 2026-11-25 | The viewer sits in the console shell, built from console primitives, with the console's values | XTRM-1044 |
| 2026-11-25 | Palettes stay as themes and switch at the top; the operator decides which stays | XTRM-1024 seq13 |
| 2026-11-25 | Presence pill border matches the background; message action rows never wrap | XTRM-1024 seq13 |
| 2026-11-25 | All roles remain; role text is bold for every role | XTRM-1024 seq13 |
| 2026-11-25 | Sidebar pane metadata shows the repository, not the cwd | XTRM-1024 seq13 |
| 2026-11-25 | Console palette restores the original switcher selected state; Threads gets stronger contrast; a folder glyph precedes the repo name | XTRM-1024 seq14 |
| 2026-11-25 | Push only, no PR | XTRM-1024 seq13 |
| 2026-11-25 | One explicit state model replaces incremental heuristics, proven by a real-transcript replay harness | XTRM-1024 seq12; XTRM-1043 |
| 2026-11-25 | Reply beside Copy aims the composer at that agent; no quoted text | XTRM-1045 |
| 2026-11-25 | Chat width: Comfortable 46rem, Wide 72rem, Full, custom from 36rem; one lane variable | XTRM-1042 |
| 2026-11-25 | The pane row's line 2 carries no state word; the dot carries the state, as in the thread | XTRM-1048 |
| 2026-11-26 | All five palettes stay — Threads, Threads soft text, Console, Console soft text, Desktop; the default remains Threads | XTRM-1024 seq17 |
| 2026-11-26 | Desktop palette (dimmer reading text) and soft-text versions of Threads and Console; muted text rises to #a1a1a1 for 4.5:1 | XTRM-1051, XTRM-1053 |
| 2026-11-26 | Composer: one-line 56px box, no border, target row with model and effort under it on the right | XTRM-1054, XTRM-1056, XTRM-1067 |
| 2026-11-26 | Composer: no border and no ring in any palette or state; a drop shadow, and a context-usage ring beside the model | XTRM-1087 |
| 2026-11-26 | The composer centres the painted ink band, not the line box: 0.75px more padding below than above | XTRM-1087 |
| 2026-11-26 | Stopping is allowed: Escape to the agent's own pane, from a Stop control while it works and from Esc in an empty box; approve and deny stay show-only | XTRM-1088 |
| 2026-11-26 | Folds sit inside the bubble or card with one wording; the fade masks the text itself | XTRM-1055 |
| 2026-11-26 | Reviewer roles run as specialists | XTRM-1024 seq14 |
| 2026-11-26 | Sidebar line 2 is text-xs in ink-muted, matching the line above | XTRM-1057 |
| 2026-11-26 | An idle or waiting agent draws no sidebar dot; the absence is the state | XTRM-1058 |
| 2026-11-26 | The operator's newest message carries a delivery mark, not a word; time, recipient and mark read as one line at rest | XTRM-1047 |
| 2026-11-26 | A long message folds inside its bubble or card, with the eased mask and the toggle inside it | XTRM-1055, XTRM-1047 |
| 2026-11-26 | The intercom card drops the message id and the runtime; they are transport detail | XTRM-1047 |
| 2026-11-26 | The agent menu opens upward from the target row, right-aligned to the send button | XTRM-1054 |
| 2026-11-26 | Bundle split and a lazy events view; latin fonts only; `motion-panels` replaced by an in-repo split | XTRM-1067 |
| 2026-11-26 | A send pins the thread to the end until the reader scrolls | XTRM-1064 |
| 2026-11-26 | Scope is applied server-side, discovery leaves the request path, frames are cached | XTRM-1066 |
| 2026-11-27 | Composer send and stop are bare glyphs: an outline square in ink and a return arrow in the github tone, no filled boxes, hover by tone or opacity; the hint reads only `@ to mention` | XTRM-1149 |
| 2026-11-27 | One scrollbar: every scroll container in both packages takes the chat's thin dim bar (`* { scrollbar-width: thin; scrollbar-color: var(--color-border-strong) transparent }` in the base layer), so no container falls back to the browser default; the composer's `@ to mention` moves onto the box's 12px text inset; the send button names its key (`Send (Enter)`) | XTRM-1153 |
| 2026-12-12 | One scrollbar, now 6 px and real: `*::-webkit-scrollbar` sets the width and colour, so the bar takes its own layout space instead of floating over the rows (a selected sidebar row could slide under the old overlay bar). The standard `scrollbar-width` stays for Firefox only, inside `@supports (-moz-appearance: none)`, because any standard value makes Chromium ignore the pseudo-element — including Tailwind's core `scrollbar-thin`, which is why `.scrollbar-thin` and `.thin-scrollbar` are reset to `auto` unlayered. Bars appear only where content overflows. | XTRM-1301 |
| 2026-12-12 | The sidebar tree and the thread scroller draw their own 6 px thumb (`ui/overlay-scrollbar.tsx`, portalled, fixed-positioned against the scroller's rect, shown while scrolling or hovered, hidden at rest) and hide the native bar with `.overlay-scroll`. Reason: the operator reads the app in Ladybird, which parses `scrollbar-width` / `scrollbar-color` and honours neither (measured 9 px and the same paint for auto, thin and a custom colour) and draws that bar over the row; only `scrollbar-width: none` is honoured. Because an unlayered rule beats every layer, the unstyled `* { scrollbar-width: thin }` in `@supports (-moz-appearance: none)` also matched Ladybird (its `CSS.supports` answers true for `-moz-appearance`), so `.overlay-scroll` is unlayered and after it. | XTRM-1301 |
| 2026-11-27 | The sidebar marks the host: a `monitor` glyph on a window whose agents all run on this machine, a `server` glyph when they run on another host, in front of the name; a mixed window defers the glyph to its pane rows; an absent host reads as this machine | XTRM-1155, for XTRM-1139 |
| 2026-11-28 | The top bar names the scope as a trail (session, window, agent): the leaf is text with `aria-current="page"`, every step above it is a button that selects that scope's level, and the host glyph and the agent count leave the bar because the sidebar carries both | XTRM-1155 |
| 2026-11-28 | The bar takes the sidebar row's geometry — 44px, 13px text in a 20px line box, 14px glyphs, every mark on the row's centre line — so the bar and the tree read as rows of one table | XTRM-1155 |
| 2026-11-28 | Tone alignment: every sidebar name takes the reading role, so the tree follows Standard/Soft like the chat; a standalone chrome-mark role (`--x-icon-ink`, `#a0a0a8` standard / `#8e8e8e` soft, 3:1) carries the header icon buttons, the collapse control and the host glyph, because the muted text role cannot dim past Desktop's 4.5:1 floor; the row counters are text, so they leave the 3.31:1 faint step for `--x-ink-muted` (4.54:1 on Desktop's control) | XTRM-1155 |
| 2026-11-30 | The sidebar's `+` and graph affordances become two action rows (`+ New thread`, then `Agent graph`) ABOVE the Sessions header, in the console sidebar header's weight, 28px in the tree's geometry, both in the tab order; the header keeps only its label and count | operator ruling |
| 2026-11-30 | The agent count leaves the tree rows and the Sessions header, and the header becomes static: the console's `SectionHeader` type (11.52px medium) in `--x-ink-muted`, no count, no focus stop, no button; a right-click or long press still opens the session-scope menu, its only remaining entry point | operator ruling |
| 2026-11-30 | The viewer's chrome glyphs return to the console's 16px in its 28px box (the 14px step stays on the trail's chevrons and the tree's rows): parity with the console wins over the row-alignment attempt of 2026-11-28 | operator ruling |

## 11. Open questions

1. **Dead sidebar state code.** `stateOf` and `STATE_LABEL` in `src/lib/tree.ts` are unused by production
   code since the dot carries the state; `test/sidebar-tree.test.ts` still asserts the three-state
   mapping. Removal is a code change and belongs to a separate issue (follow-up from XTRM-1048).
2. **The README still describes older geometry.** `README.md` gives the sidebar indent step as `0.75rem`
   while `src/components/sidebar/geometry.ts:11` has `INDENT_REM = 0.5`, and its checks list predates
   `test:composer`, `test:scope` and `measure:load`. The README needs its revision; it is outside this
   issue's scope.
3. **The presence panel has no shortcut.** No global key opens it; the proposal is none in v1
   (`docs/design/working-presence.md`).
4. **Agents outside the scope.** The presence line counts only the scope; the proposal is to keep it that
   way and let the sidebar show the rest (`docs/design/working-presence.md`).
5. **Interrupt and approve.** Approval is designed but not built, because nothing may change agent
   state (XTRM-1024 seq3). The interrupt half was ruled on 2026-11-26: stopping by Escape is allowed,
   and the composer sends it while the target works (XTRM-1088).
6. **Inferred Desktop tokens.** Desktop inherits `border-muted`, `border-subtle`, `border-strong`,
   `ink-faint`, `hover`, `pressed` and `accent` from the dark base, and the operator supplied no light
   values at all, so Desktop in light is Threads light. Both are recorded as inferred in
   `docs/design/palette-console.md`; a supplied value would replace an inference.
7. **Discovery runs every 2 s, not 10 s.** The contract asked for at least 10 s; the snapshot is refreshed
   every 2 s because the thread poll reads agents' `modifiedAt` and `eventCount` from it, and a 10 s
   snapshot would delay new events by up to 10 s. The constant is `DISCOVERY_INTERVAL_MS` in
   `server/api.ts` (XTRM-1066 journal, deviation).
8. **The idle thread poll still repeats the agent list.** `ThreadPayload.agents` is sent on every poll
   (about 2.1 kB idle, more with 13 agents). A delta or a separate source would shrink it (XTRM-1066
   journal, follow-up).
9. **The composer's attach slot is empty.** `[data-composer-attach-slot]` reserves 32px for a control the
   viewer does not have; it is a placeholder for a future attachment affordance (XTRM-1056).
10. **A second resizable panel would need its own offsets.** The resize handle is positioned from the
    panel's width, which is correct for the shell's single split; a second split would need per-panel
    offsets (XTRM-1067).

## 12. Glossary

| term | meaning |
|---|---|
| agent | one `pi` or Claude Code process in a tmux pane, identified by pane id |
| channel | the thread view of one scope: operator messages, intercom cards and agent turns in order |
| chunk | one JavaScript file the build emits; a route or view can be a lazy chunk |
| delivery | what the operator can know about a sent prompt: queued, typed, seen, answered, failed |
| density | one of the console's three row spacings; the viewer's sidebar uses `sidebar` |
| effect | the server's classification of one transcript record: open, step, reply, abort, fail, compact, none |
| fold | the collapsed form of a long message, a card or a turn's activity, with a toggle inside the box |
| frame | an encoded thread response, cached server-side per query, scope, cursor and revision |
| lane | the aligned reading column that the thread, composer and presence line share |
| monogram | the two-letter agent badge in the presence line and on an intercom card |
| palette | a set of region assignments and plane values: Threads, Console, Desktop, each with a soft-text variant |
| presence | the live list of agent turns and their states, shown above the composer |
| region | a part of the page that wears a plane: canvas, sidebar, surface, raised, control, inset, code |
| revision | a server tag for the current shape of a scope's event space; a change means reload the window |
| scope | what the reader is looking at: a session, a window, or one pane, from the URL |
| settle | the moment a turn's final reply arrives; the timeline places the turn there |
| soft text | a text-only palette layer (Desktop's text colours) applied over a base palette |
| status dot | the one mark that carries an agent's state, with a label but no visible word in the sidebar |
| strip | the persistent control strip at the foot of the console sidebar |
| turn | one agent response cycle: opened by a record, moved by steps, settled, aborted or failed |
| 2026-11-30 | Narration renders inline between runs, not folded: an agent's own words are not tool noise, and a turn that narrates now shows what it said. |
| 2026-11-30 | A peer message caps at 80% like the operator bubble: full width read as a panel, not a message. |
| 2026-12-18 | The operator's own message bubble is one blue (`--x-operator-bubble` `#009fe5`) with white ink in every theme and palette; its text no longer follows `--x-read`. |
| 2026-12-12 | Experiment (operator): the agent's prose and reply sit in a grey bubble capped at 75% of the column, with every ink checked against that grey in `scripts/contrast-check.mjs`. |
| 2026-12-15 | The bubble now holds the whole response, sender line (name, role chip, dot) first, then narration, activity runs and the reply in one column at one left edge; tool lines drop a step to `text-xs` (11.52 px). The turn's `AgentMark` tile takes its role's own token — `--x-role-manager` blue, `--x-role-lead` green, `--x-role-worker` grey, white monogram — and its monogram is Figtree normal weight (not the mono face), centred on the sender line inside the bubble (`mt-2`, measured centre delta 0); any other role keeps the specialist chip's `bg-control` pair (operator). | XTRM-1301 |
| 2026-12-15 | The sidebar gains the agent's issue when Substrate knows it: the **id as a grayscale pill on line 1** after the name, the **title alone on line 2** at `text-sm text-read` truncated at the dot column (live claim, else last journaled, sticky until replaced; `server/issue-presence.ts`); 48 → 68 px only on rows that carry it. | XTRM-1301 |
| 2026-12-15 | The sidebar issue ref reads as a grayscale `bg-control` pill, and a pane name loses the launcher's `<repo>-xt-<provider>-` prefix already implied by the session and row metadata (`displayAgentName`). | XTRM-1301 |
| 2026-12-15 | Sidebar primary labels (session, window, pane, specialist names and the issue title) move to `text-row` = the chat body's 0.875rem / 1.4, so a name and a message read at one scale; secondary lines stay `text-xs`. t3code's sidebar row uses its chat markdown's `text-sm` for the title and `text-xs` for the secondary labels. | XTRM-1301 |
| 2026-12-15 | Advisor pass (XTRM-1307, t3code): inline-code chips lose vertical padding (crowding at 1.4 leading); the working dot pulses opacity-only stepped 2s and bare `Working…` becomes `Working for <elapsed>` under the shimmer; a linked PR shows as a state-inked pill on the sidebar metadata line from Substrate `primaryPr` at zero extra cost. Skipped on evidence: t3code colour ladder, provider brand icons (5–7 px illegible at the operator root), hover-revealed meta, 16 px bubbles. | XTRM-1307 |
| 2026-12-15 | PR state comes from GitHub's actual state (`gh pr view` for Substrate's assumed links, observed as read) as t3code's coloured glyph + number badge (`--x-pr-open/draft/closed/merged` tokens, 3:1 mark gate); a collapsed group counts what it hides, matching t3code's project-folder header. | XTRM-1307 |
| 2026-12-15 | Sidebar optical refinement: 10px icon-ink provider marks before a medium-weight role, middle-dot separated repository without folder glyph, text-xs ink-muted single-line issue title omitted when unavailable, plain mono issue reference, right-aligned PR last at 220/264/360px, marks-only status without `Failed`/`Waiting` words, real elapsed only (specialist `dispatchedAt`), 44/60px rows; specialist rows follow the same grammar. | XTRM-1307 |
| 2026-11-30 | Permission prompts are answered in the viewer through a re-captured pane and a per-provider key map; no key is ever sent to a dialog that already closed. |
| 2026-12-01 | The appearance settings move out of the top bar into the sidebar's bottom popover, in the console's SourceFooter shape: one row in, one shell out, a gear, the word Settings and the current value. |
| 2026-11-30 | The permission card speaks danger, not accent: red mark and border, a 13px header line, the command on one line, 24px text answers, and the raw dialog behind a disclosure. |
| 2026-12-01 | `needs you` leads with the permission card's shield in `danger`, not an accent dot: a worker waiting for approval must be unmistakable, and accent is also `working`'s hue. |
| 2026-12-01 | The permission card shows its own progress: the answer route reads the cached discovery (a forced sweep only when the cache cannot answer) and reports `cleared`, the card spins on the pressed answer and says it is waiting until it goes, and a session poll no longer decides when an answer looks finished. |

### 2026-12-15 — collapsed group roll-up

A collapsed session or window header rolls its hidden rows' native state up beside the name, in the
sidebar's dot language: shield for `attention`, danger dot for `error`, pulsing accent dot for
`working` (priority attention > error > working; t3code's project-folder dot). Nested activations
count alongside pane agents. The expanded row draws no roll-up, since each agent carries its own slot.

### 2026-12-15 — sidebar row composition refinement

Operator refinement (2026-12-15, XTRM-1307): the row reads agent name and status, then the Substrate
title, then provider, role · repository, issue, PR. The agent name keeps primary reading ink at medium
weight; the title is text-xs ink-muted on one truncated line and is omitted when unavailable (never
`Issue title unavailable`). The original T3 Code Pi and Claude marks shrink to 10px in icon-ink
immediately before the role; the role drops from semibold to medium while keeping its semantic color;
the folder glyph is removed and a muted middle dot separates role and repository; the issue reference
is plain compact mono in muted ink with no pill or background; the PR is always the last metadata
element, right-aligned with its state glyph and readable number. Status is compact marks only — the
`Failed` and `Waiting` words are gone, with the state in tooltips and accessible labels — and elapsed
duration appears only when a real start exists (specialist `dispatchedAt`), never derived from a
last-write timestamp. Density tightens to py-1 (44/60px). Specialist rows follow the same grammar.
The earlier 12px provider, issue-pill-on-line-1, unavailable-title fallback, trailing age and
bold-role rulings are superseded. PR verification provenance, native status semantics, tree
hierarchy (tmux session → window → pane → activation, never repository) and existing specialist
disclosure, keyboard, menu, host and launcher behavior remain. Later transcript and inspector
convergence is not in this implementation. No lifecycle/attestation state or turn start is invented
from the current sidebar payload.

### 2026-12-15 — Chat optical refinement (phase 01)

Operator decision: keep saturated role monograms and role chips, including their existing
colors, role semantics and geometry. Do not flatten or desaturate them. Figtree and Geist
Mono remain the canonical fonts. The multi-agent bubble remains, with one column for its
identity, work log, content and footer. The footer shares the 0.75rem text inset and cannot
widen the surface; short messages reserve a small minimum width for the visible actions and time.
Use the existing agent display-name rule for visible identities (full name on hover, full
routing and accessibility identity preserved); retain full names where short labels collide
in the channel. The timestamp, reply/copy and delivery actions remain visible and one line.
Prose uses 0.875rem / 1.55, paragraph gap 0.625rem, adjacent list item gap 0.25rem. The
sidebar row scale is unchanged. Normal channel group gap is 1.25rem; specialist consecutive
row separation remains 0.5rem. Operator bubble is #009fe5 blue with white ink.
Composer model/context/effort, `@ to mention`, and target use the chat text scale (`text-base`, 14px),
with model and context/effort before the target selector so the target chevron ends at the send
glyph's right edge (20px inset) and long model names are not capped. Input and send geometry are unchanged. Shared segmented track and thumb corners are refined without
changing the 28/24px dimensions, focus behavior or palette contrast roles.

Scope boundary: no composer overlay/scroll changes, no activation transcript migration,
no rich reference parsing, no inspector or backend changes. The rows browser gate now checks
both footer content edges in light/dark at 390/1440. Phase 02 must reconcile the concurrent
presence drop-up branch before modifying the composer layout.

### 2026-12-17 — Lateral transcript actions

This decision supersedes the phase 01 permanent action footer, not delivery semantics or
the reading scale. Agent turns (including activation transcripts), Intercom and specialist
prose share the centered lateral rail. Incoming timestamps are retained in the sender
header. Operator recipients stay inside the bubble, with fixed delivery marks and
the hover-only time below, aligned with the message text inset. A failed send keeps the entire reason beside the X, never
behind hover. Specialist lifecycle verb/work and activation navigation remain operational
metadata; compact lifecycle groups retain their event timestamps. Reply never borrows
the recipient's identity for an Intercom sender; specialist activation transcripts do not
acquire an unrelated pane-target control. The rail is in flow so revealing actions changes
opacity, not the bubble rectangle. Both themes and narrow/wide lanes are covered by
`scripts/rows-check.mjs`, `scripts/reply-check.mjs`, and `scripts/specialists-events-check.mjs`.

### 2026-12-16 — Composer overlay and scroll (phase 02)

The normal writable Channel view uses a local composer overlay on desktop (minimum viewport
768 × 540 CSS px), only while the whole footer fits within 55% of the chat canvas. The same
DOM falls back to in-flow placement on narrow/short screens, read-only views, All events, and
engines without ResizeObserver. The measured footer includes PresenceLine, PermissionCard,
composer input and context strip. One ResizeObserver updates a CSS inset; the existing
MessageScroller content observer continues to own end-follow, send intent and reader anchors.
No scrollTop writer is added. Reserve the complete inset plus the existing 2rem end padding;
position Scroll to end above the overlay. Disable the old bottom mask only in overlay mode.

The composer surface retains its existing tokens, shape, input/send geometry and focus shadow.
On supporting engines use a midpoint of the raised and composer planes (85% rest, 92% focused),
the inspector's 20px local backdrop blur at 115% saturation, and a canvas gradient only below the dock for the under-row. Opaque fallback for unsupported blur and reduced
transparency; permission prompts retain an opaque plane. No global backdrop filter, new theme
or settings key. Presence drop-up retains its existing portalled interaction and glass styling.
Background jobs, specialist parity and rich references are outside this phase. The browser
anchor gate measures actual overlay overlap/inset, end-follow with growing input, mid-thread
anchor after shrink, scroll-to-end clearance and short-viewport fallback.


### 2026-12-16 — Specialist transcript parity and presence (phase 03)

The dispatcher owns its activations through the same `ViewerAgent.specialists` relation
used by SessionTree. A live activation participates in the existing presence drop-up and
mobile sheet even if the dispatcher is waiting. The compact identity reads
`dispatcher › specialist act:short-id`, with the full dispatcher/activation identity in the
tooltip and instance-scoped key. Counts distinguish agents and specialists. Elapsed time
for a specialist is since dispatch, not a fabricated turn-start. Blocked activations
(needs_reply or escalated — escalation or question asks) stay with their dispatcher and do
not surface above the composer as attention notifications or operator requests (operator,
2026-12-16). Settled, stopped, failed, uncertain and waiting activations are not counted as
actively working. Clicking a specialist row previews its current tools/activity inside the
presence popup instead of jumping straight into its chat; opening the activation view is an
explicit header action (`onOpenActivation`). No additional poll per presence entry and no
pane commands on a specialist.

Activation Channel uses the normal UserMessage, TurnView, IntercomCard, Markdown, activity
disclosure and MessageScroller. Recorded activation input is explicitly labeled, not
asserted to be an operator message. All events retains the original event renderer for
full-fidelity records. Activation detail expansion uses events in the activation payload,
never the dispatcher's pane detail endpoint. Existing stop/retry/resume/reply authorization
and transport remain unchanged; controls sit below the transcript. No general pane Composer,
no inspector, no background task projection. Preserve saturated role badges and monograms.
Lifecycle rows keep compact grouping and align prose/meta with the shared transcript inset.

### 2026-12-16 — Operator requests (phase 03.1)

Use the composer lane for one pending request at a time, with previous/next navigation when
several agents or specialist activations need attention. The current agent is preferred; queue
identity is the pane instance plus observed request fingerprint or tool call id. Native requests
do not change the composer target. Keep the existing saturated agent role monograms and chips.

Permission cards use a quiet raised plane, a semantic glyph, short agent identity and the native
provider mark. The body presents captured terminal lines with wrapping and bounded scrolling,
not a reconstructed executable command. Expose the actual provider options only; allow once and
deny are primary, broader scope and deny-and-stop are secondary. Missing/unknown choices never
become clickable guesses. A known incomplete capture cannot be approved from the viewer.
Use 94% glass on the desktop overlay, 12px light / 16px dark local blur, opaque fallback;
the body remains opaque and the existing measured inset includes the entire request region.

Operator requests above the composer come from pane agents only: permissions, questions and
plans. Specialist activations — including escalations and questions — are owned by their
dispatcher, never become request cards, and have no above-composer notification (operator,
2026-12-16).
The write route requires current pane generation, pane pid and the fingerprint of the observed
dialog and native options. A fresh discovery and capture must match before sending the existing
provider key. Reject stale, changed, unsupported or incomplete approvals. No prompt text is
written to the audit log. A fingerprint is not a provider-issued request id and cannot prove an
identical repeated prompt is the same instance; live terminal validation remains required.
The route serializes simultaneous responses to one pane and does not report capture failure as
confirmation. Existing same-machine authorization remains mandatory.

AskUserQuestion is projected from the native tool call with its id, questions, headers, choice
labels/descriptions and multiSelect flags. It uses the request card and presence details as a
read-only form; malformed or oversized forms fall back to the existing text. ExitPlanMode is
separate and also read-only. Do not send ordinary pane prompts as answers to those tools.
Specialist activations stay out of the operator request queue entirely: the dispatcher answers
their escalations and questions, and the operator sees them only when opening the activation.

Follow-up: verify an XT Claude PreToolUse bridge using the documented updatedInput answers
contract (https://code.claude.com/docs/en/hooks#tools-that-require-user-interaction).
It must bind the native tool call to the live session, collect an explicit operator reply,
fall back to the native terminal when unavailable, and confirm the resulting tool result.
No hook installation, automatic approval or answer transport is included in this PR.

This ruling supersedes the earlier cached-discovery/one-line permission card geometry and
hardcoded four-action set. Fresh discovery is intentional; measure approval latency in the
live fixture before merge. The old prose-only question projection remains a fallback, not an
authoritative response payload.


### 2026-12-16 — Rich references (phase 04)

Console and Threads share the pure reference syntax in xtrm-app/src/refs/reference-syntax.ts.
Only Markdown prose is enriched; code, explicit Markdown link labels and the stored transcript
remain unchanged. A bare PR number resolves in the verified origin repository of the message's
agent, never the tmux session or composer target. Activation transcripts use their own worktree
origin; missing/remote legacy origins leave bare PRs as prose. Canonical PRs and pasted GitHub
pull URLs carry their own repository. Bare issue keys resolve Substrate first, then the
repository-bound Jira bridge only after a successful absence read. Explicit provider namespaces
never fall back. All unresolved or unavailable references preserve the original text.

The read-only bridge uses existing host guards, sb board reads, gh PR state and the Console Jira
middleware (same operator config and credentials). Client resolutions are deduplicated and bounded,
with four concurrent reads and short cache lifetimes; server reads use existing picker caches.
PRs and Jira open external browser links. Substrate opens a compact read-only detail popover until
the canonical inspector lands in phase 05. No new inspector, composer mentions, writes or hook.


### 2026-12-16 — Composer dock integration (phase 05)

`src/components/ComposerDock.tsx` introduces one shared dock boundary around presence,
operator requests, and the composer input inside `ChatComposerLayout`. The decorative
`[data-composer-dock-surface]` owns the outer 20px composer radius, a midpoint raised/composer fill (85% rest,
92% focused), backdrop blur (20px, 115% saturation, matching the floating inspector), elevation, and focus lift. Collapsed
presence remains transparent and is excluded from the filled surface; an expanded attached
panel or visible request extends the same surface upward with square, gapless internal joins.
The panel is the opt-in attached `ExpandPopover` variant and remains portalled, inert in its
duplicated header, and pointer-owned by its trigger and interactive content. The context strip
stays outside the dock. Requests keep their opaque content well and tonal overlay readability
without outer card radius, border, shadow, or bottom margin. Operator-request behavior,
specialist ownership, and composer target selection are unchanged.

Empty presence is hidden at zero height instead of reserving the trigger height; the measured
footer therefore includes only visible presence, visible requests, composer input, context strip,
and external bottom spacing. The portalled panel and decorative surface extension are excluded,
so opening or closing the panel leaves the measured footer inset, end-follow behavior, and reader
anchors unchanged. The mobile attached panel is preferred at 390px when vertical room permits;
insufficient actual available space or visual-viewport geometry falls back to the existing bottom
sheet, and the two never render simultaneously. Focus restoration moves to the composer input
when the last presence entry disappears with a focused trigger or settled detail. Browser gates
`composer-check.mjs`, `presence-check.mjs`, and `anchor-check.mjs` cover the new surface, geometry,
empty collapse, transitions, reader anchors, end-follow, and scroll-to-end clearance; the unchanged
`sidebar-gate.mjs` confirms the Settings popover keeps its independent positioning and styling.

### 2026-12-16 — Specialist count spacing (operator ruling)

The dispatcher row's specialist count no longer reserves its 3.5ch slot at rest. It collapses to
zero width (and the wrapper gap collapses with it) so the disclosure chevron sits beside the agent
name when the row is unfocused; row hover or `focus-within` reveals the count between the name and
the chevron. `specialists-check.mjs` asserts no rest gap and a visible count on hover/focus.

### 2026-12-17 — System events and peer message parity

Supersedes the lifecycle-as-agent-message rendering in `specialist-events.md` and the
specialist footer exception in the lateral transcript actions decision. Actual prose
(Intercom in either direction, a specialist ask/escalation, and a dispatcher reply/steer
confirmed by its native result) uses `PeerMessageBubble`:
verified sender/recipient, inset header and timestamp, Markdown, same width/surface/mark,
three-line fold, and centered hover actions. An activation is opened with its own control,
not a Reply action addressed to its dispatcher. The activation worktree's verified origin
provides the reference scope; an unknown origin never inherits the dispatcher's repo.

Lifecycle facts use `SystemEventRow`: centered label and state glyph, no avatar or message
bubble, hover/focus timestamp without reflow, expandable source details. A failure's reason
remains visible in summary and complete in details. Consecutive lifecycle-only rows can
fold; actual prose never folds into a group. Wake placement and source timestamps remain
unchanged. Standalone local context compactions and routine Substrate entries are hidden
until More activity; in-turn compactions stay in their work run.

The discovery cache attaches verified activity to each agent via linked Substrate PRs,
its activations' linked PRs, and an exact head branch in the verified GitHub origin.
GitHub REST supplies original creation/merge/close/review/transition clocks and actual
actors. Approval and changes requested are not verdicts: PASS/FAIL requires the published
PR Review Verdict block to identify the PR and the review's exact commit. An older reviewed
head is labeled as such. Substrate events use the journal entry ID, participant/activation
and timestamp (not the issue's updated time). The focused scope deduplicates source IDs
and excludes facts before each pane's loaded history. Reads are background-only, cached for
60 seconds, limited to four concurrent jobs, bounded to eight linked PRs and 64 events per
agent; source failures retain the last successful PR facts. In-memory association history
is bounded and does not survive a server restart. GitHub reviews/timeline use bounded
first and last pages; no invented events for unavailable records. Repository-wide pushes and CI
checks are intentionally not projected in this first cut.

### 2026-12-17 — Contextual inspector: Console bodies and expanded floating detail

The contextual inspector reuses the Console entity bodies rather than restating their data:
`PullPanelBody` and `IssueViewBody` are presentational components extracted from the Console
`PullPanel` and `IssueView`; Console keeps ownership of queries, mutations, journal paging and
Jira, while Threads lazy-loads the same bodies from the inspector detail endpoints with
`canWrite=false`. Threads supplies the host reference boundary (`ReferenceHostProvider`) using
the existing transcript reference chips, and the bodies keep Threads' dock chrome, focus lock,
Escape handling and read-only scope. A clicked reference inside a body inspects that entity in
the same panel; writing controls remain disabled.

A floating inspector with no selected entity keeps the compact overview, capped by the same
measured footer height so a long overview scrolls inside the panel and never covers the composer.
When an entity is selected in floating mode, the panel grows to `min(50%, 44rem)`, stays
right-anchored under the top bar's inset, and ends above the composer region using the measured
footer height (`--thread-composer-height`, published by `ChatComposerLayout`). It remains overlaid with the
localized raised glass fill (92%) and blur; the chat lane never resizes for floating mode.
Mobile uses a full-width inset panel anchored above the composer. PR lists in the overview are summarized: the newest open/draft PR and the newest merged PR stay inline, and every earlier PR sits under a collapsed-by-default chevron (XTRM-1362). `scripts/specialists-events-check.mjs` verifies the expanded
floating width, composer clearance, rich PR and issue bodies before the existing pin/collapse
checks.

### 2026-12-19 — Pinned inspector: reserved-space floating card, drag resize, expanding detail

Pinned mode no longer is a separate canvas column. A static wrapper reserves the column
width in flow (card width plus the right inset) so the chat lane shrinks by exactly that
space, while the card itself is absolutely positioned against the frame with the floating
glass treatment (raised fill, 1rem radius, border, shadow, top/right/bottom insets) beside
the user-message right edge. Its elevation is the composer's (`--x-composer-shadow`,
focus token on the collapsed summary's hover), so inspector and composer share one
shadow language in every palette. The reserved lane width changes only when the column
width changes. A handle on the card's left edge drags horizontally (drag left widens, pointer
capture, no easing), is keyboard-operable as a separator (arrows step 16px, Home/End jump to
the clamps), and is clamped to 272px..min(44rem, 60% of the frame); the column width persists
in the shared layout storage object next to the sidebar fields (validated, clamped restore).
Opening a PR or issue detail in pinned mode expands the card leftwards over the chat to the
floating-detail geometry (`min(50%, 44rem)`, bottom clear of the composer) without reflowing
the lane; a header toggle (`aria-pressed`) returns the detail to column width. The handle
follows the card's current left edge and resizes the column in overview/narrow detail and
only the card in wide detail. Narrow viewports keep the absolute pinned overlay with no
handle. `scripts/specialists-events-check.mjs` verifies the reservation geometry, drag and
keyboard resizing, clamps, persistence, detail expansion with an unchanged lane, and the
toggle.

### 2026-12-18 — Collapsed inspector summary trigger

When the inspector is collapsed, Threads shows a narrow one-row rounded summary trigger at the
floating panel's top-right anchor instead of leaving the top-bar panel icon as the only entry
point. The top-bar icon remains as a duplicate. The trigger summarizes the same scope data as
the open overview: agent count, current-work issues, open and merged PRs (plus draft/closed or
unknown PR states when present), specialist count and recent-event count, using the inspector's
icon vocabulary with full counts in `aria-label` and `title`. It shares the localized raised
glass, radius and shadow; hover/focus deepens the glass and border without a scrim. Clicking it
restores the inspector's last open mode (floating or pinned). `Ctrl/Cmd+I` toggles the inspector
from anywhere outside editable fields, dialogs, menus and listboxes; the top-bar icon tooltip
shows the shortcut. `scripts/specialists-events-check.mjs` covers the collapsed geometry,
summary counts, hover affordance, click-to-open and Ctrl+I behavior across desktop/mobile and
light/dark.
