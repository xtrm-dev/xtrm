// The chain read path (XTRM-1289, ADR-010 §4): one run rendered from the durable store.
//
// The fixture is a real store, not a directory of files pretending to be one: a run document in
// the `xtrm.chain.run` family and its facts as `xtrm.chain.fact` entries of the run conversation,
// written through pi-durable itself. If the address or the entry kind drifts, this test fails.
import { strict as assert } from "node:assert"
import { createHash } from "node:crypto"
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { mkdtemp, rm } from "node:fs/promises"
import * as os from "node:os"
import * as path from "node:path"
import { after, before, test } from "node:test"

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context"
import { Harness, createRegistry, defineDocFamily, defineEntry, type JsonObject } from "@earendil-works/pi-durable"
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node"

import {
  chainRun,
  chainRunSummary,
  chainStateDirs,
  chainStepTranscript,
  closeChainStores,
  listChainRunIds,
  listChainRuns,
} from "../server/chain.ts"

const RUN_ID = "run-read-test"
const CHAIN_ID = "chain-read-test"
const FACT = defineEntry<JsonObject>("xtrm.chain.fact")
const RUN_DOC = defineDocFamily<JsonObject, string>({
  kind: "xtrm.chain.run",
  version: 1,
  scope: "session",
  family: true,
  initial: (seed: string) => ({ chain_run_id: seed }) as JsonObject,
  checkpointWhen: () => true,
})
const noModels = new Proxy({}, { get: () => () => { throw new Error("no model surface") } })

let stateDir = ""
let sessionFile = ""
/** The store's files, as the read path must leave them. */
const database = () => path.join(stateDir, "chains.sqlite")
const digest = (file: string): string | null => {
  try {
    return createHash("sha256").update(readFileSync(file)).digest("hex")
  } catch {
    return null
  }
}

/** A Pi session file in the shape the parser reads: a name, a user turn and an assistant turn. */
function writeTranscript(file: string): void {
  const lines = [
    { type: "session_info", id: "e1", name: "chain step" },
    { type: "message", id: "e2", message: { role: "user", content: "explore the topology" } },
    { type: "message", id: "e3", message: { role: "assistant", content: [{ type: "text", text: "mapped 6 containers" }] } },
  ]
  writeFileSync(file, lines.map((line) => JSON.stringify(line)).join("\n") + "\n", "utf8")
}

before(async () => {
  stateDir = await mkdtemp(path.join(os.tmpdir(), "threads-chain-"))
  // The viewer reads the directories the operator configured; a request never widens them.
  process.env.THREADS_CHAIN_STATE_DIRS = stateDir
  // The run directory is only a candidate: what the run IS comes from the record. Deliberately
  // no mirror file here (no chain/resolved-chain.json), which is the mirror_error case.
  mkdirSync(path.join(stateDir, RUN_ID), { recursive: true })
  sessionFile = path.join(stateDir, RUN_ID, "pi-agent", "exec-1", "session.jsonl")
  mkdirSync(path.dirname(sessionFile), { recursive: true })
  writeTranscript(sessionFile)

  const harness = await Harness.open(
    await openNodeSqliteStorage(path.join(stateDir, "chains.sqlite")),
    { models: noModels as never, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )
  await harness.commit(async (tx) => {
    const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } })
    const facts: Array<Record<string, string>> = [
      { ts: "2026-12-12T00:00:01Z", chain_id: CHAIN_ID, role: "runtime", kind: "chain.ready", detail: "chain created" },
      { ts: "2026-12-12T00:00:02Z", chain_id: CHAIN_ID, role: "chain-coordinator", step_id: "explorer", kind: "step.start", detail: "dispatched attempt 1" },
      { ts: "2026-12-12T00:00:09Z", chain_id: CHAIN_ID, role: "explorer", step_id: "explorer", kind: "step.done", detail: "evidence published: topology mapped" },
    ]
    for (const fact of facts) {
      await tx.appendEntry(FACT, conversation.id, { data: fact })
    }
    const doc = await tx.doc(RUN_DOC, RUN_ID, RUN_ID)
    doc.run_task = { run_task_id: "1", run_conversation_id: String(conversation.id) }
    doc.resolved_chain = {
      chain_id: CHAIN_ID,
      topology: [
        { step_id: "coordinator-entry", role: "chain-coordinator" },
        { step_id: "explorer", role: "explorer" },
      ],
    }
    doc.run_state = {
      status: "closed_pass",
      reviewer_verdict: "PASS",
      close_reason: "reviewer PASS",
      started_at: "2026-12-12T00:00:00.000Z",
      steps: {
        "coordinator-entry": { status: "satisfied", attempts: 1 },
        explorer: { status: "satisfied", attempts: 1, last_execution_id: "exec-1", last_pi_session_file: sessionFile },
      },
    }
  }, BACKGROUND_CONTEXT)
  await harness.close(BACKGROUND_CONTEXT)
})

after(async () => {
  delete process.env.THREADS_CHAIN_STATE_DIRS
  await closeChainStores()
  await rm(stateDir, { recursive: true, force: true })
})

test("only a state directory holding a store is read, and THREADS_CHAIN_STATE_DIRS wins", () => {
  assert.deepEqual(chainStateDirs({ THREADS_CHAIN_STATE_DIRS: stateDir }), [stateDir])
  // A directory without chains.sqlite is not a store: it is skipped, not opened.
  assert.deepEqual(chainStateDirs({ THREADS_CHAIN_STATE_DIRS: path.join(stateDir, RUN_ID) }), [])
  assert.deepEqual(chainStateDirs(), [stateDir], "the configured directory is what the process reads")
})

test("a run is discovered from the record, with no mirror file to depend on", async () => {
  assert.equal(existsSync(path.join(stateDir, RUN_ID, "chain", "resolved-chain.json")), false)
  assert.deepEqual(await listChainRunIds(stateDir), [RUN_ID])
  const payload = await listChainRuns([stateDir])
  assert.equal(payload.runs.length, 1)
  const run = payload.runs[0]!
  assert.equal(run.chainRunId, RUN_ID)
  assert.equal(run.chainId, CHAIN_ID)
  assert.equal(run.status, "closed_pass")
  assert.equal(run.reviewerVerdict, "PASS")
  assert.deepEqual(
    run.steps.map((step) => [step.stepId, step.role, step.status, step.hasTranscript]),
    [
      ["coordinator-entry", "chain-coordinator", "satisfied", false],
      ["explorer", "explorer", "satisfied", true],
    ],
  )
})

test("the run's facts are the runtime's lines, in commit order", async () => {
  const payload = await chainRun(stateDir, RUN_ID)
  assert.ok(payload)
  assert.deepEqual(
    payload.facts.map((fact) => [fact.kind, fact.actor, fact.stepId, fact.text]),
    [
      ["chain.ready", "runtime", null, "chain created"],
      ["step.start", "chain-coordinator", "explorer", "dispatched attempt 1"],
      ["step.done", "explorer", "explorer", "evidence published: topology mapped"],
    ],
  )
  assert.equal(payload.facts[0]!.at, Date.parse("2026-12-12T00:00:01Z"))
})

// Review 6312588749, finding 1: the viewer must not write into an operator's state directory.
// pi-durable 1.8.0 cannot open a store read-only (its open always migrates), so the read path
// copies the files and reads the copy; these assertions fail if it ever opens the original.
test("reading a settled store creates no -shm or -wal beside it and changes nothing", async () => {
  // A settled store has no WAL: close the writer's leftovers, as a checkpointed run would.
  rmSync(`${database()}-wal`, { force: true })
  rmSync(`${database()}-shm`, { force: true })
  const before = digest(database())
  assert.ok(before)
  await chainRun(stateDir, RUN_ID)
  await chainStepTranscript(stateDir, RUN_ID, "explorer")
  assert.equal(digest(database()), before, "the database file changed")
  assert.equal(existsSync(`${database()}-wal`), false, "a -wal was created in the state dir")
  assert.equal(existsSync(`${database()}-shm`), false, "a -shm was created in the state dir")
})

test("reading beside a live writer leaves both files byte-identical", async () => {
  // A writer that stays open keeps the WAL: this is the case a polling viewer actually meets.
  const writer = await Harness.open(
    await openNodeSqliteStorage(database()),
    { models: noModels as never, registry: createRegistry() },
    BACKGROUND_CONTEXT,
  )
  let writerClosed = false
  try {
    await writer.commit(async (tx) => {
      const conversation = await tx.createConversation({ ownership: { kind: "ownerless" } })
      await tx.appendEntry(FACT, conversation.id, {
        data: { ts: "2026-12-12T00:00:10Z", chain_id: CHAIN_ID, role: "runtime", kind: "fact.warning", detail: "live writer" },
      })
    }, BACKGROUND_CONTEXT)
    // The writer's own -shm is expected here; what must not change is any of the three.
    const before = {
      db: digest(database()),
      wal: digest(`${database()}-wal`),
      shm: digest(`${database()}-shm`),
    }
    const payload = await chainRun(stateDir, RUN_ID)
    assert.ok(payload)
    assert.equal(digest(database()), before.db, "the database file changed while reading")
    assert.equal(digest(`${database()}-wal`), before.wal, "the WAL changed while reading")
    assert.equal(digest(`${database()}-shm`), before.shm, "the shared-memory file changed while reading")
  } finally {
    if (!writerClosed) await writer.close(BACKGROUND_CONTEXT)
    writerClosed = true
  }
})

test("a state directory this viewer does not read is refused before any store is opened", async () => {
  assert.equal(await chainRunSummary("/etc", RUN_ID), null)
  assert.equal(await chainRun("/etc", "passwd"), null)
  assert.equal(await chainStepTranscript("/etc", RUN_ID, "explorer"), null)
  assert.ok(existsSync(path.join("/etc", "passwd")))
})

test("an unknown run or step is absent, not invented", async () => {
  assert.equal(await chainRun(stateDir, "run-missing"), null)
  assert.equal(await chainStepTranscript(stateDir, RUN_ID, "observability"), null)
})

test("a step drill-down is the attempt's own Pi transcript, normalized", async () => {
  const payload = await chainStepTranscript(stateDir, RUN_ID, "explorer")
  assert.ok(payload)
  assert.equal(payload.step, "explorer")
  assert.equal(payload.sessionFile, sessionFile)
  assert.equal(payload.note, undefined)
  const kinds = payload.events.map((event) => event.kind)
  assert.ok(kinds.includes("user"), `no user entry in ${kinds.join(",")}`)
  assert.ok(kinds.includes("assistant"), `no assistant entry in ${kinds.join(",")}`)
  assert.ok(payload.events.some((event) => (event.summary ?? "").includes("mapped 6 containers")))
})

test("a step that never ran says so instead of showing an empty transcript as fact", async () => {
  writeTranscript(sessionFile)
  const payload = await chainStepTranscript(stateDir, RUN_ID, "coordinator-entry")
  assert.ok(payload)
  assert.deepEqual(payload.events, [])
  assert.match(payload.note ?? "", /no recorded transcript/)
})
