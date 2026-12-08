# ADR-010 — Chain run record: pi-durable substrate, per-step transcripts, declared remediation

> Status: ACCEPTED (operator, 2026-12-08) · Date: 2026-12-08 · Author: operator session `core-xt-pi-7vsx`
> Implementation: tracked in XTRM-1286 (children XTRM-1287–XTRM-1292).
> Conforms to: ADR-002 §4 (reducer discipline) and §5 (recovery) — the reducer stays pure, and resume becomes a storage property rather than a wall-clock heuristic.
> Amends: ADR-002 §6 (where the minimal Substrate kernel's state lives) and ADR-006's Consequences (what the ActivationSupervisor is left to own once phases and tasks carry start, settlement, attempt and resumed).
> Does not re-decide: ADR-001 (authoring/compilation), ADR-003 (native participant runtime, identity separation), ADR-004 (activation profiles), ADR-005 (Channels semantics, single scheduler per run), ADR-006 (supervision boundaries).
> Evidence: `experiments/agentsession-sre-chain-vertical-slice/` (the vertical slice, 49 source files, head `3fc692293`); `docs/runtime/prd/native-chain-runtime.md`; `docs/telemetry/forensic-event-contract.md` §3/§6; `@earendil-works/pi-durable@1.8.0` README; `packages/threads` (parser, discovery, approved event grammar).

## Context

The vertical slice proved the sequencing model on real infrastructure: a pure reducer, persisted `SchedulerIntent`s, parallel dispatch of a reducer batch, direct Pi `AgentSession` hosting, and crash/resume that retries only the killed step (ADR-002 §4, ADR-003 §1). It also showed what the slice does *not* have, all verified in the tree:

1. **Nothing durable survives the process.** Both bridges construct `SessionManager.inMemory(targetRepo)` (`src/agents/bridge.ts:162`, `src/agents/specialist-bridge.ts:149` — verified), so no Pi transcript reaches disk. A UI cannot render chain participants, and the log that does exist holds rendered strings rather than event envelopes.
2. **The event record is a second, lossy vocabulary.** `RuntimeFact.kind` is a closed union (`src/chain/types.ts`) that excludes the `activation.*` kinds the bridge actually emits; those are cast `as any` and reduced to a capped `detail` string. Per-participant `agent_start`, `message_start`, `message_end`, `tool_execution_start`, `tool_execution_end`, `bash_execution_update`, `agent_settled` are renamed and flattened at `src/agents/bridge.ts:187-210`. This violates the forensic contract's normative rule that call sites must not hand-build events (`docs/telemetry/forensic-event-contract.md` §3).
3. **No supervision surface.** No `SIGINT`/`SIGTERM` handler exists; `DispatchArgs.perTurnTimeoutMs` is declared (`src/agents/bridge.ts:44` — verified) and referenced nowhere else in the tree; nothing locks a `chain-run-id`, so two hosts can load the same `run-state.json` and both dispatch. ADR-006's ActivationSupervisor owns heartbeat/timeout/stall/retry-eligibility and does not exist.
4. **The topology is hard-coded SRE.** `satisfyOn` (`src/chain/reducer.ts:79`) enumerates the six SRE step ids and evidence kinds. No second chain can run. Remediation re-enters the *same role* (`src/chain/reducer.ts:121-127` — verified: `diag.remediation_loops += 1; diag.status = "ready"`), which is correct for triage and wrong for code. The schema cannot express the alternative: `RemediationLoopSchema` permits exactly one `back_to` and no success route, and `VerdictRouteSchema` accepts only `pass | fail | escalate` (`src/chain-contracts/chain-source.ts:153-159` — verified) — **there is no `partial` verdict arm**, so no chain definition can route a PARTIAL at all.
5. **No git observation inside the loop.** The single git call in the tree is `execSync('git -C <repo> rev-parse HEAD')` at `src/chain/scheduler.ts:83` (verified), inside `writeReportLogJsonSafe`, at terminalization.

Separately, `chain.incident.*` was evaluated and kept as-is: the family is keyed on seven *mechanical* failure kinds (`runtime.participant_died`, `gate_unresponsive`, `worktree_diverged`, `evidence_ref_broken`, `pulse_delivery_failed`, `budget_exhausted_mid_step`, `recursion_cap`) that ADR-005 defines for any chain, and nothing in the tree emits it. Dropping the SRE chain costs nothing there; the SRE-specific vocabulary that must be parameterised is `satisfyOn`, not the incident family.

## Decision

### 1. `@earendil-works/pi-durable` is the durable substrate of the chain runtime

One open `Harness` per host process, over a node SQLite storage:

```
openNodeSqliteStorage(<stateDir>/chains.sqlite)
```

The package is **experimental by its own declaration** ("the API changes without notice between releases"). Therefore:

- The version is **pinned exactly** (no `^`). A bump is a runtime change, not a dependency refresh, and requires its own validation pass over resume, recovery and watch behaviour.
- The package is imported through a single adapter module. No chain code imports `pi-durable` directly. If the API moves, one file changes.
- Admission of `pi-codemode` in the dependency set is accepted deliberately: codemode is the intended enforced execution surface for chain steps, as it is for interactive sessions. That makes it a feature of the substrate rather than a cost of it.

What this replaces, and therefore what is deleted from the slice rather than ported: the atomic-write layer (`src/util/fs.ts`, `src/chain/store.ts` write paths), the JSONL append-with-mutex, the `run-state.json` atomic replace, and the projections writer that exists only to keep `chain-progress.json` fresh.

### 2. One conversation per step, nested under one chain-run task

Per chain run:

- one **chain-run task** owns the run;
- one **child task per step**, owned by the chain-run task, each owning exactly one conversation;
- reducer facts are **standalone entries in the chain-run task's own conversation** — the approved grammar, "a specialist event is a line, not a card" (`packages/threads/docs/design/specialist-events.md`);
- chain-level state is a **document on the chain-run task**: `xtrm.chain.run` — `{status, entry_step, steps[step_id]{status, attempts, remediation_loops, last_execution_id, last_entry_id}, reviewer_verdict, close_reason}`, committed atomically with the entries that caused it.

Rejected: one conversation for the whole run. It couples context isolation to transcript layout — a shared window would carry the executor's reasoning into the verifier's context and would undo the pointer-first evidence rule (`docs/runtime/prd/native-chain-runtime.md` R5), and compaction over a transcript holding 3–7 roles is uninterpretable per role. It also loses the crash property in §3.

**Known consequence, accepted:** both shapes need a new read path in the TUI. The existing parser reads Pi session JSONL under `~/.pi/agent/sessions/<encoded-cwd>/` (`packages/threads/server/discover.ts:284`), and durable entries live in the durable store. The per-step shape does not add work here; it changes what the reader drills into.

### 3. Resume is storage-level truth, not a heuristic

The slice's `--resume` recovery loop (`src/cli/main.ts:115-137` — verified, headed "Resume-recovery: reset stuck dispatched/running steps that never produced evidence") — reset steps stuck in `dispatched`/`running` that produced no evidence — is deleted. It is superseded by the substrate's own semantics:

- an interrupted model request counts as a failed attempt and is retried, so a request that repeatedly kills the process terminates instead of looping;
- a step's task carries `attempt` and `resumed`, so "which attempt am I" is read, not inferred;
- commit atomicity means a step's entry and its state advance together or not at all.

The reducer's existing persistence of idempotency keys **before** dispatch (`src/chain/scheduler.ts:426-431` — verified) is retained and is load-bearing: it is what prevents a resumed run from re-dispatching a step whose evidence was already published.

### 4. Per-step activity is Pi's events; XTRM writes facts, never transcripts

Deleted from the runtime:

- the `RuntimeFact` kind union and its renderer mapping, as a *storage* shape;
- the seven `activation.*` renames and their capped `detail` strings (`src/agents/bridge.ts:188-209` — verified);
- `forensics/events.jsonl` as the primary activity record.

Replaced by:

- **Pi's own entries** (`pi.user`, `pi.assistant`, `pi.tool-result`, `pi.compaction`) as the per-step activity record. XTRM does not reshape, cap or rename them.
- **Chain facts** as entries in the chain-run conversation, written only for things Pi does not know: chain created, step ready, step dispatched, attempt resumed, verdict recorded, close decided, incident opened/resolved.
- **`chain.incident.*`** stays as the envelope for mechanical failure, emitted through the shared envelope writer required by `docs/telemetry/forensic-event-contract.md` §3, with `incident_kind` drawn from the seven ADR-005 kinds. Where a Pi-durable state already expresses the same thing (an orphaned task, a failed phase, a lease denial), the incident is derived from it rather than re-observed.

Consequence to schedule, not to hide: the existing consumer `writeSreTriageBundle` reads `forensics/events.jsonl` as an unparsed string and fails closed when it is unreadable (`src/chain/finalize.ts:151` — verified). It must be re-pointed at the durable store in the same slice that removes the log.

### 5. Git is observed at step boundaries, read-only, and never inside the reducer

- After each step settles, the host records one observation: `{head_sha, branch, dirty, diffstat}` from `git rev-parse`, `git status --porcelain=v2`, `git diff --stat` executed through the substrate's execution environment as an argv array — not through a shell, and never by the reducer.
- `pr.opened` (with the PR number and head SHA) is a terminal signal: the chain's job ends where the PR exists, and review happens outside the run.
- The arbitrating fact is **real governance, not a git signal**: a close is permitted when the PR's checks are green and the declared reviewer verdict is PASS. `diffstat` and branch move progress and evidence; they never decide a transition.
- The reducer therefore never reads git. It receives the observation as evidence like any other.

### 6. Remediation is declared per chain, routed through the gate

`VerdictRouteSchema` gains a **`partial`** verdict arm. `RemediationLoopSchema` gains a per-attempt `mode` (`"resume" | "fresh"`) list and `on_exhausted` (`"escalate" | "fail"`), and keeps `back_to` naming the step that re-enters — which for a code chain is the executor, not the diagnostician.

Default policy when a definition does not declare one:

| attempt | intent | rationale |
|---|---|---|
| 1 · PARTIAL | `resume` — same session, verdict plus evidence pointers | the fixer already has the context |
| 2 · PARTIAL | `dispatch` — new `execution_id`, same `participant_id` | the first session was not converging; a fresh context is the honest reset |
| 3 · PARTIAL | `escalate` | never an invented PASS |

Two code consequences that are not cosmetic: the reducer never emits `resume` today (`mkDispatchIntent`, `src/chain/reducer.ts:231`, always returns `kind: "dispatch"` — verified), so the first arm is new machinery; and `MAX_REMEDIATION_LOOPS = 2` (`src/chain/reducer.ts:27` — verified) moves out of the reducer into the resolved chain, so an authored cap of 1 is expressible.

### 7. `satisfyOn` is derived from the definition, not hard-coded

Step satisfaction reads `result_requirements` from the `ChainDefinition` step, which already exists in the schema (`src/chain-contracts/chain-definition.ts`) and is not read by the reducer today. The SRE `satisfyOn` table is deleted, not parameterised in place. This is the precondition for any second chain, including an SRE chain hosted in a different repository.

## Consequences

- Three modules shrink rather than grow: `util/fs.ts` and the write half of `chain/store.ts` are deleted; `channel-comm/` and `obligation/` (1,887 lines of send/request/reply/ack) have a substrate equivalent in admission, steering, follow-ups and `requestId` dedup, and are candidates for deletion once the chain no longer needs channel cursors.
- The TUI gains two watches instead of one poller: the task graph and the chain document. It loses the `chain-progress.json` staleness window.
- `packages/threads` needs a durable-backed read path. This is the largest single implementation cost of this ADR and is not optional: without it the runtime has no observable surface.
- ADR-006's ActivationSupervisor becomes what the substrate's phase and task state already gives: start, settlement, attempt, resumed, and failure — so the supervisor's remaining own work is timeout and stall policy, not bookkeeping.
- The experiment's 22 test suites are not carried over wholesale. The reducer, compiler and contract suites carry; the channel, obligation, identity and finalize suites test machinery this ADR deletes.
- An upgrade of `pi-durable` is a reviewed runtime change.

## Rejected alternatives

- **Keep the file-based state store and only adopt per-step sessions.** Loses atomic commits between a step's transcript and the run's state, which is the property that makes resume honest.
- **One conversation per run.** Rejected in §2; costs context isolation, pointer-first evidence and per-step resume.
- **Keep `RuntimeFact` as the record and treat Pi entries as an implementation detail.** Keeps two vocabularies, keeps the violation of the forensic envelope rule, and keeps the log lossy in exactly the dimension a UI needs.
- **Poll git on a timer or watch the working tree.** Violates ADR-002 §4: transitions from persisted evidence only, never wall-clock ticks.
- **Leave remediation hard-coded and let each chain type be a code change.** The alternative is a runtime that cannot host a second chain, which is the state the code is in today.

## Open items this ADR does not settle

1. Whether `channel-comm/` and `obligation/` are deleted or reduced to a thin adapter over the substrate's admission model. Deleting is the smaller runtime; it is not the smaller migration.
2. Whether chain facts also land in the operator's journal, or stay run-local. Both are defensible; only one is reversible.
3. Where the SRE chain now lives, given that the operator is evaluating a different, externally maintained SRE repository. The runtime decisions above are written to be chain-agnostic so that this stays a chain-definition question.
