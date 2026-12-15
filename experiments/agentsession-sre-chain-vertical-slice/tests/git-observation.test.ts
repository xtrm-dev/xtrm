/**
 * Read-only git observation at step boundaries (ADR-010 §5, XTRM-1290).
 *
 * The properties under test are the ones the decision fixes:
 *
 *   1. an observation is `{head_sha, branch, dirty, diffstat}` read from the
 *      real tree — a scratch repo with a known commit and a dirty file yields
 *      exactly that sha, that branch, dirty=true and the file in the diffstat;
 *   2. it runs as an argv array through the substrate execution environment:
 *      the timeout handed to `ExecutionEnv.exec` is in SECONDS (pi-durable
 *      multiplies by 1000), one whole observation shares a single budget, and
 *      the read-only verb guard refuses a mutating command before any process
 *      starts;
 *   3. a hanging or unobservable tree produces no observation within the bound
 *      instead of stalling a settlement or throwing;
 *   4. a run records ONE observation per settled step, records none for a step
 *      that never settled or for an unobservable target, and the terminal report
 *      carries both.
 */

import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  GIT_OBSERVE_COMMANDS,
  GIT_OBSERVE_TIMEOUT_S,
  isReadOnlyGitArgs,
  observeGit,
  parseDiffstat,
  runObservationGitCall,
} from "../src/chain/git-observe.ts";
import { createChainExecutionEnv, type ExecutionEnv } from "../src/chain/durable.ts";
import { initialRunState, reduceChain } from "../src/chain/reducer.ts";
import { runToCompletion } from "../src/chain/scheduler.ts";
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

async function scratchDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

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
  const dir = await scratchDir("chain-git-observe-");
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

// ---------------------------------------------------------------------------
// A stand-in environment: it speaks pi-durable's contract, where `timeout` is
// in SECONDS. It records every argv and kills a call that outlives its limit.
// ---------------------------------------------------------------------------

interface FakeCall {
  argv: readonly string[];
  timeoutSeconds: number;
}

interface FakeOutcome {
  stdout?: string;
  exitCode?: number;
  timedOut?: boolean;
}

function fakeEnv(
  behavior: (call: FakeCall) => Promise<FakeOutcome>,
): { env: ExecutionEnv; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const env = {
    async exec(command: readonly string[], options: any) {
      const argv = command as readonly string[];
      const timeoutSeconds = Number(options?.timeout);
      const call = { argv, timeoutSeconds };
      calls.push(call);
      const outcome = await behavior(call);
      if (outcome.timedOut) {
        return { ok: false, error: { code: "timeout", message: "command timed out" } };
      }
      if (outcome.stdout !== undefined) {
        options?.onOutput?.(outcome.stdout, undefined, { stream: "stdout" });
      }
      return { ok: true, value: { exitCode: outcome.exitCode ?? 0 } };
    },
  } as unknown as ExecutionEnv;
  return { env, calls };
}

const FAKE_HEAD = "c8e8977870d5d3ee7be7bb0da6f7b0f5f0f7a0b1";

/** What git would answer for the four allowlisted reads. */
function gitAnswer(argv: readonly string[]): FakeOutcome {
  const [, verb, ...rest] = argv;
  if (verb === "rev-parse" && rest[0] === "HEAD") return { stdout: `${FAKE_HEAD}\n` };
  if (verb === "rev-parse") return { stdout: "main\n" };
  if (verb === "status") return { stdout: "" };
  if (verb === "diff") {
    return { stdout: " a.ts | 2 +-\n 1 file changed, 1 insertion(+), 1 deletion(-)\n" };
  }
  return { stdout: "" };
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
    const dir = await scratchDir("chain-git-observe-nogit-");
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

describe("the observation is argv-only, read-only and bounded", () => {
  test("the timeout handed to exec is in SECONDS, within one shared budget", async () => {
    const { env, calls } = fakeEnv(async (call) => gitAnswer(call.argv));
    const observation = await observeGit(env, { repo: "/repo" });

    expect(observation).not.toBeNull();
    expect(observation!.head_sha).toBe(FAKE_HEAD);
    expect(calls).toHaveLength(4);
    // The regression this catches: 10_000 (milliseconds) is read by pi-durable as
    // 10_000 seconds, i.e. ~2.8 hours, so a hung git stalls a settlement.
    expect(GIT_OBSERVE_TIMEOUT_S).toBe(10);
    expect(GIT_OBSERVE_TIMEOUT_S).toBeLessThan(60);
    for (const call of calls) {
      expect(call.timeoutSeconds).toBeGreaterThan(0);
      expect(call.timeoutSeconds).toBeLessThanOrEqual(GIT_OBSERVE_TIMEOUT_S);
    }
    // The first call gets essentially the whole budget; the rest get what is left
    // of it. This value is a computed remaining-seconds figure, so it is compared
    // as a range, never for equality: a single millisecond of clock ticks between
    // the deadline and the call makes it 9.999, and an exact assertion flakes.
    expect(calls[0]!.timeoutSeconds).toBeGreaterThan(GIT_OBSERVE_TIMEOUT_S * 0.99);
    expect(calls[0]!.timeoutSeconds).toBeLessThanOrEqual(GIT_OBSERVE_TIMEOUT_S);
    // Every call is an argv array whose program is git, never a shell string.
    expect(calls.every((c) => Array.isArray(c.argv) && c.argv[0] === "git")).toBe(true);
  });

  test("a git that hangs yields null inside the bound instead of throwing", async () => {
    const { env, calls } = fakeEnv(async (call) => {
      // Hang for exactly the limit the caller allowed, then report a timeout the
      // way pi-durable does (a non-ok Result, not a throw).
      await new Promise((resolve) => setTimeout(resolve, Math.max(1, call.timeoutSeconds * 1000)));
      return { timedOut: true };
    });

    const started = Date.now();
    const observation = await observeGit(env, { repo: "/repo", timeoutSeconds: 0.05 });
    const elapsed = Date.now() - started;

    expect(observation).toBeNull();
    expect(elapsed).toBeLessThan(1000);
    // It stopped at the first call: no settlement waits for four timeouts.
    expect(calls).toHaveLength(1);
    expect(calls[0]!.timeoutSeconds).toBeLessThanOrEqual(0.06);
  });

  test("the budget belongs to the whole observation, not to each of its calls", async () => {
    const { env, calls } = fakeEnv(async (call) => {
      const limitMs = call.timeoutSeconds * 1000;
      const workMs = 150;
      await new Promise((resolve) => setTimeout(resolve, Math.min(workMs, Math.max(limitMs, 1))));
      return workMs > limitMs ? { timedOut: true } : gitAnswer(call.argv);
    });

    const started = Date.now();
    const observation = await observeGit(env, { repo: "/repo", timeoutSeconds: 0.2 });
    const elapsed = Date.now() - started;

    // Four calls at the full 200ms each would take ~600ms and still succeed.
    expect(observation).toBeNull();
    expect(elapsed).toBeLessThan(450);
    expect(calls.length).toBeLessThan(4);
  });

  test("the read-only guard refuses a mutating verb before any process starts", async () => {
    const forbidden = [
      ["checkout", "--", "."],
      ["reset", "--hard"],
      ["clean", "-fdx"],
      ["stash"],
      ["commit", "-m", "x"],
      ["merge", "main"],
      ["", "HEAD"],
    ];
    for (const argv of forbidden) {
      expect(isReadOnlyGitArgs(argv)).toBe(false);
    }
    for (const argv of GIT_OBSERVE_COMMANDS) {
      expect(isReadOnlyGitArgs(argv)).toBe(true);
    }

    const { env, calls } = fakeEnv(async () => ({ stdout: "" }));
    const refused = await runObservationGitCall(env, ["checkout", "--", "."], "/repo", 1);
    expect(refused.ok).toBe(false);
    // The guard, not the environment, stopped it: nothing was spawned.
    expect(calls).toHaveLength(0);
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

interface DrivenRun {
  run: NonNullable<Awaited<ReturnType<typeof loadRunState>>>;
  facts: RuntimeFact[];
  prompts: Array<{ step: string; prompt: string }>;
  report: ReportLog;
}

/**
 * Drive the real scheduler loop against `targetRepo` with a stub activation
 * executor. `onStep` may touch the target tree before the step publishes, so a
 * test can prove the observation is taken at that step's own boundary.
 */
async function driveRun(args: {
  targetRepo: string;
  workDir: string;
  runId: string;
  onStep?: (step: string) => Promise<void>;
  reduce?: typeof reduceChain;
}): Promise<DrivenRun> {
  const c = chain();
  const p = paths(args.workDir, args.runId);
  await initRunDir(p);
  await saveRunState(p, initialRunState(c, args.runId));

  const facts: RuntimeFact[] = [];
  const prompts: Array<{ step: string; prompt: string }> = [];
  const enqueue = makeQueue();
  const dispatch = (a: DispatchArgs): Promise<DispatchResult> =>
    enqueue(async () => {
      const step = a.identity.step_id;
      prompts.push({ step, prompt: a.assignmentPrompt });
      await args.onStep?.(step);
      if (step === "coordinator-entry" || step === "coordinator-close") {
        await publish(a, "coordinator.decision", "decision");
      } else if (step === "explorer") {
        await publish(a, "topology.map", "map");
      } else if (step === "observability") {
        await publish(a, "observability.snapshot", "snapshot");
      } else if (step === "diagnostician") {
        await publish(a, "diagnostician.report", "report");
      } else if (step === "reviewer") {
        // FAIL is a terminal verdict: the run stops escalating instead of
        // looping, so every step that can settle in this run does.
        await publish(a, "reviewer.verdict", "FAIL: missing evidence");
      }
      return {
        execution_id: a.identity.execution_id,
        pi_session_id: `pi-${step}`,
        session_file: `${args.workDir}/pi-agent/sessions/${step}.jsonl`,
        agent_end_ok: true,
        final_state_message_count: 1,
      };
    });

  await runToCompletion(
    {
      paths: p,
      chain: c,
      channelId: "ch-observe",
      targetRepo: args.targetRepo,
      onFact: (f) => facts.push(f),
      dispatch,
      reduce: args.reduce,
    },
    "incident brief",
  );

  const run = (await loadRunState(p))!;
  const report = JSON.parse(await readFile(join(p.root, "report-log.json"), "utf8")) as ReportLog;
  return { run, facts, prompts, report };
}

describe("the scheduler observes once per settled step at its boundary", () => {
  test("every settled step carries the tree at its own settlement; the report repeats it", async () => {
    const repo = await scratchRepo();
    const workDir = await scratchDir("chain-git-observe-run-");

    const { run, facts, prompts, report } = await driveRun({
      targetRepo: repo.dir,
      workDir,
      runId: "run-observe",
      onStep: async (step) => {
        // The step changes the tree it is being observed on: the explorer's own
        // observation must show the change, the entry step's must not.
        if (step === "explorer") {
          await writeFile(join(repo.dir, "notes.txt"), "one\ntwo\nthree\n", "utf8");
        }
      },
    });

    const settled = Object.values(run.steps).filter((s) => s.last_execution_id !== undefined);
    expect(settled.length).toBeGreaterThan(0);

    // ONE observation per settled step, and it names the real head.
    for (const step of settled) {
      expect(step.last_git_observation).toBeDefined();
      expect(step.last_git_observation!.head_sha).toBe(repo.sha);
      expect(step.last_git_observation!.branch).toBe(repo.branch);
    }
    // The entry step settled on a clean tree; the explorer settled on the tree it
    // had just dirtied. An observation cached once per run cannot show both.
    const entry = run.steps["coordinator-entry"]!.last_git_observation!;
    const explorer = run.steps["explorer"]!.last_git_observation!;
    expect(entry.dirty).toBe(false);
    expect(explorer.dirty).toBe(true);
    expect(explorer.diffstat.files).toEqual([repo.file]);

    // The step fact carries the same observation as evidence for a reader.
    const observed = facts.filter((f) => f.meta && (f.meta as any).git_observation);
    expect(observed.length).toBe(settled.length);

    // The observation is handed to the next step as evidence: the reviewer's
    // assignment names the tree the earlier steps left behind.
    const reviewerPrompt = prompts.find((p) => p.step === "reviewer")!.prompt;
    expect(reviewerPrompt).toContain("## Upstream git observations");
    expect(reviewerPrompt).toContain("from explorer: head=");
    // The entry step has no upstream observation to cite.
    const entryPrompt = prompts.find((p) => p.step === "coordinator-entry")!.prompt;
    expect(entryPrompt).toContain("(none recorded yet)");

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
  });

  test("a run whose target is not a git checkout settles with no observation and no failure", async () => {
    const target = await scratchDir("chain-git-observe-plain-");
    const workDir = await scratchDir("chain-git-observe-plain-run-");

    const { run, facts, report } = await driveRun({
      targetRepo: target,
      workDir,
      runId: "run-plain",
    });

    const settled = Object.values(run.steps).filter((s) => s.last_execution_id !== undefined);
    expect(settled.length).toBeGreaterThan(0);
    // Absence is recorded honestly: the step settled, git just had nothing to say.
    for (const step of settled) {
      expect(step.last_git_observation).toBeUndefined();
      expect(step.status).not.toBe("failed");
    }
    expect(report.git_observations).toEqual([]);
    expect(report.target_repo_sha).toBeNull();
    expect(report.steps.every((s) => s.git_observation === null)).toBe(true);
    // The absent observation never became a failure of the settlement itself.
    expect(facts.some((f) => /git|observation/i.test(f.detail) && f.kind === "step.failed")).toBe(false);
  });

  test("a run with no settled step reports no observation", async () => {
    const repo = await scratchRepo();
    const workDir = await scratchDir("chain-git-observe-none-");

    // Strip the intents: nothing is dispatched, so no step settles.
    const reduce = ((input: Parameters<typeof reduceChain>[0]) => ({
      ...reduceChain(input),
      intents: [],
    })) as typeof reduceChain;

    const { report } = await driveRun({
      targetRepo: repo.dir,
      workDir,
      runId: "run-none",
      reduce,
    });

    expect(report.git_observations).toEqual([]);
    expect(report.target_repo_sha).toBeNull();
    expect(report.steps.every((s) => s.git_observation === null)).toBe(true);
  });
});
