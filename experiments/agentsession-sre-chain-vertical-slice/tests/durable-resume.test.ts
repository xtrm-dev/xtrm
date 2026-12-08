/**
 * XTRM-1287 / ADR-010 §1 and §3: the run record is a durable substrate and
 * resume reads it instead of inferring it.
 *
 * The kill-and-resume case runs in two processes on purpose: a SIGKILL is the
 * only thing that proves the state survived because it was committed, not
 * because it was still in memory.
 */

import { spawn } from "node:child_process";
import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  appendEvidenceIndex,
  initRunDir,
  loadRunState,
  loadResolvedChain,
  paths,
  readEvidenceIndex,
  readIntents,
  readMessages,
  saveChainProgress,
  saveRunState,
} from "../src/chain/store.ts";
import { closeChainStorage, hostToken, openChainStorage, storagePath } from "../src/chain/durable.ts";
import { newResolvedChain } from "../src/chain/topology.ts";
import { initialRunState, reduceChain } from "../src/chain/reducer.ts";
import { projectEvidence } from "../src/evidence/index.ts";
import { appendMessage } from "../src/chain/store.ts";

const CHILD = path.join(import.meta.dir, "fixtures", "durable-kill-child.ts");

let stateDir: string;

beforeAll(async () => {
  stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "xtrm-durable-"));
});
afterAll(async () => {
  await closeChainStorage(stateDir);
  await fsp.rm(stateDir, { recursive: true, force: true });
});

function makeChain(chainId = "chain-sre-durable") {
  return newResolvedChain({
    chain_id: chainId,
    root_bead_id: "xtrm-durable",
    fingerprint: {
      pi_package: { name: "pi-coding-agent", version: "0.84.2" },
      beads_version: "1.2.2",
      experiment_source_dir: "experiments/agentsession-sre-chain-vertical-slice",
      experiment_source_dirty: false,
      baseline_specialists: [],
    },
  });
}

/** Run the child and wait for its READY line, then SIGKILL it. */
async function startAndKillChild(runId: string): Promise<string> {
  const child = spawn(process.execPath, ["run", CHILD, stateDir, runId], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const ready = new Promise<string>((resolve, reject) => {
    let out = "";
    let err = "";
    child.stdout.on("data", (b) => {
      out += String(b);
      const m = /READY (\S+) (.+)\n/.exec(out);
      if (m) resolve(m[1]!);
    });
    child.stderr.on("data", (b) => (err += String(b)));
    child.on("exit", (code) => {
      if (!out.includes("READY")) reject(new Error(`child exited ${code} before READY: ${err}`));
    });
  });
  const stepId = await ready;
  child.kill("SIGKILL");
  await new Promise<void>((resolve) => child.on("exit", () => resolve()));
  return stepId;
}

describe("durable substrate — storage-level resume", () => {
  test("a run killed mid-step resumes at the interrupted step, losing no committed settlement", async () => {
    const runId = "run-kill-resume";
    const interruptedStep = await startAndKillChild(runId);

    const p = paths(stateDir, runId);

    // The killed process is gone; this process now owns the run's storage.
    const chain = await loadResolvedChain(p);
    expect(chain?.chain_id).toBe("chain-sre-kill");

    // Everything committed before the kill is readable.
    const evidence = await readEvidenceIndex(p);
    expect(evidence.map((e) => e.kind)).toContain("topology.map");

    const recovered = await loadRunState(p);
    expect(recovered).not.toBeNull();

    // The interrupted attempt is a failed attempt (ADR-010 §3): the step is
    // retried at the NEXT attempt number, and the reason is recorded.
    const interrupted = recovered!.steps[interruptedStep]!;
    expect(interrupted.status).toBe("ready");
    expect(interrupted.attempts).toBe(2);
    expect(interrupted.last_error).toContain("interrupted");

    // A step that had already settled is untouched: no re-dispatch, no lost
    // step.done, and its idempotency key stays processed.
    const settled = recovered!.steps["coordinator-entry"]!;
    expect(settled.status).toBe("satisfied");
    expect(settled.attempts).toBe(1);

    // The step whose evidence was published but not yet reconciled keeps its
    // evidence: it is not reset, not re-dispatched, and not lost.
    expect(recovered!.steps.explorer!.status).toBe("produced_result");
    expect(recovered!.processed_intent_keys).toContain(
      `chain-sre-kill/step:${interruptedStep}/attempt:1/dispatch`,
    );
  });

  test("the reducer continues from the recovered state: it re-dispatches only the interrupted step", async () => {
    const runId = "run-kill-resume";
    const p = paths(stateDir, runId);
    const recovered = (await loadRunState(p))!;
    const chain = (await loadResolvedChain(p))!;
    const evidence = await projectEvidence(p);

    const { intents, newRunState } = reduceChain({
      chain,
      runState: recovered,
      evidence,
      channel: { last_message_id: 0, escalation_pending: false, system_done_seen: false },
      now: new Date().toISOString(),
    });

    const dispatched = intents.filter((i) => i.kind === "dispatch").map((i) => i.step_id);
    // The interrupted step is retried at attempt 2; nothing already settled is
    // dispatched again, and the explorer (whose evidence is published) is
    // promoted from evidence rather than re-dispatched.
    expect(dispatched).toEqual(["observability"]);
    expect(intents.find((i) => i.step_id === "observability")!.attempt).toBe(2);
    expect(dispatched).not.toContain("coordinator-entry");
    expect(dispatched).not.toContain("explorer");
    // Stored as produced_result; the reducer promotes it from its evidence in
    // this same iteration, which is why it is not dispatched again.
    expect(recovered.steps.explorer!.status).toBe("produced_result");
    expect(newRunState.steps.explorer!.status).toBe("satisfied");

    // The intent the killed process committed: still exactly one, not replayed.
    const intentsOnDisk = await readIntents(p);
    expect(intentsOnDisk.filter((i) => i.kind === "dispatch")).toHaveLength(1);
  });

  test("recovery is idempotent: a second read changes nothing and does not bump attempts", async () => {
    const runId = "run-kill-resume";
    const p = paths(stateDir, runId);
    const first = await loadRunState(p);
    const second = await loadRunState(p);
    expect(second!.steps[Object.keys(first!.steps)[0]!]!.attempts).toBe(
      first!.steps[Object.keys(first!.steps)[0]!]!.attempts,
    );
    expect(second!.steps["coordinator-entry"]!.status).toBe("satisfied");
  });

  test("the substrate is the record: deleting the mirror files does not lose the run", async () => {
    const runId = "run-mirror-loss";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("chain-sre-mirror");
    const run = initialRunState(chain, runId);
    run.steps["coordinator-entry"]!.status = "satisfied";
    await saveRunState(p, run);
    await saveChainProgress(p, { chain_run_id: runId, status: "running" });
    await appendEvidenceIndex(p, {
      evidence_id: "ev-a",
      step_id: "explorer",
      kind: "topology.map",
    } as any);

    // A reader that only knows the old layout would now see nothing.
    await fsp.rm(p.runState, { force: true });
    await fsp.rm(p.evidenceIndex, { force: true });
    await fsp.rm(p.chainProgress, { force: true });

    const reloaded = await loadRunState(p);
    expect(reloaded).not.toBeNull();
    expect(reloaded!.steps["coordinator-entry"]!.status).toBe("satisfied");
    expect((await readEvidenceIndex(p)).map((e) => e.evidence_id)).toEqual(["ev-a"]);
  });

  test("concurrent appends all land: parallel publishers do not lose an entry", async () => {
    const runId = "run-concurrent";
    const p = paths(stateDir, runId);
    await initRunDir(p);

    await Promise.all(
      Array.from({ length: 24 }, (_, i) =>
        appendEvidenceIndex(p, { evidence_id: `ev-${i}`, step_id: `s${i % 4}`, kind: "k" } as any),
      ),
    );
    const index = await readEvidenceIndex(p);
    expect(index).toHaveLength(24);
    expect(new Set(index.map((e) => e.evidence_id)).size).toBe(24);

    await Promise.all(
      Array.from({ length: 12 }, (_, i) =>
        appendMessage(p, { id: i + 1, kind: "work.turn", channel_id: "c" } as any),
      ),
    );
    expect(await readMessages(p)).toHaveLength(12);
  });

  test("run-state and the on-disk mirror agree, so existing tooling keeps reading", async () => {
    const runId = "run-mirror-agrees";
    const p = paths(stateDir, runId);
    await initRunDir(p);
    const chain = makeChain("chain-sre-mirror-agrees");
    const run = initialRunState(chain, runId);
    run.steps["explorer"]!.status = "satisfied";
    await saveRunState(p, run);

    const fromSubstrate = await loadRunState(p);
    const mirror = JSON.parse(await fsp.readFile(p.runState, "utf8"));
    expect(mirror.steps.explorer.status).toBe(fromSubstrate!.steps.explorer!.status);
    expect(mirror.chain_run_id).toBe(runId);
  });

  test("one storage per state directory, and it is a file, not a directory of state", async () => {
    expect(fs.existsSync(storagePath(stateDir))).toBe(true);
    // One Harness per state directory inside this process: the second open
    // must return the identical handle, not a second writer over one file.
    const first = await openChainStorage(stateDir);
    const second = await openChainStorage(stateDir);
    expect(second).toBe(first);
    expect(hostToken().length).toBeGreaterThan(4);
  });
});
