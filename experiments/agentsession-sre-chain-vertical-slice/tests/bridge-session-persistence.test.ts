/**
 * The REAL bridge session persistence, not a stub (delta review 6241263630,
 * finding 2: "the real resume anchor is untested").
 *
 * tests/scheduler-resume-e2e.test.ts proves the scheduler passes the recorded
 * file through; it fabricates `session_file` in its stub, so nothing exercised
 * `makeSessionManager` or `session.sessionManager.getSessionFile()`. A wrong
 * SessionManager call would only fail at runtime. This file drives the actual
 * SessionManager objects the bridge builds, against the real per-execution
 * `piSessionDir` layout that PR #567 introduced (ADR-010 §3):
 *
 *   1. a fresh attempt gets a session in its OWN execution directory, so two
 *      concurrently dispatched steps never write into one directory;
 *   2. the file is persisted under that directory and is readable afterwards;
 *   3. a resume attempt reopens the recorded file of the previous attempt —
 *      same session id, same file, and further turns append to it instead of
 *      starting a new transcript;
 *   4. a resume attempt whose recorded file is gone fails closed with the path
 *      in the message rather than silently starting a fresh session.
 */

import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { makeSessionManager, type DispatchArgs } from "../src/agents/bridge.ts";
import { initRunDir, paths, piSessionDir, type Paths } from "../src/chain/store.ts";
import type { ParticipantIdentity } from "../src/chain/types.ts";
import { executionId, participantId } from "../src/util/ids.ts";

const CHAIN_ID = "chain-bridge-persist";
const TARGET_REPO = "/tmp/chain-bridge-persist-target";

function identity(
  stepId: string,
  attempt: number,
  role: ParticipantIdentity["role"] = "sre-diagnostician",
): ParticipantIdentity {
  const pid = participantId(CHAIN_ID, role);
  return {
    chain_id: CHAIN_ID,
    step_id: stepId,
    step_bead_id: "",
    role,
    class: "step",
    participant_id: pid,
    execution_id: executionId(pid, attempt),
    attempt,
  };
}

function args(p: Paths, ident: ParticipantIdentity, resumePiSessionFile?: string): DispatchArgs {
  return {
    paths: p,
    channelId: "ch-bridge",
    identity: ident,
    model: "test/model",
    targetRepo: TARGET_REPO,
    assignmentPrompt: "test",
    ...(resumePiSessionFile ? { resumePiSessionFile } : {}),
    onFact: () => {},
  };
}

/** Write the turns the bridge writes: a user prompt and an assistant reply. */
function writeTurns(sm: ReturnType<typeof makeSessionManager>, text: string) {
  sm.appendMessage({ role: "user", content: [{ type: "text", text }] } as any);
  sm.appendMessage({ role: "assistant", content: [{ type: "text", text: `reply to ${text}` }] } as any);
}

function transcript(file: string): string {
  return readFileSync(file, "utf8");
}

describe("real bridge session persistence on the per-execution piSessionDir layout", () => {
  test("a fresh attempt persists into its own execution directory", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-persist-"));
    try {
      const p = paths(dir, "run-persist");
      await initRunDir(p);
      const ident1 = identity("diagnostician", 1);
      const ident2 = identity("explorer", 1, "explorer");

      const sm1 = makeSessionManager(args(p, ident1));
      const sm2 = makeSessionManager(args(p, ident2));
      writeTurns(sm1, "diagnostician attempt 1");
      writeTurns(sm2, "explorer attempt 1");

      const file1 = sm1.getSessionFile();
      const file2 = sm2.getSessionFile();
      expect(file1).toBeDefined();
      expect(file2).toBeDefined();

      // Both transcripts land in the execution directory piSessionDir names —
      // the anchor the scheduler records must be the file the bridge wrote.
      expect(file1!.startsWith(piSessionDir(p, ident1.execution_id))).toBe(true);
      expect(file2!.startsWith(piSessionDir(p, ident2.execution_id))).toBe(true);
      // Different participants never share a directory, and a transcript never
      // lands outside the directory piSessionDir names for its execution.
      expect(piSessionDir(p, ident1.execution_id)).not.toBe(piSessionDir(p, ident2.execution_id));
      expect(file1!.startsWith(piSessionDir(p, ident2.execution_id))).toBe(false);
      expect(file2!.startsWith(piSessionDir(p, ident1.execution_id))).toBe(false);

      expect(existsSync(file1!)).toBe(true);
      expect(existsSync(file2!)).toBe(true);
      expect(readdirSync(piSessionDir(p, ident1.execution_id))).toEqual([
        file1!.slice(piSessionDir(p, ident1.execution_id).length + 1),
      ]);
      expect(transcript(file1!)).toContain("diagnostician attempt 1");
      expect(transcript(file1!)).not.toContain("explorer attempt 1");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a resume attempt reopens the recorded file of the previous attempt", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-resume-"));
    try {
      const p = paths(dir, "run-resume");
      await initRunDir(p);

      const attempt1 = identity("diagnostician", 1);
      const sm1 = makeSessionManager(args(p, attempt1));
      writeTurns(sm1, "attempt 1 turn");
      const recordedFile = sm1.getSessionFile()!;
      const recordedSessionId = sm1.getSessionId();
      expect(existsSync(recordedFile)).toBe(true);

      // The scheduler reopens exactly this file on the resume arm, under the
      // NEW attempt's execution directory.
      const attempt2 = identity("diagnostician", 2);
      const sm2 = makeSessionManager(args(p, attempt2, recordedFile));
      expect(sm2.getSessionFile()).toBe(recordedFile);
      expect(sm2.getSessionId()).toBe(recordedSessionId);

      // A resumed turn continues the SAME transcript rather than starting one.
      writeTurns(sm2, "attempt 2 turn");
      const content = transcript(recordedFile);
      expect(content).toContain("attempt 1 turn");
      expect(content).toContain("attempt 2 turn");
      // No second transcript appeared anywhere in the run's pi-agent tree.
      expect(readdirSync(piSessionDir(p, attempt2.execution_id))).toEqual([]);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a fresh attempt after an earlier one gets a NEW session, not the old one", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-fresh-"));
    try {
      const p = paths(dir, "run-fresh");
      await initRunDir(p);

      const attempt1 = identity("diagnostician", 1);
      const sm1 = makeSessionManager(args(p, attempt1));
      writeTurns(sm1, "attempt 1 turn");
      const file1 = sm1.getSessionFile()!;

      const attempt3 = identity("diagnostician", 3);
      const sm3 = makeSessionManager(args(p, attempt3));
      writeTurns(sm3, "attempt 3 turn");
      const file3 = sm3.getSessionFile()!;

      expect(file3).not.toBe(file1);
      expect(transcript(file3)).toContain("attempt 3 turn");
      expect(transcript(file3)).not.toContain("attempt 1 turn");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a resume whose recorded file is missing fails closed with the path", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bridge-missing-"));
    try {
      const p = paths(dir, "run-missing");
      await initRunDir(p);
      const missing = join(piSessionDir(p, identity("diagnostician", 2).execution_id), "gone.jsonl");

      expect(() => makeSessionManager(args(p, identity("diagnostician", 2), missing))).toThrow(
        new RegExp(`resume requested but the recorded Pi session file is missing: ${missing}`),
      );
      // It did not silently start a fresh session in its place.
      expect(existsSync(missing)).toBe(false);
      expect(existsSync(piSessionDir(p, identity("diagnostician", 2).execution_id))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
