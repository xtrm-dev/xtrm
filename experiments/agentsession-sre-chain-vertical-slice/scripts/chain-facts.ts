#!/usr/bin/env bun
/**
 * Print one chain run's chain facts, read from the durable store.
 *
 * This replaces reading `forensics/events.jsonl` (ADR-010 §4): chain facts are entries in
 * the chain-run conversation, and per-step activity is Pi's own entries in the attempt's
 * session file (`pi-agent/<execution-id>/`), which this script does not reinterpret.
 *
 *   bun run scripts/chain-facts.ts --state-dir <dir> --run <chain-run-id> [--json] [--follow]
 *
 * `--follow` prints facts as they appear, one poll per interval; it never rewrites or
 * shortens a fact. `--json` prints one envelope per line (what `inspect.sh` merges);
 * without it the same human line the CLI prints.
 */

import { readChainFacts, paths } from "../src/chain/store.ts";
import { defaultRender } from "../src/util/logger.ts";
import type { ChainFact } from "../src/chain/types.ts";

function flag(argv: string[], name: string): string | undefined {
  const index = argv.indexOf(name);
  if (index < 0) return undefined;
  const value = argv[index + 1];
  return value && !value.startsWith("--") ? value : undefined;
}

function has(argv: string[], name: string): boolean {
  return argv.includes(name);
}

const argv = process.argv.slice(2);
const stateDir = flag(argv, "--state-dir");
const run = flag(argv, "--run");
if (!stateDir || !run) {
  process.stderr.write("usage: chain-facts.ts --state-dir <dir> --run <chain-run-id> [--json] [--follow]\n");
  process.exit(2);
}
const json = has(argv, "--json");
const follow = has(argv, "--follow");
const intervalMs = Number(flag(argv, "--interval-ms") ?? 1000);

const p = paths(stateDir, run);

function lineOf(fact: ChainFact): string {
  return json ? JSON.stringify(fact) : (defaultRender(fact) ?? "");
}

async function once(): Promise<ChainFact[]> {
  try {
    return await readChainFacts(p);
  } catch (error) {
    process.stderr.write(`chain facts unreadable for ${run}: ${(error as Error)?.message ?? error}\n`);
    return [];
  }
}

const initial = await once();
for (const fact of initial) process.stdout.write(lineOf(fact) + "\n");
if (!follow) process.exit(0);

let seen = initial.length;
// A closed run's facts never change, but the conversation can grow while the host runs:
// print only what is new, and start over if the record was replaced (a shorter run).
for (;;) {
  await new Promise((resolve) => setTimeout(resolve, intervalMs));
  const facts = await once();
  if (facts.length < seen) seen = 0;
  for (const fact of facts.slice(seen)) process.stdout.write(lineOf(fact) + "\n");
  seen = Math.max(seen, facts.length);
}
