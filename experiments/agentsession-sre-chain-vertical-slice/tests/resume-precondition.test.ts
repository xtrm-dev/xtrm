/**
 * A resume that cannot find its session file must say WHICH case it is in.
 *
 * The anchor stays the recorded file (XTRM-1294, option b): this suite pins that
 * no directory scan ever substitutes for it. What changes is the failure: an
 * attempt that wrote a transcript but predates session-file recording is an
 * upgrade boundary an operator can recognise, while an attempt that wrote
 * nothing is a genuine gap. Both fail closed; only one of them is a defect, and
 * before this the two produced the same sentence.
 */

import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resumePrecondition } from "../src/chain/scheduler.ts";
import { initialRunState } from "../src/chain/reducer.ts";
import { newResolvedChain } from "../src/chain/topology.ts";
import { loadRunState, piSessionDir, paths, saveRunState } from "../src/chain/store.ts";
import type { SchedulerIntent } from "../src/chain/types.ts";
import { idempotencyKey, participantId } from "../src/util/ids.ts";

const CHAIN_ID = "chain-precond";
const EXEC_ID = "sre-diagnostician-e02-a2";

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

function intent(stepId = "diagnostician", attempt = 2): SchedulerIntent {
  return {
    kind: "resume",
    participant_id: participantId(CHAIN_ID, "sre-diagnostician"),
    step_id: stepId,
    attempt,
    idempotency_key: idempotencyKey(CHAIN_ID, stepId, attempt, "resume"),
    reason: "test",
  };
}

/** A run whose diagnostician attempt ran, with no recorded session file. */
function runWithoutRecord(runId: string) {
  const c = chain();
  const run = initialRunState(c, runId);
  run.steps["diagnostician"]!.attempts = 2;
  run.steps["diagnostician"]!.last_execution_id = EXEC_ID;
  delete run.steps["diagnostician"]!.last_pi_session_file;
  return run;
}

describe("resume precondition: the recorded file is the only anchor", () => {
  test("a recorded session file wins over a competing transcript on disk", async () => {
    const root = await mkdtemp(join(tmpdir(), "resume-precond-anchor-"));
    try {
      const p = paths(root, "run-anchor");
      const c = chain();
      const run = initialRunState(c, "run-anchor");
      const step = run.steps["diagnostician"]!;
      step.attempts = 2;
      step.last_execution_id = EXEC_ID;
      const recorded = join(p.root, "pi-agent", "other", "recorded.jsonl");
      step.last_pi_session_file = recorded;

      // A resumable transcript already sits in the attempt's own directory, so
      // a directory scan placed BEFORE the recorded-file check would return it
      // (or fail closed on the ambiguity). The anchor must still win.
      const dir = piSessionDir(p, EXEC_ID);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "2026-01-01T00-00-00-000Z_abc.jsonl"), "{}\n");

      const check = resumePrecondition(intent(), run, p);

      expect(check.ok).toBe(true);
      if (check.ok) expect(check.sessionFile).toBe(recorded);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("resume precondition: an unrecorded attempt names its upgrade boundary", () => {
  test("a transcript on disk with no recorded file is reported as a pre-upgrade run", async () => {
    const root = await mkdtemp(join(tmpdir(), "resume-precond-"));
    try {
      const p = paths(root, "run-pre");
      const dir = piSessionDir(p, EXEC_ID);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "2026-01-01T00-00-00-000Z_abc.jsonl"), "{}\n");

      const check = resumePrecondition(intent(), runWithoutRecord("run-pre"), p);

      expect(check.ok).toBe(false);
      if (!check.ok) {
        // The distinction an operator needs: not a defect.
        expect(check.reason).toContain("no recorded Pi session file");
        // machine-actionable: the step, the attempt, and the directory it derived
        expect(check.reason).toContain("for step diagnostician attempt 2");
        expect(check.reason).toContain(dir);
        expect(check.reason).toContain("before session files were recorded");
        expect(check.reason).toContain("XTRM-1291");
        expect(check.reason).toContain("failing closed");
        expect(check.reason).not.toContain("no transcript exists");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("no transcript at all is reported as a gap, with the directory it checked", async () => {
    const root = await mkdtemp(join(tmpdir(), "resume-precond-empty-"));
    try {
      const p = paths(root, "run-gap");
      const check = resumePrecondition(intent(), runWithoutRecord("run-gap"), p);

      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.reason).toContain("no transcript exists in");
        expect(check.reason).toContain(piSessionDir(p, EXEC_ID));
        expect(check.reason).not.toContain("before session files were recorded");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("two transcripts for one attempt is a defect, and is named as one", async () => {
    const root = await mkdtemp(join(tmpdir(), "resume-precond-two-"));
    try {
      const p = paths(root, "run-two");
      const dir = piSessionDir(p, EXEC_ID);
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "a.jsonl"), "{}\n");
      await writeFile(join(dir, "b.jsonl"), "{}\n");

      const check = resumePrecondition(intent(), runWithoutRecord("run-two"), p);

      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.reason).toContain("2 transcripts exist in");
        expect(check.reason).toContain("which is a defect");
        // Option (b): never pick one of them.
        expect(check.ok).toBe(false);
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("an unreadable transcript directory is its own case, not an empty one", async () => {
    const root = await mkdtemp(join(tmpdir(), "resume-precond-unreadable-"));
    try {
      const p = paths(root, "run-unreadable");
      const dir = piSessionDir(p, EXEC_ID);
      // A regular file where the directory belongs makes readdirSync throw
      // ENOTDIR deterministically, unlike a permission error under root.
      await mkdir(p.piAgentDir, { recursive: true });
      await writeFile(dir, "not a directory\n");

      const check = resumePrecondition(intent(), runWithoutRecord("run-unreadable"), p);

      expect(check.ok).toBe(false);
      if (!check.ok) {
        expect(check.reason).toContain("could not read " + dir);
        expect(check.reason).toContain("ENOTDIR");
        // The attempt-gap diagnosis would be a lie: nothing was observed.
        expect(check.reason).not.toContain("no transcript exists");
        expect(check.reason).toContain("the declaration cannot be honoured; failing closed");
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  test("without a state directory the reason still fails closed, and claims no location", () => {
    const check = resumePrecondition(intent(), runWithoutRecord("run-nopaths"));
    expect(check.ok).toBe(false);
    if (!check.ok) {
      expect(check.reason).toContain("no recorded Pi session file");
      expect(check.reason).toContain("for step diagnostician attempt 2");
      expect(check.reason).not.toContain("no transcript exists in");
      expect(check.reason).not.toContain("undefined");
    }
  });
});

describe("resume precondition: one wording, three places", () => {
  test("the operator note quotes every runtime sentence exactly", async () => {
    const root = await mkdtemp(join(tmpdir(), "resume-precond-doc-"));
    try {
      const p = paths(root, "run-doc");
      const dir = piSessionDir(p, EXEC_ID);
      const note = (await readFile(join(import.meta.dir, "..", "scripts", "crash-resume.md"), "utf8")).replace(
        /\s+/g,
        " ",
      );

      // Markdown reflows at its own width, so compare on flattened whitespace:
      // the wording is what must match, not the line breaks around it. Each
      // live reason is re-quoted the way the note writes it (placeholders for
      // the step/attempt/directory/code that vary), so the WHOLE sentence is
      // pinned in both places. Drifting a single phrase in either the code or
      // the note fails here.
      const quote = (reason: string, code?: string): string => {
        let quoted = reason
          .replace("for step diagnostician attempt 2", "for step <step_id> attempt <N>")
          .replaceAll(dir, "<state-dir>/<chain-run-id>/pi-agent/<execution-id>/")
          // The defect branch counts the transcripts; the note writes it as <n>.
          .replace(/\b\d+(?= transcripts exist in)/, "<n>");
        if (code) quoted = quoted.replaceAll(`(${code})`, "(<code>)");
        return quoted;
      };
      const reasonOf = (check: ReturnType<typeof resumePrecondition>): string => {
        if (check.ok) throw new Error("expected a fail-closed check");
        return check.reason;
      };
      const pinned: Array<{ case: string; quoted: string }> = [];

      // 1. upgrade boundary: one transcript, no recorded file
      await mkdir(dir, { recursive: true });
      await writeFile(join(dir, "2026-01-01T00-00-00-000Z_abc.jsonl"), "{}\n");
      pinned.push({ case: "pre-upgrade", quoted: quote(reasonOf(resumePrecondition(intent(), runWithoutRecord("run-doc"), p))) });

      // 2. defect: two transcripts for one attempt
      await writeFile(join(dir, "b.jsonl"), "{}\n");
      pinned.push({ case: "defect", quoted: quote(reasonOf(resumePrecondition(intent(), runWithoutRecord("run-doc"), p))) });

      // 3. gap: nothing on disk
      await rm(dir, { recursive: true, force: true });
      pinned.push({ case: "gap", quoted: quote(reasonOf(resumePrecondition(intent(), runWithoutRecord("run-doc"), p))) });

      // 4. unreadable: something that is not a readable directory
      await writeFile(dir, "not a directory\n");
      pinned.push({
        case: "unreadable",
        quoted: quote(reasonOf(resumePrecondition(intent(), runWithoutRecord("run-doc"), p)), "ENOTDIR"),
      });

      for (const { case: name, quoted } of pinned) {
        expect({ case: name, quoted: note.includes(quoted) }).toEqual({ case: name, quoted: true });
      }
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("resume precondition: why the operator note offers no hand-edit path", () => {
  test("editing the run-state mirror of a committed run is invisible to the next read", async () => {
    const root = await mkdtemp(join(tmpdir(), "resume-precond-mirror-"));
    try {
      const p = paths(root, "run-mirror");
      const c = chain();
      await saveRunState(p, initialRunState(c, "run-mirror"));

      // The procedure the note no longer recommends: write the field into the
      // mirror by hand.
      const mirror = JSON.parse(await readFile(p.runState, "utf8"));
      mirror.steps.diagnostician.last_pi_session_file = "/tmp/hand-recorded.jsonl";
      await writeFile(p.runState, JSON.stringify(mirror, null, 2) + "\n");

      // The record does not move, so the resume still fails closed. This is the
      // property that made the hand edit misleading: pin it, so restoring that
      // instruction to crash-resume.md requires deleting this test first.
      const loaded = await loadRunState(p);
      expect(loaded?.steps["diagnostician"]?.last_pi_session_file).toBeUndefined();
      const check = resumePrecondition(intent(), loaded!, p);
      expect(check.ok).toBe(false);
      if (!check.ok) expect(check.reason).toContain("no recorded Pi session file");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
