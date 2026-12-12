/**
 * Read-only git observation at step boundaries (ADR-010 §5, XTRM-1290).
 *
 * The properties under test are the ones the decision fixes:
 *
 *   1. an observation is `{head_sha, branch, dirty, diffstat}` read from the
 *      real tree — a scratch repo with a known commit and a dirty file yields
 *      exactly that sha, that branch, dirty=true and the file in the diffstat;
 *   2. it runs as an argv array through the substrate execution environment:
 *      no module under `src/` imports `node:child_process` and the module's git
 *      verb allowlist contains no mutating command;
 *   3. an unobservable tree records no observation instead of failing or
 *      inventing a clean one;
 *   4. a run records ONE observation per settled step, records none for a step
 *      that never settled, and the terminal report carries both.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GIT_OBSERVE_COMMANDS,
  observeGit,
  parseDiffstat,
} from "../src/chain/git-observe.ts";
import { createChainExecutionEnv } from "../src/chain/durable.ts";
import { initialRunState, reduceChain } from "../src/chain/reducer.ts";
import { routeIntents, runToCompletion } from "../src/chain/scheduler.ts";
import { initRunDir, loadRunState, paths, saveRunState } from "../src/chain/store.ts";
import { newResolvedChain } from "../src/chain/topology.ts";
import { publishEvidence } from "../src/evidence/index.ts";
import type { DispatchArgs, DispatchResult } from "../src/agents/bridge.ts";
import type { EvidenceEnvelope, ResolvedChain, RuntimeFact } from "../src/chain/types.ts";

const scratchDirs: string[] = [];

afterEach(async () => {
  while (scratchDirs.length > 0) {
    const dir = scratchDirs.pop()!;
    await rm(dir, { recursive: true, force: true });
  }
});

async function gitIn(repo: string, args: string[]): Promise<string> {
  const proc = Bun.spawn(["git", "-C", repo, ...args], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  if (code !== 0) throw new Error(`git ${args.join(" ")} failed (${code}): ${stderr}`);
  return stdout.trim();
}

interface ScratchRepo {
  dir: string;
  sha: string;
  branch: string;
  file: string;
}

/** A real git checkout in /tmp: one commit, one tracked file. */
async function scratchRepo(): Promise<ScratchRepo> {
  const dir = await mkdtemp(join(tmpdir(), "chain-git-observe-"));
  scratchDirs.push(dir);
  await gitIn(dir, ["init", "--quiet"]);
  await gitIn(dir, ["config", "user.email", "chain-test@example.invalid"]);
  await gitIn(dir, ["config", "user.name", "chain test"]);
  await writeFile(join(dir, "notes.txt"), "one\n", "utf8");
  await gitIn(dir, ["add", "notes.txt"]);
  await gitIn(dir, ["commit", "--quiet", "-m", "initial"]);
  return {
    dir,
    sha: await gitIn(dir, ["rev-parse", "HEAD"]),
    branch: await gitIn(dir, ["rev-parse", "--abbrev-ref", "HEAD"]),
    file: "notes.txt",
  };
}

describe("observeGit reads the real tree through the execution environment", () => {
  test("a known commit and a dirty file yield that sha, that branch, dirty and the file", async () => {
    const repo = await scratchRepo();
    await writeFile(join(repo.dir, "notes.txt"), "one\ntwo\n", "utf8");

    const observation = await observeGit(createChainExecutionEnv(repo.dir), { repo: repo.dir });

    expect(observation).not.toBeNull();
    expect(observation!.head_sha).toBe(repo.sha);
    expect(observation!.head_sha).toBe(await gitIn(repo.dir, ["rev-parse", "HEAD"]));
    expect(observation!.branch).toBe(repo.branch);
    expect(observation!.dirty).toBe(true);
    expect(observation!.diffstat.files).toEqual([repo.file]);
    expect(observation!.diffstat.insertions).toBe(1);
    expect(observation!.diffstat.deletions).toBe(0);
    expect(Number.isNaN(Date.parse(observation!.observed_at))).toBe(false);
  });

  test("a clean checkout records dirty=false and an empty diffstat", async () => {
    const repo = await scratchRepo();
    const observation = await observeGit(createChainExecutionEnv(repo.dir), { repo: repo.dir });
    expect(observation!.head_sha).toBe(repo.sha);
    expect(observation!.dirty).toBe(false);
    expect(observation!.diffstat).toEqual({ files: [], insertions: 0, deletions: 0 });
  });

  test("an unobservable tree records no observation instead of inventing one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "chain-git-observe-nogit-"));
    scratchDirs.push(dir);
    await writeFile(join(dir, "loose.txt"), "not a repo\n", "utf8");
    await expect(observeGit(createChainExecutionEnv(dir), { repo: dir })).resolves.toBeNull();
  });

  test("an observation never changes the tree it observed", async () => {
    const repo = await scratchRepo();
    await writeFile(join(repo.dir, "notes.txt"), "one\ntwo\n", "utf8");
    const before = await gitIn(repo.dir, ["status", "--porcelain=v2"]);
    await observeGit(createChainExecutionEnv(repo.dir), { repo: repo.dir });
    await observeGit(createChainExecutionEnv(repo.dir), { repo: repo.dir });
    expect(await gitIn(repo.dir, ["status", "--porcelain=v2"])).toBe(before);
    expect(await gitIn(repo.dir, ["rev-parse", "HEAD"])).toBe(repo.sha);
  });
});

describe("the observation path is argv-only and read-only", () => {
  test("the git verb allowlist contains no mutating command", () => {
    const forbidden = new Set([
      "checkout",
      "reset",
      "clean",
      "stash",
      "commit",
      "add",
      "rm",
      "mv",
      "merge",
      "rebase",
      "push",
      "switch",
      "restore",
    ]);
    for (const argv of GIT_OBSERVE_COMMANDS) {
      expect(forbidden.has(argv[0])).toBe(false);
    }
    // Every entry is an argv array: no entry is a shell string.
    for (const argv of GIT_OBSERVE_COMMANDS) expect(Array.isArray(argv)).toBe(true);
  });

  test("no module in the chain runtime spawns a process directly", async () => {
    // Scope is the chain runtime, which is what ADR-010 §5 constrains. Three
    // files elsewhere under src/ already spawn subprocesses today
    // (src/adapters/beads.ts, src/identity/adapters/local-git-commit.ts,
    // src/tools/index.ts); they are outside XTRM-1290's SCOPE and are NOT
    // claimed clean by this test.
    const srcRoot = join(import.meta.dir, "..", "src", "chain");
    const offenders: string[] = [];
    const walk = async (dir: string): Promise<void> => {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        const full = join(dir, entry.name);
        if (entry.isDirectory()) {
          await walk(full);
          continue;
        }
        if (!entry.name.endsWith(".ts")) continue;
        if ((await readFile(full, "utf8")).includes("child_process")) offenders.push(full);
      }
    };
    await walk(srcRoot);
    expect(offenders).toEqual([]);
  });
});

describe("parseDiffstat", () => {
  test("names the files and reads the totals trailer", () => {
    const text = [
      " src/chain/scheduler.ts | 4 ++--",
      " src/chain/git-observe.ts | 2 ++",
      " 2 files changed, 4 insertions(+), 2 deletions(-)",
      "",
    ].join("\n");
    expect(parseDiffstat(text)).toEqual({
      files: ["src/chain/scheduler.ts", "src/chain/git-observe.ts"],
      insertions: 4,
      deletions: 2,
    });
  });

  test("empty output is an empty diffstat, not a parse error", () => {
    expect(parseDiffstat("")).toEqual({ files: [], insertions: 0, deletions: 0 });
  });
});

// ---------------------------------------------------------------------------
// Step boundaries: one observation per settled step, none for an unsettled one
// ---------------------------------------------------------------------------

const CHAIN_ID = "chain-git-observe-e2e";

function chain(): ResolvedChain {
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

function makeQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next as Promise<T>;
  };
}

function publish(args: DispatchArgs, kind: EvidenceEnvelope["kind"], summary: string) {
  return publishEvidence({
    paths: args.paths,
    chainId: CHAIN_ID,
    stepId: args.identity.step_id,
    producerParticipantId: args.identity.participant_id,
    producerRole: args.identity.role,
    executionId: args.identity.execution_id,
    kind,
    summary,
    body: { summary },
  });
}

interface ReportStep {
  step_id: string;
  status: string;
  git_observation: { head_sha: string; branch: string; dirty: boolean; diffstat: { files: string[] } } | null;
}

interface ReportLog {
  target_repo_sha: string | null;
  git_observations: Array<{ step_id: string; head_sha: string; dirty: boolean }>;
  steps: ReportStep[];
}

describe("the scheduler observes once per settled step at its boundary", () => {
  test("every settled step carries the tree at its own settlement; the report repeats it", async () => {
    const repo = await scratchRepo();
    const dir = await mkdtemp(join(tmpdir(), "chain-git-observe-run-"));
    scratchDirs.push(dir);
    try {
      const c = chain();
      const p = paths(dir, "run-observe");
      await initRunDir(p);
      await saveRunState(p, initialRunState(c, "run-observe"));

      const facts: RuntimeFact[] = [];
      const prompts: Array<{ step: string; prompt: string }> = [];
      const enqueue = makeQueue();
      const dispatch = (args: DispatchArgs): Promise<DispatchResult> =>
        enqueue(async () => {
          const step = args.identity.step_id;
          prompts.push({ step, prompt: args.assignmentPrompt });
          if (step === "coordinator-entry" || step === "coordinator-close") {
            await publish(args, "coordinator.decision", "decision");
          } else if (step === "explorer") {
            // The step changes the tree it is being observed on: the explorer's
            // own observation must show the change, the entry step's must not.
            await writeFile(join(repo.dir, "notes.txt"), "one\ntwo\nthree\n", "utf8");
            await publish(args, "topology.map", "map");
          } else if (step === "observability") {
            await publish(args, "observability.snapshot", "snapshot");
          } else if (step === "diagnostician") {
            await publish(args, "diagnostician.report", "report");
          } else if (step === "reviewer") {
            // FAIL is a terminal verdict: the run stops escalating instead of
            // looping, so every step that could settle in this run does.
            await publish(args, "reviewer.verdict", "FAIL: missing evidence");
          }
          return {
            execution_id: args.identity.execution_id,
            pi_session_id: `pi-${step}`,
            session_file: `${dir}/pi-agent/sessions/${step}.jsonl`,
            agent_end_ok: true,
            final_state_message_count: 1,
          };
        });

      await runToCompletion(
        { paths: p, chain: c, channelId: "ch-observe", targetRepo: repo.dir, onFact: (f) => facts.push(f), dispatch },
        "incident brief",
      );

      const run = (await loadRunState(p))!;
      const settled = Object.values(run.steps).filter((s) => s.last_execution_id !== undefined);
      expect(settled.length).toBeGreaterThan(0);

      // ONE observation per settled step, and it names the real head.
      for (const step of settled) {
        expect(step.last_git_observation).toBeDefined();
        expect(step.last_git_observation!.head_sha).toBe(repo.sha);
        expect(step.last_git_observation!.branch).toBe(repo.branch);
      }
      // The entry step settled on a clean tree; the explorer settled on the tree
      // it had just dirtied. An observation cached once per run cannot show both.
      const entry = run.steps["coordinator-entry"]!.last_git_observation!;
      const explorer = run.steps["explorer"]!.last_git_observation!;
      expect(entry.dirty).toBe(false);
      expect(explorer.dirty).toBe(true);
      expect(explorer.diffstat.files).toEqual([repo.file]);

      // The step fact carries the same observation as evidence for a reader.
      const observed = facts.filter((f) => f.meta && (f.meta as any).git_observation);
      expect(observed.length).toBe(settled.length);

      // The observation is handed to the next step as evidence: the reviewer's
      // assignment names the tree the diagnostician left behind.
      const reviewerPrompt = prompts.find((p) => p.step === "reviewer")!.prompt;
      expect(reviewerPrompt).toContain("## Upstream git observations");
      expect(reviewerPrompt).toContain("from explorer: head=");
      // The entry step has no upstream observation to cite.
      const entryPrompt = prompts.find((p) => p.step === "coordinator-entry")!.prompt;
      expect(entryPrompt).toContain("(none recorded yet)");

      const report = JSON.parse(await readFile(join(p.root, "report-log.json"), "utf8")) as ReportLog;
      expect(report.target_repo_sha).toBe(repo.sha);
      expect(report.git_observations.map((o) => o.step_id).sort()).toEqual(
        settled.map((s) => s.step_id).sort(),
      );
      for (const step of report.steps) {
        const settledState = run.steps[step.step_id]!;
        if (settledState.last_execution_id === undefined) {
          expect(step.git_observation).toBeNull();
        } else {
          expect(step.git_observation).not.toBeNull();
          expect(step.git_observation!.head_sha).toBe(repo.sha);
        }
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a run with no settled step reports no observation", async () => {
    const repo = await scratchRepo();
    const dir = await mkdtemp(join(tmpdir(), "chain-git-observe-none-"));
    scratchDirs.push(dir);
    try {
      const c = chain();
      const p = paths(dir, "run-none");
      await initRunDir(p);
      await saveRunState(p, initialRunState(c, "run-none"));

      // Strip the intents: nothing is dispatched, so no step settles.
      const reduce = ((input: Parameters<typeof reduceChain>[0]) => ({
        ...reduceChain(input),
        intents: [],
      })) as typeof reduceChain;

      await runToCompletion(
        {
          paths: p,
          chain: c,
          channelId: "ch-none",
          targetRepo: repo.dir,
          onFact: () => {},
          reduce,
        },
        "incident brief",
      );

      const report = JSON.parse(await readFile(join(p.root, "report-log.json"), "utf8")) as ReportLog;
      expect(report.git_observations).toEqual([]);
      expect(report.target_repo_sha).toBeNull();
      expect(report.steps.every((s) => s.git_observation === null)).toBe(true);
      // and the routing helper still separates intents the way it did
      expect(routeIntents([]).active).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
