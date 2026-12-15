/**
 * Second, non-SRE chain acceptance (XTRM-1292, ADR-010 §7).
 *
 * The runtime was SRE-shaped by construction: the only way to obtain a runtime
 * `ResolvedChain` was `newResolvedChain()`, which hard-codes the SRE topology,
 * and the only chain definition under `data/` was the SRE one. Every earlier
 * slice could therefore pass while a second chain was impossible to run.
 *
 * This suite is the counter-proof. It uses `data/code-fix.chain.json`, whose
 * SHAPE differs from the SRE chain (roles, dependency graph, parallel verifiers,
 * a partial route to the executor, a cap of 1, on_exhausted=fail), and drives it
 * through the same generic layers the SRE chain uses:
 *
 *   1. the authored JSON parses, validates, compiles and freezes;
 *   2. `resolveRuntimeChain` derives every runtime position from the definition
 *      (class + declared edges), not from a step id or a role name;
 *   3. the real scheduler loop (`runToCompletion`) runs it end to end on a
 *      scratch git repository with a scripted activation executor, satisfies
 *      every step and closes PASS, and the run's report names the per-step
 *      evidence;
 *   4. breaking one step's declared result requirement makes the run BLOCK with
 *      its cause recorded — the failure is observable, not silent;
 *   5. the authored partial route, remediation bound and terminal arm route a
 *      PARTIAL verdict exactly as declared;
 *   6. `src/chain/reducer.ts`, `src/chain/scheduler.ts` and
 *      `src/agents/bridge.ts` are byte-identical to the PR base commit. This is
 *      the load-bearing assertion: if the second chain had to be made to work by
 *      editing a generic layer, this test fails.
 *
 * SCRIPTED WHERE A MODEL IS NOT NEEDED: the scheduler's dispatch is the seam a
 * host fills with a Pi AgentSession. Here a stub publishes the evidence each
 * step's AUTHORED requirement asks for (read from the resolved topology, not
 * hard-coded per step), so the chain genuinely runs its own declaration.
 */

import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InlineTopologySchema,
  JsonChainSourceSchema,
  normalizeJsonSource,
  validateInlineTopology,
  type ChainDefinition,
} from "../src/chain-contracts/index.ts";
import {
  approveChain,
  compileChain,
  verifyFreezeIntegrity,
} from "../src/chain-compiler/index.ts";
import { buildFixedSreTopology } from "../src/chain/topology.ts";
import { resolveRuntimeChain } from "../src/chain/resolve-runtime.ts";
import { initialRunState, reduceChain } from "../src/chain/reducer.ts";
import { runToCompletion } from "../src/chain/scheduler.ts";
import { initRunDir, loadRunState, paths, readEvidenceIndex, saveResolvedChain, saveRunState } from "../src/chain/store.ts";
import { publishEvidence } from "../src/evidence/index.ts";
import type { DispatchArgs, DispatchResult } from "../src/agents/bridge.ts";
import type {
  AuthoritativeInputs,
  ChainStep,
  EvidenceEnvelope,
  ResolvedChain,
  RunState,
} from "../src/chain/types.ts";
import { nowIso } from "../src/util/ids.ts";

const ROOT = join(import.meta.dir, "..");
const DATA_FILE = join(ROOT, "data", "code-fix.chain.json");
const CHAIN_RUN_ID = "run-code-fix";

const FINGERPRINT: ResolvedChain["fingerprint"] = {
  pi_package: { name: "pi", version: "0" },
  beads_version: "bd 0",
  experiment_source_dir: "/dev/null",
  experiment_source_dirty: false,
  baseline_specialists: [],
};

function source(): ReturnType<typeof JsonChainSourceSchema.parse> {
  return JsonChainSourceSchema.parse(JSON.parse(readFileSync(DATA_FILE, "utf-8")));
}

function definition(): ChainDefinition {
  return normalizeJsonSource(source());
}

function runtimeChain(): ResolvedChain {
  return resolveRuntimeChain({
    definition: definition(),
    root_bead_id: "bd-code-fix",
    binding: { model: "scripted/acceptance-model" },
    fingerprint: FINGERPRINT,
  });
}

/** The evidence kind(s) a step declares, in authored order. */
function declaredKinds(step: ChainStep): string[] {
  return step.result_requirements?.evidence_kinds ?? [];
}

// ---------------------------------------------------------------------------
// 1. The authored definition compiles and freezes through the generic pipeline
// ---------------------------------------------------------------------------

describe("code-fix: a second chain definition compiles", () => {
  test("parses, validates, compiles and freezes with generic machinery only", () => {
    const src = source();
    expect(validateInlineTopology(src.topology)).toEqual([]);

    const def = definition();
    const draft = compileChain(def);
    const approved = approveChain(draft);

    expect(approved.chain_id).toBe("code-fix");
    expect(approved.status).toBe("approved");
    expect(approved.frozen_topology.entry_step).toBe("intake");
    expect(() => verifyFreezeIntegrity(approved, def)).not.toThrow();
    // Determinism: the same authored bytes compile to the same structure.
    expect(compileChain(definition()).structure_fingerprint).toBe(draft.structure_fingerprint);
  });

  test("the authored topology is a valid inline topology on its own", () => {
    const topology = InlineTopologySchema.parse(
      JSON.parse(readFileSync(DATA_FILE, "utf-8")).topology,
    );
    expect(validateInlineTopology(topology)).toEqual([]);
  });

  test("the shape is genuinely different from the SRE chain, not a renamed copy", () => {
    const def = definition();
    const authored = def.topology.steps;
    const sre = buildFixedSreTopology();

    // No step id is shared with the SRE chain.
    const sreIds = new Set(sre.map((s) => s.step_id));
    expect(authored.filter((s) => sreIds.has(s.step_id))).toEqual([]);

    // No participant role is shared with the SRE chain.
    const sreRoles = new Set(sre.map((s) => s.role as string));
    const roles = authored.map((s) => s.specialist?.name as string);
    expect(roles.filter((r) => sreRoles.has(r))).toEqual([]);

    // The gate re-enters the EXECUTOR, with its own bound and terminal arm.
    const gate = authored.find((s) => s.class === "gate")!;
    expect(gate.remediation).toEqual({
      back_to: "implement",
      max_iterations: 1,
      modes: ["fresh"],
      on_exhausted: "fail",
    });
    // …and it declares a partial route, which the SRE chain does not.
    expect(gate.routes!.map((r) => r.verdict).sort()).toEqual(["fail", "partial", "pass"]);
    expect(sre.find((s) => s.class === "gate")!.routes!.map((r) => r.verdict)).not.toContain("partial");

    // Two parallel verifiers between the executor and the gate: a fan-out the
    // SRE chain only has at its entry, not before its gate.
    const verifiers = authored.filter((s) => s.depends_on.includes("implement"));
    expect(verifiers.map((s) => s.step_id).sort()).toEqual(["run-tests", "typecheck"]);
  });
});

// ---------------------------------------------------------------------------
// 2. Runtime positions are derived from the definition, never from SRE ids
// ---------------------------------------------------------------------------

describe("code-fix: runtime resolution is definition-driven", () => {
  test("entry, gate, close and fixer positions come from authored classes and edges", () => {
    const chain = runtimeChain();

    expect(chain.entry_step_id).toBe("intake");
    expect(chain.reviewer_step_id).toBe("review");
    expect(chain.close_step_id).toBe("ship");
    // The remediation target IS the fixer position; no "diagnostician" exists.
    expect(chain.diagnostician_step_id).toBe("implement");

    const gate = chain.topology.find((s) => s.step_id === chain.reviewer_step_id)!;
    expect(gate.class).toBe("gate");
    expect(gate.needs.sort()).toEqual(["run-tests", "typecheck"]);
    expect(gate.remediation!.back_to).toBe(chain.diagnostician_step_id);

    // Role identity is the bound specialist, so participant ids are chain-local.
    expect(chain.topology.map((s) => s.role)).toEqual([
      "code-coordinator",
      "code-fixer",
      "test-runner",
      "type-checker",
      "code-reviewer",
      "code-coordinator",
    ]);
  });

  test("a definition with no runnable gate position is refused, not guessed", () => {
    const base = definition();
    const withoutGate = {
      ...base,
      topology: { ...base.topology, steps: base.topology.steps.filter((s) => s.class !== "gate") },
    };
    expect(() =>
      resolveRuntimeChain({
        definition: withoutGate,
        root_bead_id: "bd",
        binding: { model: "scripted/model" },
        fingerprint: FINGERPRINT,
      }),
    ).toThrow(/expected exactly one gate position, found 0/);
  });
});

// ---------------------------------------------------------------------------
// 3. End-to-end run on a scratch target with a scripted executor
// ---------------------------------------------------------------------------

function makeQueue() {
  let tail: Promise<unknown> = Promise.resolve();
  return <T>(fn: () => Promise<T>): Promise<T> => {
    const next = tail.then(fn, fn);
    tail = next.catch(() => {});
    return next as Promise<T>;
  };
}

async function scratchRepo(): Promise<{ dir: string; repo: string }> {
  const dir = await mkdtemp(join(tmpdir(), "code-fix-acceptance-"));
  const repo = join(dir, "repo");
  await mkdir(repo, { recursive: true });
  await writeFile(join(repo, "README.md"), "# scratch target\n", "utf8");
  const git = (args: string[]) =>
    execFileSync("git", args, { cwd: repo, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git(["init", "-q"]);
  git([
    "-c",
    "user.email=chain-acceptance@test.invalid",
    "-c",
    "user.name=chain acceptance",
    "commit",
    "-q",
    "--allow-empty",
    "-m",
    "scratch base",
  ]);
  return { dir, repo };
}

interface RunOutcome {
  chain: ResolvedChain;
  run: RunState;
  facts: Array<{ kind: string; step_id?: string; detail: string }>;
  calls: Array<{ step_id: string; attempt: number }>;
  evidence: EvidenceEnvelope[];
  runDir: string;
  repo: string;
}

/**
 * Drive the REAL scheduler loop. `kindForStep` decides which evidence kind a
 * scripted attempt publishes, which is how the negative case breaks exactly one
 * step's declared requirement.
 */
async function runChain(args: {
  scratch: string;
  repo: string;
  verdict: "PASS" | "PARTIAL" | "FAIL";
  kindForStep?: (step: ChainStep, declared: string[]) => string;
}): Promise<RunOutcome> {
  const chain = runtimeChain();
  const p = paths(args.scratch, CHAIN_RUN_ID);
  await initRunDir(p);
  // A host records the resolved chain before it dispatches anything (cli/main.ts
  // does the same); the terminal report reads the run's own chain record for the
  // per-step roles.
  await saveResolvedChain(p, chain);
  await saveRunState(p, initialRunState(chain, CHAIN_RUN_ID));

  const facts: Array<{ kind: string; step_id?: string; detail: string }> = [];
  const calls: Array<{ step_id: string; attempt: number }> = [];
  const enqueue = makeQueue();

  const dispatch = (d: DispatchArgs): Promise<DispatchResult> =>
    enqueue(async () => {
      const step = chain.topology.find((s) => s.step_id === d.identity.step_id)!;
      calls.push({ step_id: step.step_id, attempt: d.identity.attempt });
      const declared = declaredKinds(step);
      const kind = args.kindForStep?.(step, declared) ?? declared[0] ?? "step.result";
      const summary =
        step.step_id === chain.reviewer_step_id
          ? `${args.verdict}: acceptance run`
          : `${step.step_id} produced ${kind}`;
      await publishEvidence({
        paths: d.paths,
        chainId: chain.chain_id,
        stepId: step.step_id,
        producerParticipantId: d.identity.participant_id,
        producerRole: d.identity.role,
        executionId: d.identity.execution_id,
        kind,
        summary,
        body: { step_id: step.step_id, kind, summary },
      });
      return {
        execution_id: d.identity.execution_id,
        pi_session_id: `pi-${step.step_id}-${d.identity.attempt}`,
        session_file: join(p.piAgentDir, "sessions", `${step.step_id}-${d.identity.attempt}.jsonl`),
        agent_end_ok: true,
        final_state_message_count: 1,
      };
    });

  await runToCompletion(
    {
      paths: p,
      chain,
      channelId: "ch-code-fix",
      targetRepo: args.repo,
      onFact: (f) => facts.push({ kind: f.kind, step_id: f.step_id, detail: f.detail }),
      dispatch,
    },
    "the login test fails intermittently; fix it",
  );

  return {
    chain,
    run: (await loadRunState(p))!,
    facts,
    calls,
    evidence: await readEvidenceIndex(p),
    runDir: p.root,
    repo: args.repo,
  };
}

describe("code-fix: the second chain runs end to end and closes on its own evidence", () => {
  test("every step satisfies, the run closes PASS, and the report names the per-step evidence", async () => {
    const { dir, repo } = await scratchRepo();
    try {
      const out = await runChain({ scratch: dir, repo, verdict: "PASS" });
      const { chain, run } = out;

      // Terminal, and terminal because the chain did the work.
      expect(run.status).toBe("closed_pass");
      expect(run.reviewer_verdict).toBe("PASS");

      // Every authored step reached `satisfied` in the real run state…
      for (const step of chain.topology) {
        expect({ step: step.step_id, status: run.steps[step.step_id]!.status }).toEqual({
          step: step.step_id,
          status: "satisfied",
        });
      }
      // …and each satisfaction was journalled as its own chain fact. The close
      // position reports through `chain.close` instead (it is the terminal act).
      for (const step of chain.topology) {
        const kind = step.step_id === chain.close_step_id ? "chain.close" : "step.satisfied";
        expect({ step: step.step_id, journalled: out.facts.some((f) => f.kind === kind) }).toEqual({
          step: step.step_id,
          journalled: true,
        });
      }

      // Per-step evidence exists, and its KIND is what the step declared.
      for (const step of chain.topology) {
        const produced = out.evidence.filter((e) => e.step_id === step.step_id);
        expect(produced.length).toBeGreaterThan(0);
        const kinds = produced.map((e) => e.kind);
        for (const declared of declaredKinds(step)) expect(kinds).toContain(declared);
      }

      // The run's own report-log names each step and its terminal state.
      const reportLog = JSON.parse(await readFile(join(out.runDir, "report-log.json"), "utf8"));
      expect(reportLog.terminal_state).toBe("closed");
      expect(reportLog.reviewer_verdict).toBe("PASS");
      expect(reportLog.steps.map((s: any) => s.step_id)).toEqual(chain.topology.map((s) => s.step_id));
      expect(reportLog.steps.every((s: any) => s.status === "satisfied")).toBe(true);
      expect(reportLog.evidence_index.length).toBe(chain.topology.length);

      // The terminal bundle written for the run carries the PER-STEP evidence:
      // a reader can see which evidence id satisfied which step.
      const bundleRoot = join(
        repo,
        ".xtrm/skills/infra/service-knowledge/services/sre-triage-runs",
      );
      const bundles = await readdir(bundleRoot);
      expect(bundles.length).toBe(1);
      const chainReport = JSON.parse(
        await readFile(join(bundleRoot, bundles[0]!, "chain-report.v1.json"), "utf8"),
      );
      // The bundle's own vocabulary labels a closed run "satisfied"
      // (finalize.ts TerminalState). It is an SRE-shaped consumer outside the
      // frozen generic layer — finding F3 in the PR body, not an edit here.
      expect(chainReport.terminal_state).toBe("satisfied");
      const withEvidence = chainReport.steps.filter((s: any) => s.evidence.length > 0);
      expect(withEvidence.length).toBe(chain.topology.length);
      expect(chainReport.steps.map((s: any) => s.role)).toEqual(chain.topology.map((s) => s.role));

      // Read-only git observation happened at step boundaries (ADR-010 §5): the
      // scratch repository's HEAD is the SHA every settled step observed.
      const observed = Object.values(run.steps).map((s) => s.last_git_observation);
      expect(observed.every((o) => o !== undefined)).toBe(true);
      const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd: repo, encoding: "utf8" }).trim();
      expect(new Set(observed.map((o) => o!.head_sha))).toEqual(new Set([head]));
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("breaking one step's declared result requirement blocks the run; the cause is recorded", async () => {
    const { dir, repo } = await scratchRepo();
    try {
      // The typecheck step still runs and still publishes evidence — but not the
      // kind its own declaration requires. Nothing may silently accept it.
      const out = await runChain({
        scratch: dir,
        repo,
        verdict: "PASS",
        kindForStep: (step, declared) =>
          step.step_id === "typecheck" ? "typecheck.report.missing" : (declared[0] ?? "step.result"),
      });

      // Not closed, and not silently successful.
      expect(out.run.status).toBe("blocked");
      expect(out.run.status.startsWith("closed_")).toBe(false);
      expect(out.run.close_reason).toBeUndefined();
      expect(out.facts.some((f) => f.kind === "chain.close")).toBe(false);

      // The unsatisfied step and the reason are both observable.
      expect(out.run.steps["typecheck"]!.status).toBe("produced_result");
      expect(out.run.steps["review"]!.status).not.toBe("satisfied");
      expect(
        out.facts.some(
          (f) =>
            f.kind === "escalation" &&
            /reducer produced no intents and chain not closed/.test(f.detail),
        ),
      ).toBe(true);

      const reportLog = JSON.parse(await readFile(join(out.runDir, "report-log.json"), "utf8"));
      expect(reportLog.terminal_state).toBe("blocked");
      expect(reportLog.steps.find((s: any) => s.step_id === "typecheck").status).toBe("produced_result");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }, 60_000);
});

// ---------------------------------------------------------------------------
// 4. Verdict routing is the authored declaration (partial route, cap, terminal arm)
// ---------------------------------------------------------------------------

const NO_CHANNEL = {
  last_message_id: 0,
  escalation_pending: false,
  system_done_seen: false,
} as unknown as AuthoritativeInputs["channel"];

function evidenceFor(chain: ResolvedChain, verdict: "PASS" | "PARTIAL" | "FAIL"): EvidenceEnvelope[] {
  return chain.topology.flatMap((step) =>
    declaredKinds(step).map((kind) => ({
      evidence_id: `ev-${step.step_id}-${kind}-${verdict}`,
      chain_id: chain.chain_id,
      producer_participant_id: `${chain.chain_id}::${step.role}`,
      producer_role: step.role,
      step_id: step.step_id,
      execution_id: `exec-${step.step_id}`,
      kind,
      summary: step.step_id === chain.reviewer_step_id ? `${verdict}: acceptance` : `${step.step_id} result`,
      schema_version: 1 as const,
      body_ref: `body-${step.step_id}.json`,
      created_at: nowIso(),
      scope_refs: [],
    })),
  );
}

function project(all: EvidenceEnvelope[]): AuthoritativeInputs["evidence"] {
  const by_step: Record<string, EvidenceEnvelope[]> = {};
  const by_kind: Record<string, EvidenceEnvelope[]> = {};
  for (const e of all) {
    (by_step[e.step_id] ??= []).push(e);
    (by_kind[e.kind] ??= []).push(e);
  }
  return { by_step, by_kind };
}

/** The run state in which everything before the gate has produced its result. */
function gatePending(chain: ResolvedChain, run = initialRunState(chain, "run-partial")): RunState {
  for (const step of chain.topology) {
    const st = run.steps[step.step_id]!;
    if (step.step_id === chain.reviewer_step_id) st.status = "produced_result";
    else if (step.step_id === chain.close_step_id) st.status = "waiting";
    else st.status = "satisfied";
  }
  return run;
}

describe("code-fix: the authored partial route and remediation bound decide", () => {
  test("PARTIAL routes to the executor once, then spends one fresh loop, then closes fail", () => {
    const chain = runtimeChain();
    const gateId = chain.reviewer_step_id;
    const fixerId = chain.diagnostician_step_id;
    const evidence = project(evidenceFor(chain, "PARTIAL"));

    // 1) The authored `partial` route fires: the EXECUTOR becomes ready and the
    //    gate holds until the executor produces satisfying evidence again.
    const first = reduceChain({
      chain,
      runState: gatePending(chain),
      evidence,
      channel: NO_CHANNEL,
      now: nowIso(),
    });
    expect(first.newRunState.partial_route_taken).toEqual([gateId]);
    expect(first.newRunState.pending_route_by_gate).toEqual({ [gateId]: fixerId });
    expect(first.newRunState.steps[fixerId]!.status).toBe("ready");
    expect(first.intents.map((i) => i.step_id)).toContain(fixerId);

    // 2) A second PARTIAL: the route is spent, the declared bound (1) buys one
    //    FRESH re-entry of the same participant.
    const second = reduceChain({
      chain,
      runState: gatePending(chain, first.newRunState),
      evidence,
      channel: NO_CHANNEL,
      now: nowIso(),
    });
    expect(second.newRunState.steps[fixerId]!.remediation_loops).toBe(1);
    expect(second.newRunState.status).not.toBe("escalated");
    const reentry = second.intents.find((i) => i.step_id === fixerId)!;
    expect(reentry.kind).toBe("dispatch"); // modes: ["fresh"]
    expect(reentry.payload).toEqual({ mode: "fresh", verdict: "partial", loop: 1 });

    // 3) A third PARTIAL: the bound is spent, and the authored terminal arm
    //    (on_exhausted=fail) decides — never an invented PASS.
    const third = reduceChain({
      chain,
      runState: gatePending(chain, second.newRunState),
      evidence,
      channel: NO_CHANNEL,
      now: nowIso(),
    });
    expect(third.newRunState.status).toBe("escalated");
    expect(third.newRunState.exhaustion_disposition).toBe("fail");
    expect(third.newRunState.steps[chain.close_step_id]!.status).toBe("ready");

    // The close then honours the terminal arm.
    const closeRun = third.newRunState;
    closeRun.steps[chain.close_step_id]!.status = "produced_result";
    const closed = reduceChain({
      chain,
      runState: closeRun,
      evidence: project([...evidenceFor(chain, "PARTIAL"), ...evidenceFor(chain, "FAIL").slice(-1)]),
      channel: NO_CHANNEL,
      now: nowIso(),
    });
    expect(closed.newRunState.status).toBe("closed_fail");
    expect(closed.newRunState.close_reason).toContain("exhaustion=fail");
  });
});

// ---------------------------------------------------------------------------
// 5. The generic layer is untouched by this chain
// ---------------------------------------------------------------------------
/** The modules a second chain must not need to edit (ADR-010 §7). */
const GENERIC_LAYER = ["src/chain/reducer.ts", "src/chain/scheduler.ts", "src/agents/bridge.ts"];

/**
 * The PR base: the merge base of this branch and the branch it targets. If no
 * base can be resolved the check FAILS — an unprovable immutability claim is not
 * a passing one.
 */
function prBaseCommit(): string {
  const failures: string[] = [];
  for (const ref of ["origin/main", "main", "origin/master", "master"]) {
    try {
      return execFileSync("git", ["merge-base", "HEAD", ref], {
        cwd: ROOT,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "ignore"],
      }).trim();
    } catch (e) {
      failures.push(`${ref}: ${String((e as Error).message).split("\n")[0]}`);
    }
  }
  throw new Error(
    `generic-layer immutability cannot be proven: no PR base commit resolved (${failures.join("; ")})`,
  );
}

describe("code-fix: the generic layer needed no edit", () => {
  test("reducer, scheduler and bridge are identical to the PR base", () => {
    const base = prBaseCommit();
    const diff = execFileSync("git", ["diff", "--stat", base, "--", ...GENERIC_LAYER], {
      cwd: ROOT,
      encoding: "utf8",
    });
    expect(diff.trim()).toBe("");
  });
});
