# Agent graph: who dispatched whom, behind a sidebar button (XTRM-1181)

Status: phase-1 draft 1, for the thread lead. No application code changes in this phase.
Contract: Substrate `XTRM-1181` rev 1 (parent epic `XTRM-1078`).
Mockups: [`mockups/agent-graph.html`](mockups/agent-graph.html) (desktop 1440, `?w=390` for phone, `?theme=light|dark`, `?f=G1` for one frame). Screenshots: [`shots/XTRM-1181/`](shots/XTRM-1181/) (`xtrm-1181-<frame>-<theme>.png`, frames G1-G4 at 1440 and M1-M2 at 390).

Every statement is marked when it matters: **verified** (read in source or observed in a command this session, 2026-11-29 12:07-12:16, on the default tmux server `/tmp/tmux-1000/default`, read-only), **inferred** (derived, not observed), **proposal** (my design choice, open to the lead).

## 1. Summary

1. **Recommendation: one view, the dispatched-by forest.** The tmux topology is not a second layout. The sidebar already draws sessions › windows › panes as a tree (`packages/pi-viewer/src/lib/tree.ts`), and a node-link drawing of a strict tree adds no information to it. The graph draws the one relation the sidebar cannot show: which agent started which. Each node still names its tmux place (`session › window`) on line 3, so the topology is present as an attribute, not as a layout.
2. **Edge source: two pane options that check each other.** A child's `@agent_parent_pane` names the parent pane; its `@agent_dispatcher` must equal that pane's `@agent_holder`. On the live server both agree on all 3 dispatch edges (verified, §2). When they disagree, or only one is present, the edge is still drawn but in a weaker style with the reason on hover. Substrate provenance is **not** a live edge source in phase 2 (§2.3): it is remote (1 s per call over ssh), historical, and it collapses pane children into one node.
3. **No new dependency, no new subprocess.** The view reads 4 more fields from the `tmux list-panes` call discovery already makes (`packages/pi-viewer/server/discover.ts` `TMUX_FORMAT`). The layout is a layered tidy tree in about 80 lines of TypeScript (prototype in `mockups/agent-graph.js` `layout`). `xt topology --json` was measured and rejected as a source (§2.4).
4. **Entry: a graph button in the Sessions header, left of the "+"**, with `Ctrl+Alt+G` / `⌃⌥G`. The view takes the main pane, as the draft does; Esc or the close button returns to the thread that was open. Phone: the same button in the sidebar overlay; the graph renders as an indented outline, not a canvas.

## 2. What the live data holds (verified)

Command (read-only, default server):
`tmux list-panes -a -F '#{pane_id} … #{@agent_role} #{@agent_issue} #{@agent_bead} #{@agent_dispatcher} #{@agent_parent_pane} #{@agent_parent_session} #{@agent_holder} #{@agent_instance_id} #{@agent_state}'`, plus `tmux show-options -p -t %0` and `-t %32`.

| Pane | Title (sidebar name) | role | issue | holder | dispatcher | parent_pane | parent_session |
|---|---|---|---|---|---|---|---|
| %0 | xtrm-xt-claude-thread-lead | lead | XTRM-1098 | thread-lead | — | — | $0 |
| %30 | xtrm-xt-pi-retryui | — | XTRM-1179 | retryui | thread-lead | %0 | $0 |
| %32 | xtrm-xt-claude-graphview | — | XTRM-1181 | graphview | thread-lead | %0 | $0 |
| %31 | core-xt-pi-corefix | — | CORE-2812 | corefix | thread-lead | %0 | $0 |
| %7 | xtrm-xt-pi-dulu | — | — | dulu | — | — | $0 |
| %5 | xtrm-xt-claude-25nn | advisor | — | 25nn | — | — | $0 |
| %11 | core-xt-claude-k9lz | advisor | — | — | — | — | $0 |
| %9 | core-xt-pi-9hym | — | — | **k9lz** | — | — | $0 |
| %3 %15 %19 %28 | shells, micro | — | — | — | — | — | — |

`@agent_bead` is empty on every pane; `@agent_issue` carries the issue. The session `xx` is `$0` (`tmux list-sessions`).

### 2.1 Trust per field

| Field | Populated today | Reliability | Use in the graph |
|---|---|---|---|
| `@agent_parent_pane` | 3 of 8 agent panes: exactly the 3 the lead started with `xt` (verified) | Pane ids are unique for one server's lifetime (**inferred** from tmux, not tested). After a server restart the id can name a different pane, and `xt attach` does not restore runtime-set options (CORE-2812, open, which is the issue on %31). | Primary edge. Checked against the dispatcher (below). |
| `@agent_dispatcher` (child) vs `@agent_holder` (parent) | 3 of 3 children; they equal %0's holder (verified) | `@agent_holder` is wrong on one pane today: %9 is titled `core-xt-pi-9hym` and runs pi, yet holds `k9lz`, the name of %11's claude (verified). XTRM-1078 §3.4 found the dispatcher can leak from an ancestor process (verified then, by that note). A name alone is weak evidence. | Confirms a parent-pane edge. Alone, it draws a dotted "name only" edge, and only when exactly one live pane holds that name. |
| `@agent_parent_session` | 7 panes, all `$0`, roots included (verified) | It is the session the pane was **launched in** (XTRM-1078 §3.7), not the dispatcher's. It says nothing about who dispatched. | Not used. |
| `@agent_role` | 3 panes (lead, 2 advisors); empty on all 3 dispatched workers (verified) | Set only when the launch passes `--role` (**inferred**). | Shown on line 2 when set; never invented. |
| `@agent_issue` | 4 panes (verified) | The launch issue. The lead's `XTRM-1098` is not the issue it works on now (**inferred**: it dispatched XTRM-1179/1181 and CORE-2812). | Shown on line 2. |
| `@agent_state` | running / done / off (verified) | Duplicates the transcript status the viewer already computes. | Not used; the node uses the sidebar's status dot. |

### 2.2 Edge states the builder draws (proposal)

| State | Condition | Drawing |
|---|---|---|
| agree | `parent_pane` is a live agent pane **and** `dispatcher` = its `holder` | solid line |
| pane only | `parent_pane` is live; `dispatcher` empty or differs | dashed line; "dispatcher differs" badge when it names someone else |
| name only | no live `parent_pane`; `dispatcher` equals the `holder` of exactly one live pane | dotted line |
| parent gone | `parent_pane` set but not live, and not exactly one name match (none, or several live panes hold the name) | dashed line to a dashed ghost card "`%12` · parent gone". As shipped (PR #538): the builder records every distinct dispatcher the ghost's children carry and how many live panes hold each (e.g. "`old-lead` held by no live pane", "`k9lz` held by 2 panes"); no name edge is drawn (ruling 3). The 232 px card shows one line, the clauses joined with "; " and cut with an ellipsis when they do not fit. The full list is in that line's `title` attribute and in the desktop hover evidence. The phone has no hover: it shows only the cut line, so a list longer than the card is not readable there (accepted residual) |
| parent not an agent | `parent_pane` is a live pane without an agent (a shell) | dashed line to a ghost card "`%3` · zsh" (the operator's shell). Needs the server to name that pane (§5.1) |
| cycle | following parents returns to the start (possible after pane-id reuse) | the edge that closes the loop is dropped; the node where it was dropped is a root with a "cycle · parent `loop-e`" badge |
| none | no `parent_pane`, and no dispatcher or not exactly one name match | the node is listed under **Not dispatched by an agent** |

### 2.3 Substrate provenance (verified, not used in phase 2)

- `sb provenance trace XTRM-1181 --json` returns one binding: `dispatcherParticipantId: "thread-lead"`, `dispatcherSessionId: "8a1d4345-…"`, `participantId: null`, `sessionId: "$0"`, `workspace: <this worktree>`. The dispatcher session id is the lead's Claude transcript (`~/.claude/projects/…-thread-lead/8a1d4345-….jsonl`, process 483578, a child of pane %0's shell 480669), so it can be joined to the viewer's `ViewerAgent.sessionId` (verified).
- The **child** has no participant and no pane in the binding. Its `sessionId` is the tmux session `$0`, so `sb provenance graph --project prj_xtrm` draws every pane worker the lead started as the one node `session:$0` (the three newest `dispatched_by` edges all end there, verified). Only `workspace` tells the children apart.
- Coverage is incomplete: CORE-2812 (pane %31, dispatched by the lead per its options) has no binding (verified).
- Cost and reach: the store is remote (`substrate.remote=ssh:…`); one trace takes 1.0 s (verified, `time`). The project graph is historical (437 bindings, truncated at 200, verified), not a list of live agents.
- What it does carry that tmux does not: specialist activations. `participant:thread-lead -> activation:act:…` edges exist (verified), and `sp ps --json` has no dispatcher field (verified). **Proposal:** specialists in the graph are a follow-up (§7), not phase 2.

### 2.4 `xt topology --json` (verified, rejected as a source)

It joins the same options and adds jobs, issues and PRs, but it took 6.8 s with `--no-github`, its `specialists` source failed on a JSON parse error, and its `agent` object has `parent_pane_id` but no dispatcher or holder. The viewer polls sessions every 10 s (`packages/pi-viewer/src/App.tsx:229`); four more format fields in its existing `list-panes` call cost nothing measurable (that call took 10 ms, verified).

## 3. Challenge to the contract's framing

1. **"Tmux topology or dispatched-by; or both as two layouts."** Both layouts would mean drawing the sidebar again. The tmux tree is strict and shallow (session › window › pane), and the sidebar already folds, scopes and menus it. **Proposal:** one layout; tmux location is node line 3; a session filter chip row limits the forest to one or more sessions.
2. **"Who dispatched whom (lead → worker → specialist)."** Today the forest is one level deep: 1 parent, 3 children, 4 agents with no parent (G1). Specialists are not panes and the tmux options do not reach them (§2.3). The view must be honest about that: a large "Not dispatched by an agent" group is the normal case, not an error, and the graph must not look broken when it holds no edge (G4).
3. **"A graph view" implies a canvas with pan and zoom.** With 8-40 agents and depth ≤ 3, a layered tree with a scroll container is enough, and it keeps keyboard navigation (an ARIA tree, like the sidebar). **Proposal:** no graph-layout library (dagre, elk, react-flow). If the forest later passes about 100 nodes or gains cross-links (one child, two parents), revisit with `elkjs` behind the lazy chunk.
4. **"Updates live as the sidebar does."** Agreed, and it costs nothing: the view derives from the `sessions` state App already polls. It adds no poll.

## 4. The view (proposal)

### 4.1 Entry

- **Button:** a 28px icon button (lucide `network`) in the Sessions header, immediately left of the "+" (G1, G4). Label and tooltip "Agent graph", shortcut `Ctrl+Alt+G` / `⌃⌥G` (`Ctrl+Alt+N` set the precedent, XTRM-1078 §5.1; that neither Chrome nor Firefox binds `Ctrl+Alt+G` is **inferred**, and phase 2 checks it as §5.1 of that note checked `Ctrl+Alt+N`). Pressed state while the graph is open. Why there: the graph is another reading of the list under that header, the header has room, and it is reachable on the phone through the same overlay. The top bar is per-thread (Channel / All events, chat width) and is the wrong scope.
- **Where it opens:** the main pane, with the title "Agent graph", a close button and Esc. The URL gains `?view=graph` so reload and Back keep it. Closing returns to the scope that was open.

### 4.2 Node anatomy (232 × 64 px)

| Line | Content | Rule |
|---|---|---|
| 1 | status dot · name · host glyph | the sidebar's dot and name (`src/lib/status-dot.ts`, `SessionTree.tsx`); host glyph as XTRM-1155 (`src/lib/host-glyph.ts`) |
| 2 | Role · runtime · issue · repo | the sidebar pane row's line 2 plus the issue ref in mono; role only when `@agent_role` is set (Lead and Manager keep their colours) |
| 3 | `session › window` · branch | faint; the tmux place, so topology stays visible |

The current thread has a 1.5px accent ring. Badges (note colour) for "dispatcher differs" and "cycle". A ghost card is dashed, 44 px, no dot.

### 4.3 Layout

Desktop: columns by depth, left to right, 300 px apart; each leaf takes the next row (64 px + 12 px gap); a parent is centred on its first and last child; roots stack with 16 px between trees. Edges are SVG cubic curves from the parent's right edge to the child's left edge, `--x-ink-faint` at 1.5 px, dashed or dotted per §2.2. Below the forest, a rule and "Not dispatched by an agent · N" with the root-only agents as a wrapping grid of the same cards. The canvas scrolls in both directions; no zoom in phase 2.

Phone (390, M1): the same forest as an outline. Each level indents 16 px, an elbow connector joins the child to its parent, cards take the full width. The unlinked group follows. No canvas, no horizontal scroll.

### 4.4 Interactions

- **Click / Enter / tap** on a node opens that thread (the pane scope) and closes the graph.
- **Hover / focus** (G2): the node's edge to its parent and the parent light in the accent, the rest dims to 35 %. A tooltip on the edge (and on the focused node) lists the evidence: `@agent_parent_pane` and whether it is live, `@agent_dispatcher` and whether it equals the parent's holder, the issue. No tooltip on the phone; the edge style and the badge carry the state.
- **Keyboard:** the forest is an ARIA `tree` with `aria-level` = depth, roving focus, arrows as in the sidebar tree.
- **Filters:** session chips ("All sessions" plus one per session, shown only when agents span more than one session) and a "Show unlinked" toggle (default on, stored in `localStorage` as the sidebar's fold state is).
- **Read-only:** no menus, no drag, no edits (contract non-goal).

### 4.5 Themes

Only existing tokens: `--x-surface` cards with a `--x-border-muted` ring on `--x-deep`, `--x-ink-faint` edges, `--x-accent` for the current node and the hovered lineage, `--x-note` badges. Both themes are in every frame's screenshot. The phase-2 contrast check covers edge strokes (non-text, 3:1 against `--x-deep`).

## 5. Phase-2 changes

### 5.1 Server (read-only, one justified field set)

- `server/discover.ts`: add `#{@agent_parent_pane}`, `#{@agent_dispatcher}`, `#{@agent_holder}`, `#{@agent_issue}` to `TMUX_FORMAT` and to `TmuxPane`.
- `src/shared/types.ts` `ViewerAgent`: optional `parentPane`, `dispatcher`, `holder`, `issue` (null when unset).
- `SessionsPayload`: optional `parentPanes: Record<paneId, { session, windowName, command }>` for panes that some agent names as its parent but that run no agent, so the ghost card can say "`%3` · zsh". Without it the builder can only say "parent is not an agent".
- No new route, no new subprocess, no write.

### 5.2 Client

- `src/lib/agent-graph.ts` (pure): agents + `parentPanes` → nodes, edges with their §2.2 state, roots, unlinked, ghosts. Cycle detection walks each parent chain with a visited set and drops the closing edge deterministically (at the node with the lowest pane id in the loop).
- `src/lib/graph-layout.ts` (pure): forest → positions (desktop) and the outline order with depth (phone).
- `src/components/AgentGraphView.tsx`: lazy chunk (`React.lazy`, as `AllEventsView` at `src/App.tsx:55`); cards as HTML, edges as one SVG layer.
- Sidebar header button, `Ctrl+Alt+G`, `?view=graph` in the URL.

### 5.3 Validation

- Unit tests (`node --test`): every §2.2 state; orphan; a two-node and a self cycle; duplicate holders (no name-only edge); cross-session parent; the live snapshot of §2 as a fixture (expects 3 agree edges and 4 unlinked); layout positions for a 3-level tree.
- Gate on a private tmux server (`scripts/graph-gate.sh`; `unset TMUX TMUX_PANE; export TMUX_TMPDIR=$(mktemp -d)`, `HOME` under the gate's scratch dir). **As built (PR #538):** four `xt pi` agents: a lead, a worker beside it, a child of the worker in a second session, and a stray beside a plain shell pane. Phase A asserts agree (lead → worker, worker → child across sessions) and shell (shell ghost → stray). Phases B-D rewrite pane options with `set-option -p` on the private server only and assert pane with the "dispatcher differs" badge; gone with a dispatcher name held by two live panes (the ghost says so, and no name edge is drawn); name-only (dotted, "inferred" on the node and in the hover); and a two-pane cycle cut at the lower pane id. Every §2.2 state is therefore covered by both the unit tests and the gate. The fixture overwrites what `xt` writes: `xt` stamps `@agent_dispatcher` from an ancestor even under `env -i` (CORE-2831) and records `@agent_parent_pane` only inside a tmux client.
- Screenshots at 1440 and 390, light and dark.

## 6. Open questions for the lead

1. Is one layout (dispatch forest, tmux place on the node) accepted, or does the operator want the topology drawing anyway?
2. Button in the Sessions header (proposed) or in the console header next to the collapse button?
3. Should a "name only" edge (dotted) be drawn at all, given §2.1 found one wrong holder today? The alternative is to show it only in the tooltip of an unlinked node.
4. `parentPanes` in the sessions payload (§5.1): accept, or draw "parent is not an agent" without the pane's command?

## 7. Follow-ups outside this contract (proposal, not filed)

- **Core:** a dispatch binding for an `xt` pane launch should name the child (pane id and `@agent_instance_id`), not the dispatcher's tmux session `$0`. Today `sb provenance graph` merges all such children into `session:$0`.
- **Core:** record the parent's `@agent_instance_id` on the child (`@agent_parent_instance`), so an edge survives pane-id reuse and server restarts.
- **Core:** `@agent_holder` on %9 names another pane's agent; find which launch wrote it.
- **Viewer:** specialist activations as leaf nodes under their dispatcher, from Substrate provenance, fetched lazily and cached, once the binding names the child.
