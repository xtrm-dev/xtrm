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
 *      verbs this module can run; none of them moves HEAD or the working tree.
 *   3. It is evidence. An observation may move progress and evidence; it never
 *      decides a transition (ADR-010 §5: the arbiter is governance, checks green
 *      plus a declared PASS). The reducer never reads it, and no timer triggers
 *      one — the scheduler observes after a step settles.
 */

import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { ExecutionEnv } from "./durable.ts";
import type { GitDiffstat, GitObservation } from "./types.ts";

/**
 * Bound on one git call. A locked index or a stalled mount must not stall a
 * settlement: a timed-out call produces no observation, which is a recorded
 * absence, not a hung scheduler.
 */
export const GIT_OBSERVE_TIMEOUT_MS = 10_000;

/** The program every observation runs. Arguments are passed, never parsed. */
const GIT_PROGRAM = "git";

/**
 * The complete set of git calls this module is allowed to make, each as the
 * arguments that follow `git`. Every entry is a read; the module has no code
 * path that could run any other verb.
 */
export const GIT_OBSERVE_COMMANDS = [
  ["rev-parse", "HEAD"],
  ["rev-parse", "--abbrev-ref", "HEAD"],
  ["status", "--porcelain=v2"],
  ["diff", "--stat"],
] as const;

const [HEAD_SHA, BRANCH, STATUS, DIFFSTAT] = GIT_OBSERVE_COMMANDS;

export interface GitObservationOptions {
  /** Absolute path of the repository to observe. */
  repo: string;
  /** Caller's context; the observation runs under it so an abort stops git too. */
  context?: Context;
  /** Clock seam for tests. */
  now?: () => string;
}

interface GitCall {
  ok: boolean;
  stdout: string;
}

/** One argv-array git call. Output is captured from the environment, not a pipe. */
async function git(
  env: ExecutionEnv,
  argv: readonly string[],
  options: GitObservationOptions,
): Promise<GitCall> {
  let stdout = "";
  const result = await env.exec(
    [GIT_PROGRAM, ...argv],
    {
      cwd: options.repo,
      timeout: GIT_OBSERVE_TIMEOUT_MS,
      onOutput: (text, _context, info) => {
        if (info.stream === "stdout") stdout += text;
      },
    },
    options.context ?? BACKGROUND_CONTEXT,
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
 * Observe the target repository once.
 *
 * Returns `null` when the tree cannot be observed — not a git checkout, git not
 * installed, a non-zero exit, or a timeout. A `null` is an honest absence: the
 * caller records no observation rather than a fabricated clean tree. This
 * function never throws and never mutates the repository.
 */
export async function observeGit(
  env: ExecutionEnv,
  options: GitObservationOptions,
): Promise<GitObservation | null> {
  try {
    const head = await git(env, HEAD_SHA, options);
    if (!head.ok) return null;
    const headSha = head.stdout.trim();
    if (headSha.length === 0) return null;

    const branch = await git(env, BRANCH, options);
    if (!branch.ok) return null;

    const status = await git(env, STATUS, options);
    if (!status.ok) return null;

    const diff = await git(env, DIFFSTAT, options);
    if (!diff.ok) return null;

    return {
      head_sha: headSha,
      // A detached HEAD has no branch name; git prints "HEAD" and that is kept
      // verbatim rather than invented into a branch.
      branch: branch.stdout.trim() || "HEAD",
      dirty: status.stdout.trim().length > 0,
      diffstat: parseDiffstat(diff.stdout),
      observed_at: (options.now ?? (() => new Date().toISOString()))(),
    };
  } catch {
    return null;
  }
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
