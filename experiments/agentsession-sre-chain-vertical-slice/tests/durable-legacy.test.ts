/**
 * XTRM-1287 review finding 1: a run directory created before the substrate
 * existed holds its evidence/messages/intents only in the JSONL mirrors. A read
 * must not invent an empty substrate document and then answer from it, because
 * that silently drops the legacy records (two sources of truth, the empty one
 * winning).
 */

import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import {
  adoptLegacyRun,
  appendMessage,
  initRunDir,
  loadRunState,
  loadResolvedChain,
  paths,
  readEvidenceIndex,
  readIntents,
  readMessages,
  saveRunState,
} from "../src/chain/store.ts";
import { closeChainStorage } from "../src/chain/durable.ts";
import { newResolvedChain } from "../src/chain/topology.ts";
import { initialRunState } from "../src/chain/reducer.ts";

let stateDir: string;

beforeAll(async () => {
  stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "xtrm-durable-legacy-"));
});
afterAll(async () => {
  await closeChainStorage(stateDir);
  await fsp.rm(stateDir, { recursive: true, force: true });
});

function makeChain(chainId: string) {
  return newResolvedChain({
    chain_id: chainId,
    root_bead_id: "xtrm-legacy",
    fingerprint: {
      pi_package: { name: "pi-coding-agent", version: "0.84.2" },
      beads_version: "1.2.2",
      experiment_source_dir: "experiments/agentsession-sre-chain-vertical-slice",
      experiment_source_dirty: false,
      baseline_specialists: [],
    },
  });
}

/** A run directory shaped the way the pre-substrate file store left it. */
async function writeLegacyRunDir(runId: string) {
  const p = paths(stateDir, runId);
  await initRunDir(p);
  const chain = makeChain("chain-sre-legacy");
  await fsp.writeFile(p.resolvedChain, JSON.stringify(chain, null, 2) + "\n");
  const run = initialRunState(chain, runId);
  run.steps["coordinator-entry"]!.status = "satisfied";
  await fsp.writeFile(p.runState, JSON.stringify(run, null, 2) + "\n");
  await fsp.writeFile(
    p.evidenceIndex,
    JSON.stringify({ evidence_id: "ev-legacy", step_id: "explorer", kind: "topology.map" }) + "\n",
  );
  await fsp.writeFile(
    p.messagesJsonl,
    JSON.stringify({ id: 1, kind: "work.turn", channel_id: "chain:legacy" }) + "\n",
  );
  await fsp.writeFile(
    p.intentsJsonl,
    JSON.stringify({ kind: "dispatch", step_id: "observability", attempt: 1, idempotency_key: "k" }) + "\n",
  );
  return p;
}

describe("durable substrate — a legacy run directory is adopted, not shadowed", () => {
  test("reading a legacy run does not create an empty document that shadows its mirrors", async () => {
    const p = await writeLegacyRunDir("run-legacy-read");

    expect(await readEvidenceIndex(p)).toHaveLength(1);
    expect(await readMessages(p)).toHaveLength(1);
    expect(await loadResolvedChain(p)).not.toBeNull();

    // A read path (loadRunState) must not commit an empty document: after it,
    // the legacy record is still the only record, so it is still readable.
    const state = await loadRunState(p);
    expect(state).not.toBeNull();
    expect(state!.steps["coordinator-entry"]!.status).toBe("satisfied");

    expect((await readEvidenceIndex(p)).map((e) => e.evidence_id)).toEqual(["ev-legacy"]);
    expect((await readMessages(p)).map((m) => m.id)).toEqual([1]);
  });

  test("the first write adopts the legacy records: nothing is lost when the mirror stops being read", async () => {
    const p = await writeLegacyRunDir("run-legacy-adopt");
    const state = (await loadRunState(p))!;

    // First substrate write for this run: this is the migration point.
    state.steps.explorer!.status = "satisfied";
    await saveRunState(p, state);

    // The legacy records are now part of the document, and stay readable after
    // the mirror files are gone (so the substrate is the record, losslessly).
    expect((await readEvidenceIndex(p)).map((e) => e.evidence_id)).toEqual(["ev-legacy"]);
    expect((await readMessages(p)).map((m) => m.id)).toEqual([1]);

    await fsp.rm(p.evidenceIndex, { force: true });
    await fsp.rm(p.messagesJsonl, { force: true });
    expect((await readEvidenceIndex(p)).map((e) => e.evidence_id)).toEqual(["ev-legacy"]);
    expect((await readMessages(p)).map((m) => m.id)).toEqual([1]);

    // A record appended after adoption lands next to the adopted ones.
    await appendMessage(p, { id: 2, kind: "work.turn", channel_id: "chain:legacy" } as any);
    expect((await readMessages(p)).map((m) => m.id)).toEqual([1, 2]);
  });

  test("adoption reads the mirrors before it commits, so a complete run is never rewritten", async () => {
    const p = await writeLegacyRunDir("run-legacy-idempotent");

    // Adopting twice moves nothing the second time: the record already holds
    // every slot and list, so no value is overwritten and the sequence number
    // does not advance.
    const first = await adoptLegacyRun(p);
    expect(first.sort()).toEqual(
      ["evidence_index", "intents", "messages", "resolved_chain", "run_state"].sort(),
    );
    const second = await adoptLegacyRun(p);
    // An empty return means the commit adopted nothing, so no value was
    // overwritten and the sequence number did not advance.
    expect(second).toEqual([]);
    expect((await readEvidenceIndex(p)).length).toBe(1);
    expect((await readMessages(p)).length).toBe(1);
    expect((await readIntents(p)).length).toBe(1);
  });
});
