/**
 * The scheduler must EXECUTE the `resume` arm, not drop it (review finding 2).
 *
 * Two properties are proven here without spawning a model:
 *
 *   1. intent routing — every kind the reducer can emit is either executed or
 *      journalled; nothing is silently discarded, and `resume` is active;
 *   2. the resume precondition — a resume intent without a persisted Pi session
 *      file fails closed with its real reason, and the run does not silently
 *      dispatch a fresh session while claiming to resume.
 */

import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ACTIVE_INTENT_KINDS,
  DECLARATIVE_INTENT_KINDS,
  resumePrecondition,
  routeIntents,
} from "../src/chain/scheduler.ts";
import { initialRunState } from "../src/chain/reducer.ts";
import { newResolvedChain } from "../src/chain/topology.ts";
import type { SchedulerIntent } from "../src/chain/types.ts";
import { idempotencyKey, nowIso, participantId } from "../src/util/ids.ts";
import { loadRunState, paths, saveRunState } from "../src/chain/store.ts";

const CHAIN_ID = "chain-sched";

function chain() {
  return newResolvedChain({
    chain_id: CHAIN_ID,
    root_bead_id: "bd-root",
    fingerprint: {
      pi_package: { name: "pi", version: "0" },
      beads_version: "bd 0",
      experiment_source_dir: "/dev/null",
      experiment_source_dirty: false,
      baseline_specialists: [],
    },
  });
}

function intent(kind: SchedulerIntent["kind"], stepId: string, attempt = 2): SchedulerIntent {
  return {
    kind,
    participant_id: participantId(CHAIN_ID, "sre-diagnostician"),
    step_id: stepId,
    attempt,
    idempotency_key: idempotencyKey(CHAIN_ID, stepId, attempt, kind),
    reason: "test",
  };
}

describe("scheduler intent routing: no intent kind is silently dropped", () => {
  test("resume is an ACTIVE kind — it is executed, not filtered out", () => {
    expect([...ACTIVE_INTENT_KINDS]).toContain("resume");
    const routed = routeIntents([intent("dispatch", "explorer"), intent("resume", "diagnostician")]);
    expect(routed.active.map((i) => i.step_id).sort()).toEqual(["diagnostician", "explorer"]);
    expect(routed.active.map((i) => i.kind).sort()).toEqual(["dispatch", "resume"]);
    expect(routed.unhandled).toEqual([]);
  });

  test("every declared kind lands in exactly one bucket", () => {
    const all: SchedulerIntent["kind"][] = ["dispatch", "resume", "wait", "escalate", "terminalize"];
    const routed = routeIntents(all.map((k) => intent(k, "diagnostician")));
    expect(routed.active.length + routed.terminal.length + routed.declarative.length + routed.unhandled.length).toBe(
      all.length,
    );
    expect(routed.unhandled).toEqual([]);
    // declarative kinds are journalled with the terminal batch, never executed
    expect(routed.declarative.map((i) => i.kind).sort()).toEqual([...DECLARATIVE_INTENT_KINDS].sort());
    expect(routed.terminal.map((i) => i.kind)).toEqual(["terminalize"]);
    // nothing declarative leaks into the execution batch
    expect(routed.active.map((i) => i.kind).sort()).toEqual(["dispatch", "resume"]);
  });

  test("an unknown kind is refused loudly instead of being dropped", () => {
    const unknown = { ...intent("dispatch", "diagnostician"), kind: "teleport" as any };
    const routed = routeIntents([unknown]);
    expect(routed.unhandled.map((i) => i.kind as string)).toEqual(["teleport"]);
    expect(routed.active).toEqual([]);
  });
});

describe("resume precondition: the declaration is honoured or it fails closed", () => {
  test("resume WITHOUT a persisted Pi session file fails closed with the real reason", () => {
    const c = chain();
    const run = initialRunState(c, "run-r");
    const check = resumePrecondition(intent("resume", "diagnostician"), run);
    expect(check.ok).toBe(false);
    if (!check.ok) expect(check.reason).toContain("no recorded Pi session file");
  });

  test("resume WITH a persisted Pi session file passes the session through", () => {
    const c = chain();
    const run = initialRunState(c, "run-r2");
    run.steps["diagnostician"]!.last_pi_session_file = "/state/run-r2/pi-agent/sessions/sess-1.jsonl";
    const check = resumePrecondition(intent("resume", "diagnostician"), run);
    expect(check).toEqual({ ok: true, sessionFile: "/state/run-r2/pi-agent/sessions/sess-1.jsonl" });
  });

  test("a dispatch intent never takes the resume path", () => {
    const c = chain();
    const run = initialRunState(c, "run-r3");
    run.steps["diagnostician"]!.last_pi_session_file = "/state/run-r3/pi-agent/sessions/sess-1.jsonl";
    expect(resumePrecondition(intent("dispatch", "diagnostician"), run).ok).toBe(false);
  });

  test("the session pointer is durable run state, so a later attempt can read it", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chain-resume-"));
    try {
      const c = chain();
      const p = paths(dir, "run-durable");
      const run = initialRunState(c, "run-durable");
      run.steps["diagnostician"]!.last_pi_session_file = join(dir, "sess-a.jsonl");
      await saveRunState(p, run);
      const reloaded = (await loadRunState(p))!;
      expect(reloaded.steps["diagnostician"]!.last_pi_session_file).toBe(join(dir, "sess-a.jsonl"));
      expect(reloaded.last_reduce_at.length).toBeGreaterThan(0);
      expect(nowIso()).toMatch(/^\d{4}-/);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
