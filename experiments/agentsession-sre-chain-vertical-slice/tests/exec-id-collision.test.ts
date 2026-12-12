/**
 * Execution ids are injective, so two participants cannot resolve to one
 * transcript directory (XTRM-1295).
 *
 * The previous derivation replaced every run of non-alphanumeric characters
 * with one `-`: `exec-` + participant + `-` + attempt. Because the participant
 * id is `<chain>::<role>`, chain `a-b` with role `c` and chain `a` with role
 * `b-c` both produced `exec-a-b-c-1`, and `piSessionDir` sanitised with the
 * same collapsing rule, so both attempts resolved to ONE directory. Two
 * independent consequences: a directory holding one session file was not proof
 * that the file belonged to the attempt asking for it, and XTRM-1294's
 * fail-closed reason could name another participant's directory.
 *
 * What this suite pins:
 *
 *   1. the colliding pairs now resolve to DIFFERENT directories, including a
 *      role that itself contains `-`;
 *   2. attempts of one participant stay distinct;
 *   3. a part containing the participant separator `::` fails closed with the
 *      pair it would collide with named, instead of silently sharing an id;
 *   4. an execution id that is not a plain directory name is refused by
 *      `piSessionDir` instead of being rewritten into another id's directory;
 *   5. an existing directory and an already-recorded session file keep working:
 *      the recorded path is the resume anchor (XTRM-1294), and a legacy id
 *      still names the directory it was created with;
 *   6. the encoding is case-fold stable, so a case-insensitive filesystem
 *      cannot merge two distinct ids either.
 */

import { describe, expect, test } from "bun:test";
import { mkdirSync, writeFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resumePrecondition } from "../src/chain/scheduler.ts";
import { initialRunState } from "../src/chain/reducer.ts";
import { newResolvedChain } from "../src/chain/topology.ts";
import { piSessionDir, paths } from "../src/chain/store.ts";
import type { SchedulerIntent } from "../src/chain/types.ts";
import { executionId, idempotencyKey, participantId } from "../src/util/ids.ts";

/** The rule this Issue removed: substitution, not escaping. */
function legacyExecutionId(pid: string, attempt: number): string {
  return `exec-${pid.replace(/[^a-zA-Z0-9]+/g, "-")}-${attempt}`;
}

function execDir(root: string, chainId: string, role: string, attempt: number): string {
  const p = paths(root, "run");
  return piSessionDir(p, executionId(participantId(chainId, role), attempt));
}

function chain(chainId: string) {
  return newResolvedChain({
    chain_id: chainId,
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

describe("execution ids: the colliding pairs now resolve to different directories", () => {
  test("chain a-b/role c and chain a/role b-c are distinct", async () => {
    const root = await mkdtemp(join(tmpdir(), "exec-id-collide-"));
    try {
      // The defect, stated as the premise of the fix: the old rule collapsed
      // both pairs into one id. If this ever stops holding, the test below is
      // no longer guarding the case it was written for.
      const oldA = legacyExecutionId(participantId("a-b", "c"), 1);
      const oldB = legacyExecutionId(participantId("a", "b-c"), 1);
      expect(oldA).toBe(oldB);

      const a = execDir(root, "a-b", "c", 1);
      const b = execDir(root, "a", "b-c", 1);
      expect(a).not.toBe(b);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a role that itself contains - shifts the boundary instead of merging", async () => {
    const root = await mkdtemp(join(tmpdir(), "exec-id-collide-role-"));
    try {
      const pairs: Array<[string, string]> = [
        ["x-y", "z-w"],
        ["x", "y-z-w"],
        ["x-y-z", "w"],
      ];
      // One colliding class under the old rule ...
      const legacy = new Set(pairs.map(([c, r]) => legacyExecutionId(participantId(c, r), 1)));
      expect(legacy.size).toBe(1);

      // ... three distinct directories now.
      const dirs = new Set(pairs.map(([c, r]) => execDir(root, c, r, 1)));
      expect(dirs.size).toBe(pairs.length);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("invariant: attempts of one participant stay distinct, and an attempt never aliases another participant", async () => {
    // This case already held under the old substitution rule (attempt 1 vs 2,
    // and `chain-`/1 vs `chain`/11 were distinct there too), so it pins an
    // invariant that survived the change. It is NOT XTRM-1295 collision cover.
    const root = await mkdtemp(join(tmpdir(), "exec-id-attempt-"));
    try {
      const one = execDir(root, "chain-sre", "diagnostician", 1);
      const two = execDir(root, "chain-sre", "diagnostician", 2);
      expect(one).not.toBe(two);

      // The structural reading of the id: the attempt is the digits after the
      // LAST '-', so a participant ending in a dash cannot swallow an attempt.
      const p = paths(root, "run");
      const dashed = piSessionDir(p, executionId(participantId("chain-", "role"), 1));
      const dashless = piSessionDir(p, executionId(participantId("chain", "role"), 11));
      expect(dashed).not.toBe(dashless);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a matrix of distinct (chain, role, attempt) yields distinct directories", async () => {
    const root = await mkdtemp(join(tmpdir(), "exec-id-matrix-"));
    try {
      const chains = ["a", "a-b", "a-b-c", "chain-sre"];
      const roles = ["b", "b-c", "c", "sre-diagnostician"];
      const dirs = new Map<string, string>();
      for (const c of chains) {
        for (const r of roles) {
          for (const attempt of [0, 1, 2]) {
            const dir = execDir(root, c, r, attempt);
            const key = `${c}\u0000${r}\u0000${attempt}`;
            const seen = dirs.get(dir);
            expect(seen === undefined ? key : seen).toBe(key);
            dirs.set(dir, key);
          }
        }
      }
      expect(dirs.size).toBe(chains.length * roles.length * 3);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("execution ids: ambiguity fails closed instead of sharing one directory", () => {
  test("a chain id containing :: names the pair it would collide with", () => {
    expect(() => participantId("a::b", "c")).toThrow(/participant id is ambiguous/);
    expect(() => participantId("a::b", "c")).toThrow(/"a::b" with role "c"/);
    expect(() => participantId("a::b", "c")).toThrow(/"a" with role "b::c"/);
  });

  test("a role containing :: names the pair it would collide with", () => {
    expect(() => participantId("a", "b::c")).toThrow(/"a" with role "b::c"/);
    expect(() => participantId("a", "b::c")).toThrow(/"a::b" with role "c"/);
  });

  test("a separator reconstituted across the join fails closed: (\"a:\", \"b\") vs (\"a\", \":b\")", () => {
    // Neither part CONTAINS `::`; a trailing colon on the chain and a leading
    // colon on the role reconstitute it across the join. Both pairs therefore
    // encode to `a:::b`, and pre-fix both attempts resolved to
    // exec-a_3a__3a__3a_b-1 in ONE transcript directory.
    expect("a:" + "::" + "b").toBe("a" + "::" + ":b");

    expect(() => participantId("a:", "b")).toThrow(/participant id is ambiguous/);
    expect(() => participantId("a:", "b")).toThrow(/"a:" with role "b"/);
    expect(() => participantId("a:", "b")).toThrow(/"a" with role ":b"/);

    expect(() => participantId("a", ":b")).toThrow(/participant id is ambiguous/);
    expect(() => participantId("a", ":b")).toThrow(/"a" with role ":b"/);
    expect(() => participantId("a", ":b")).toThrow(/"a:" with role "b"/);
  });

  test("a separator other than :: inside a part is escaped in place, not folded away", async () => {
    const root = await mkdtemp(join(tmpdir(), "exec-id-sep-"));
    try {
      const pairs: Array<[string, string]> = [
        ["a:b", "c"],
        ["a", "b:c"],
        ["a/b", "c"],
        ["a", "b/c"],
        ["a b", "c"],
        ["a", "b c"],
      ];
      // One colliding class under the old substitution rule ...
      const legacy = new Set(pairs.map(([c, r]) => legacyExecutionId(participantId(c, r), 1)));
      expect(legacy.size).toBe(1);

      // ... six distinct directories now: the escape keeps a separator at the
      // position it was written at instead of folding it into the same `-` run.
      const dirs = new Set(pairs.map(([c, r]) => execDir(root, c, r, 1)));
      expect(dirs.size).toBe(pairs.length);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("piSessionDir refuses an id it cannot use verbatim, rather than sanitising it into another id", async () => {
    const root = await mkdtemp(join(tmpdir(), "exec-id-unsafe-"));
    try {
      const p = paths(root, "run");
      // An id built outside `executionId` is not sanitised: the old pass would
      // have folded this into `exec-a_b-1`, another attempt's directory.
      expect(() => piSessionDir(p, "exec-a::b-1")).toThrow(/not a safe transcript directory name/);
      expect(() => piSessionDir(p, "exec-a::b-1")).toThrow(/"exec-a::b-1"/);
      // A bare separator would name the parent of every attempt's directory.
      expect(() => piSessionDir(p, "..")).toThrow(/not a safe transcript directory name/);
      expect(() => piSessionDir(p, ".")).toThrow(/not a safe transcript directory name/);
      expect(() => piSessionDir(p, "")).toThrow(/not a safe transcript directory name/);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a negative or fractional attempt is refused instead of injecting a separator", () => {
    const pid = participantId("chain", "role");
    expect(() => executionId(pid, -1)).toThrow(/non-negative integer/);
    expect(() => executionId(pid, 1.5)).toThrow(/non-negative integer/);
    expect(() => executionId(pid, Number.NaN)).toThrow(/non-negative integer/);
  });
});

describe("execution ids: an existing directory and a recorded file keep working", () => {
  test("a legacy execution id still names the directory it was created with", async () => {
    const root = await mkdtemp(join(tmpdir(), "exec-id-legacy-"));
    try {
      const p = paths(root, "run");
      const legacyId = legacyExecutionId(participantId("chain-sre", "sre-diagnostician"), 1);
      const legacyDir = join(p.piAgentDir, legacyId);
      mkdirSync(legacyDir, { recursive: true });
      writeFileSync(join(legacyDir, "2026-01-01T00-00-00-000Z_abc.jsonl"), "{}\n");

      // No rename, no re-derivation: the id is joined verbatim, so a directory
      // written before this change is still the one its id names.
      expect(piSessionDir(p, legacyId)).toBe(legacyDir);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("a run whose last_pi_session_file points at an existing path resumes unchanged", async () => {
    const root = await mkdtemp(join(tmpdir(), "exec-id-compat-"));
    try {
      const chainId = "chain-compat";
      const role = "sre-diagnostician";
      const p = paths(root, "run-compat");

      // The directory an OLD build derived for this attempt, with the session
      // file that build recorded in the run state.
      const legacyId = legacyExecutionId(participantId(chainId, role), 2);
      const legacyDir = join(p.piAgentDir, legacyId);
      mkdirSync(legacyDir, { recursive: true });
      const recorded = join(legacyDir, "2026-01-01T00-00-00-000Z_abc.jsonl");
      writeFileSync(recorded, "{}\n");

      const c = chain(chainId);
      const run = initialRunState(c, "run-compat");
      const step = run.steps["diagnostician"]!;
      step.attempts = 2;
      step.last_execution_id = legacyId;
      step.last_pi_session_file = recorded;

      // The NEW derivation of the same attempt names a different directory
      // (the encoding changed), which is exactly why the recorded file, not
      // the directory name, is the anchor.
      const newId = executionId(participantId(chainId, role), 2);
      const newDir = piSessionDir(p, newId);
      expect(newDir).not.toBe(legacyDir);

      const intent: SchedulerIntent = {
        kind: "resume",
        participant_id: participantId(chainId, role),
        step_id: "diagnostician",
        attempt: 2,
        idempotency_key: idempotencyKey(chainId, "diagnostician", 2, "resume"),
        reason: "test",
      };
      const check = resumePrecondition(intent, run, p);

      expect(check.ok).toBe(true);
      if (check.ok) {
        // Unchanged: the recorded file, not the directory derived from the id.
        expect(check.sessionFile).toBe(recorded);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("the encoding is case-fold stable, so a case-insensitive filesystem cannot merge two ids", async () => {
    const root = await mkdtemp(join(tmpdir(), "exec-id-case-"));
    try {
      const upper = execDir(root, "Chain-A", "Role", 1);
      const lower = execDir(root, "chain-a", "role", 1);
      expect(upper).not.toBe(lower);
      // Compare the directory NAME: the temp root is not part of the encoding.
      const upperName = upper.slice(upper.lastIndexOf("/") + 1);
      const lowerName = lower.slice(lower.lastIndexOf("/") + 1);
      // Folded comparison is what a case-insensitive filesystem does; the two
      // names must still differ after it, and neither carries uppercase.
      expect(upperName.toLowerCase()).not.toBe(lowerName.toLowerCase());
      expect(upperName).toBe(upperName.toLowerCase());
      expect(lowerName).toBe(lowerName.toLowerCase());
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
