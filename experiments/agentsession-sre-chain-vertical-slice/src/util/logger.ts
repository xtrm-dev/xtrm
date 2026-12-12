/**
 * Render-time output for chain facts (ADR-010 §4).
 *
 * This module used to be the activity log's writer as well: every fact was appended to
 * `forensics/events.jsonl`, and a closed kind→label map re-rendered the storage vocabulary.
 * Neither survives. The record is the durable substrate (chain facts are entries in the
 * chain-run conversation, per-step activity is Pi's own entries), and this module only
 * prints: NDJSON for a machine reader, or one human line per fact. Truncation, if any,
 * belongs to a presentation surface — storage is never shortened here.
 */

import type { ChainFact } from "../chain/types.ts";

export interface Logger {
  fact(fact: ChainFact): Promise<void>;
  human(line: string): void;
  ndjson(fact: ChainFact): void;
}

export interface LoggerOptions {
  ndjsonMode: boolean;
  humanRender?: (fact: ChainFact) => string | null;
}

export function createLogger(opts: LoggerOptions): Logger {
  return {
    async fact(fact) {
      if (opts.ndjsonMode) {
        process.stdout.write(JSON.stringify(fact) + "\n");
      } else if (opts.humanRender) {
        const line = opts.humanRender(fact);
        if (line) process.stdout.write(line + "\n");
      }
    },
    human(line) {
      if (!opts.ndjsonMode) process.stdout.write(line + "\n");
    },
    ndjson(fact) {
      if (opts.ndjsonMode) process.stdout.write(JSON.stringify(fact) + "\n");
    },
  };
}

/**
 * One human line per chain fact. The kind is printed as the runtime names it: there is no
 * second label vocabulary to keep in step with the kind union.
 */
export function defaultRender(fact: ChainFact): string | null {
  const ts = fact.ts.slice(11, 19); // HH:MM:SS
  const chain = fact.chain_id.padEnd(20);
  const who = (fact.role ?? fact.participant_id ?? "runtime").padEnd(20);
  return `${ts}  ${chain}  ${who}  ${fact.kind.padEnd(26)}  ${fact.detail}`;
}
