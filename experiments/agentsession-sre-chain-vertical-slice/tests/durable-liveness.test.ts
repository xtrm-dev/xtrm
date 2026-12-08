/**
 * XTRM-1287 review finding 2: recovery must PROVE the holder is gone.
 *
 * A different host token only says "not me". It does not say "dead". Before
 * this test existed, a second process reading the record settled the first
 * process's in-flight attempt and flipped a live, running step back to `ready`,
 * which is the original "both dispatch" defect wearing a recovery costume.
 */

import { spawn, type ChildProcess } from "node:child_process";
import * as fsp from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";

import { loadRunState, paths, readIntents } from "../src/chain/store.ts";
import { closeChainStorage } from "../src/chain/durable.ts";

const CHILD = path.join(import.meta.dir, "fixtures", "durable-kill-child.ts");

let stateDir: string;
const children: ChildProcess[] = [];

beforeAll(async () => {
  stateDir = await fsp.mkdtemp(path.join(os.tmpdir(), "xtrm-durable-live-"));
});

afterAll(async () => {
  for (const child of children) child.kill("SIGKILL");
  await closeChainStorage(stateDir);
  await fsp.rm(stateDir, { recursive: true, force: true });
});

/** Start the child and wait for READY, leaving it ALIVE. */
async function startLiveChild(runId: string): Promise<{ stepId: string; child: ChildProcess }> {
  const child = spawn(process.execPath, ["run", CHILD, stateDir, runId], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  children.push(child);
  const stepId = await new Promise<string>((resolve, reject) => {
    let out = "";
    let err = "";
    child.stdout!.on("data", (b) => {
      out += String(b);
      const m = /READY (\S+) (.+)\n/.exec(out);
      if (m) resolve(m[1]!);
    });
    child.stderr!.on("data", (b) => (err += String(b)));
    child.on("exit", (code) => {
      if (!out.includes("READY")) reject(new Error(`child exited ${code} before READY: ${err}`));
    });
  });
  return { stepId, child };
}

describe("durable substrate — recovery proves the holder is gone", () => {
  test("a live holder's in-flight attempt is NOT settled by another process", async () => {
    const runId = "run-live-holder";
    const { stepId, child } = await startLiveChild(runId);
    expect(child.exitCode).toBeNull();

    const p = paths(stateDir, runId);
    const observed = await loadRunState(p);
    expect(observed).not.toBeNull();

    // The other process is alive and mid-attempt: the step is still dispatched
    // at attempt 1, and nothing claims it was interrupted.
    const step = observed!.steps[stepId]!;
    expect(child.exitCode).toBeNull();
    expect(step.status).toBe("dispatched");
    expect(step.attempts).toBe(1);
    expect(step.last_error ?? "").not.toContain("interrupted");

    // Reading did not consume the intent the live holder is acting on.
    expect(await readIntents(p)).toHaveLength(1);

    child.kill("SIGKILL");
    await new Promise<void>((resolve) => child.on("exit", () => resolve()));
  });

  test("the same attempt IS settled once that holder is actually dead", async () => {
    const runId = "run-live-holder";
    const p = paths(stateDir, runId);
    // Same run, same attempt: only the liveness of the holder changed.
    const recovered = await loadRunState(p);
    const settled = recovered!.steps["observability"]!;
    expect(settled.status).toBe("ready");
    expect(settled.attempts).toBe(2);
    expect(settled.last_error).toContain("interrupted");
  });
});
