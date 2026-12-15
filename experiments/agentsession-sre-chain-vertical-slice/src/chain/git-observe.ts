/**
 * Read-only git observation at a step boundary (ADR-010 §5).
 *
 * One observation answers "what did the step actually change" for the step that
 * just settled and for every reader after it: the target repo's HEAD sha, its
 * branch, whether the working tree is dirty, and the diffstat naming the files.
 *
 * Three properties are load-bearing:
 *
 *   1. It runs through the substrate execution environment as an argv array
 *      (`env.exec([...])`), never through a shell and never by spawning a
 *      process directly, so an argument cannot be re-parsed and no shell
 *      metacharacter in a path can change the command.
 *   2. Every command is read-only. The allowlist below is the complete set of
 *      verbs this module can run, and it is enforced at the call site rather
 *      than restated in prose; none of them moves HEAD or the working tree.
 *   3. It is evidence. An observation may move progress and evidence; it never
 *      decides a transition (ADR-010 §5: the arbiter is governance, checks green
 *      plus a declared PASS). The reducer never reads it, and no timer triggers
 *      one — the scheduler observes after a step settles.
 */

import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "./durable.ts";
import type { GitDiffstat, GitObservation } from "./types.ts";

/**
 * Bound on one WHOLE observation, in seconds — not per call.
 *
 * The unit matters twice. `ExecutionEnv.exec` takes its `timeout` in SECONDS
 * (`@earendil-works/pi-durable` 1.8.0, `dist/env/node.js`: `resolveTimeoutMs`
 * multiplies by 1000 and rejects anything non-finite or ≤ 0), so a value named
 * in milliseconds would be read as hours. One settlement may run four calls, so
 * the budget is spread over all of them: a hung git costs one settlement at most
 * this bound, never four times it.
 */
export const GIT_OBSERVE_TIMEOUT_S = 10;

/** The program every observation runs. Arguments are passed, never parsed. */
const GIT_PROGRAM = "git";

/**
 * The complete set of git calls this module is allowed to make, each as the
 * arguments that follow `git`. Every entry is a read.
 */
export const GIT_OBSERVE_COMMANDS = [
  ["rev-parse", "HEAD"],
  ["rev-parse", "--abbrev-ref", "HEAD"],
  ["status", "--porcelain=v2"],
  ["diff", "--stat"],
] as const;

/**
 * The verbs an observation may run. Anything else is refused before the
 * environment sees it, so a future call added here without a read-only verb
 * fails closed instead of mutating the tree.
 */
const READ_ONLY_GIT_VERBS: ReadonlySet<string> = new Set(["rev-parse", "status", "diff"]);

/** Whether these git arguments (the argv after `git`) are an allowed read. */
export function isReadOnlyGitArgs(argv: readonly string[]): boolean {
  const verb = argv[0];
  return typeof verb === "string" && READ_ONLY_GIT_VERBS.has(verb);
}

const [HEAD_SHA, BRANCH, STATUS, DIFFSTAT] = GIT_OBSERVE_COMMANDS;

export interface GitObservationOptions {
  /** Absolute path of the repository to observe. */
  repo: string;
  /**
   * Whole-observation budget in SECONDS. Defaults to the named bound; a test
   * lowers it to exercise the deadline without waiting ten seconds.
   */
  timeoutSeconds?: number;
}

export interface GitCall {
  ok: boolean;
  stdout: string;
}

/**
 * The single exec path: one argv-array git call, whose output is captured from
 * the environment rather than a pipe. Exported so the read-only guard is
 * exercised exactly where it is enforced — a mutating verb returns not-ok and
 * no process is spawned.
 */
export async function runObservationGitCall(
  env: ExecutionEnv,
  argv: readonly string[],
  repo: string,
  timeoutSeconds: number,
): Promise<GitCall> {
  if (!isReadOnlyGitArgs(argv)) return { ok: false, stdout: "" };
  let stdout = "";
  const result = await env.exec(
    [GIT_PROGRAM, ...argv],
    {
      cwd: repo,
      // SECONDS. pi-durable multiplies this by 1000; see GIT_OBSERVE_TIMEOUT_S.
      timeout: timeoutSeconds,
      onOutput: (text, _context, info) => {
        if (info.stream === "stdout") stdout += text;
      },
    },
    BACKGROUND_CONTEXT,
  );
  if (!result.ok) return { ok: false, stdout };
  return { ok: result.value.exitCode === 0, stdout };
}

/**
 * Parse `git diff --stat` output into the files it names and the totals line.
 * A rename is kept as git prints it (`a => b`); no path is rewritten.
 */
export function parseDiffstat(text: string): GitDiffstat {
  const files: string[] = [];
  let insertions = 0;
  let deletions = 0;
  for (const raw of text.split("\n")) {
    const line = raw.trimEnd();
    if (line.trim().length === 0) continue;
    const trailer = /^\s*(\d+) files? changed(?:, (\d+) insertions?\(\+\))?(?:, (\d+) deletions?\(-\))?/.exec(
      line,
    );
    if (trailer) {
      insertions = Number(trailer[2] ?? 0);
      deletions = Number(trailer[3] ?? 0);
      continue;
    }
    const bar = line.indexOf(" | ");
    if (bar <= 0) continue;
    const name = line.slice(0, bar).trim();
    if (name.length === 0) continue;
    files.push(name.startsWith('"') && name.endsWith('"') ? name.slice(1, -1) : name);
  }
  return { files, insertions, deletions };
}

/**
 * Observe the target repository once, within one whole-observation budget.
 *
 * Returns `null` when the tree cannot be observed — not a git checkout, git not
 * installed, a non-zero exit, or a call that ran out of the shared budget. A
 * `null` is an honest absence: the caller records no observation rather than a
 * fabricated clean tree. This function never throws and never mutates the
 * repository.
 */
export async function observeGit(
  env: ExecutionEnv,
  options: GitObservationOptions,
): Promise<GitObservation | null> {
  // One deadline for all four calls: the budget is the observation's, not each
  // call's, so a hanging git cannot cost a settlement four times the bound.
  const deadline = Date.now() + (options.timeoutSeconds ?? GIT_OBSERVE_TIMEOUT_S) * 1000;
  const call = async (argv: readonly string[]): Promise<GitCall> => {
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return { ok: false, stdout: "" };
    try {
      return await runObservationGitCall(env, argv, options.repo, remainingMs / 1000);
    } catch {
      return { ok: false, stdout: "" };
    }
  };

  const head = await call(HEAD_SHA);
  if (!head.ok) return null;
  const headSha = head.stdout.trim();
  if (headSha.length === 0) return null;

  const branch = await call(BRANCH);
  if (!branch.ok) return null;

  const status = await call(STATUS);
  if (!status.ok) return null;

  const diff = await call(DIFFSTAT);
  if (!diff.ok) return null;

  return {
    head_sha: headSha,
    // A detached HEAD has no branch name; git prints "HEAD" and that is kept
    // verbatim rather than invented into a branch.
    branch: branch.stdout.trim() || "HEAD",
    dirty: status.stdout.trim().length > 0,
    diffstat: parseDiffstat(diff.stdout),
    observed_at: new Date().toISOString(),
  };
}

/** One-line rendering for a step's assignment prompt and a terminal report. */
export function describeGitObservation(observation: GitObservation): string {
  const { files, insertions, deletions } = observation.diffstat;
  return [
    `head=${observation.head_sha.slice(0, 12)}`,
    `branch=${observation.branch}`,
    `dirty=${observation.dirty}`,
    `files=${files.length}`,
    `+${insertions}/-${deletions}`,
  ].join(" ");
}
