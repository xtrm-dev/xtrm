# Crash/resume verification — reconciled native-Epic topology

## A run created before session files were recorded

A `[resume, fresh]` remediation asks the scheduler to continue the previous
attempt's Pi session. Resume resolves that session from the file recorded in
run state (`StepExecutionState.last_pi_session_file`), and from nothing else.
Run state written before XTRM-1291 (merged as `24df5e1a1`) has no such field, so
the first `resume` on such a run fails closed with:

```
resume intent has no recorded Pi session file for step <step_id> attempt <N>: a
transcript exists in <state-dir>/<chain-run-id>/pi-agent/<execution-id>/ but none
was recorded for this attempt, which is the state of a run created before session
files were recorded (XTRM-1291, merged as 24df5e1a1); resume it only from a
recorded file — the declaration cannot be honoured; failing closed
```

The same string reaches three places, and it is written once (`describeUnrecordedAttempt`
in `src/chain/scheduler.ts`) so they cannot drift: the `step.failed` fact detail,
the step's `last_error` in run state, and the quotation above. A test asserts that
this note still quotes the live wording.

This is an upgrade boundary, not a chain defect. Recognise it by the wording
`before session files were recorded` together with a transcript directory that
does contain a `.jsonl` file. The step is marked `failed` with the same reason
in `last_error`.

Handle it the supported way: let the `fresh` arm take the step. Re-dispatch the
step; it gets a new execution id and a new session directory. Nothing is lost
except the interrupted conversation.

There is no supported way to hand-recover the old conversation, and this note must
not pretend there is. Run state lives in the substrate record; `chain/run-state.json`
is a MIRROR of it. Editing the mirror of a run that already has a committed record
is invisible: the next read answers from the record and the next commit overwrites
the edit, so a resume still fails closed with the same message
(`tests/resume-precondition.test.ts` pins this). Recording a transcript by hand
needs a writer that commits, which the experiment CLI does not have yet; XTRM-1296
tracks it. Until then, do not edit the mirror and expect a resume.

Two different failures look similar and are not:

- `no transcript exists in <dir>` — the attempt wrote nothing at all. This is a
gap in the attempt, not an upgrade boundary; investigate the activation.
- `<n> transcripts exist in <dir>` with `which is a defect` — one attempt must
own one session. Do not pick between them; report the run.

# Live verification — reconciled native-Epic topology

Round-2 (§6.3) live-tested `--resume` on the pre-reconciliation Beads
topology (fake `bd dep add step root` parent). This document describes
the same test rerun against the reconciled topology (native Epic +
`--parent` children + real readiness deps only).

## Sequence

1. Materialize a chain via the CLI against the `true-regression`
   fixture (`bun run start --state-dir ... --target ...` on a fresh
   `chain-run-id`). Confirm `beads-map.json` shows the new fields
   (`chain_epic_id`, `external_root_bead_ref`, `step_bead_ids`) and
   that `inspect.sh <run-id>` shows children under the Epic.
2. Wait for `coordinator-entry`, `explorer`, `observability` to
   satisfy (the reducer marks them and reconcileBeads closes them via
   `bd close --reason "..."` — no `--force`).
3. When the diagnostician has started (`step.start` fact fired) but
   before it satisfies, kill the process.
4. Re-run with `--resume <chain-run-id>`.

## Expected invariants

- `coordinator-entry`, `explorer`, `observability`, `reviewer`,
  `coordinator-close` all `attempts=1`; `diagnostician` `attempts=2`.
- The satisfied step beads (closed pre-crash) remain closed; the
  runtime does not attempt to re-close them.
- The diagnostician's new activation gets a new `execution_id` and
  may get a new `pi_session_id`; `participant_id` is stable.
- No duplicate Epic, no duplicate step beads, no duplicate dep edges.
- No `bd close --force` invocation appears in the run's logs.
- The ChainRun Epic closes only after `coordinator-close` satisfies
  and the reducer transitions the chain to a `closed_*` status.

## Why not gated on this reconciliation

Requires live model API access. The recovery code path is unchanged
between the pre- and post-reconciliation topologies, and the
beads-adapter tests already prove that a native-Epic child closes and
the Epic itself closes without `--force`. The live rerun is
scheduled with the next real-target run rather than double-billing the
model quota already consumed by the parallel benchmark stream.
