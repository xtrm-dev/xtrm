/**
 * The record boundary the slice deletes (ADR-010 §4, XTRM-1289 review 6312588749).
 *
 * The bridges used to emit a second vocabulary — the `activation.*` renames of Pi's own
 * entries, each with a capped detail string. Deleting it is only durable if the suite fails
 * when it comes back, and `onFact: () => {}` in the session tests never looked at a kind.
 *
 * This test does not drive an AgentSession (that needs a model): it holds the bridges' own
 * emitters to the closed chain-fact vocabulary. A restored `activation.msg.end` fails both
 * assertions — the kind is not declared, and no `activation.` kind may exist at all.
 *
 * Both *shapes* of the reversion are covered, because the first attempt only caught one (review
 * 6312886119): a rewritten literal (`kind: "activation.msg.end"`) is caught by the kind scan, and
 * the emitters' real shape — `emitLive("activation.msg.end", detail)` passing `kind: kind as any`,
 * and the old finally-dump `"activation.msg." + role` — is caught only by the quoted-literal
 * scan, which does not care how the string reaches the fact.
 */
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { CHAIN_FACT_KINDS } from "../src/chain/types.ts";

const ROOT = join(import.meta.dir, "..");
const BRIDGES = ["src/agents/bridge.ts", "src/agents/specialist-bridge.ts"];
/** A quoted string that begins the deleted vocabulary, in either quote style. */
const ACTIVATION_LITERAL = /["']activation\./;

/** Every TypeScript source under `dir`, recursively. */
function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.isFile() && entry.name.endsWith(".ts") ? [full] : [];
  });
}

/** Every `kind: "..."` literal in a source file, in source order. */
function emittedKinds(source: string): string[] {
  return [...source.matchAll(/\bkind:\s*"([^"]+)"/g)].map((match) => match[1]!);
}

describe("a bridge emits only declared chain facts", () => {
  test("every kind literal in either bridge is in CHAIN_FACT_KINDS", () => {
    const declared = new Set<string>(CHAIN_FACT_KINDS);
    const unknown: string[] = [];
    for (const file of BRIDGES) {
      for (const kind of emittedKinds(readFileSync(join(ROOT, file), "utf8"))) {
        if (!declared.has(kind)) unknown.push(`${file}: ${kind}`);
      }
    }
    expect(unknown).toEqual([]);
  });

  test("no source file emits an activation.* fact, and the vocabulary has none", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(join(ROOT, "src"))) {
      for (const kind of emittedKinds(readFileSync(file, "utf8"))) {
        if (kind.startsWith("activation.")) offenders.push(`${file.slice(ROOT.length + 1)}: ${kind}`);
      }
    }
    expect(offenders).toEqual([]);
    expect(CHAIN_FACT_KINDS.filter((kind) => kind.startsWith("activation."))).toEqual([]);
  });

  // The reversion the review shipped: the emitter is restored as it was (`emitLive("activation.
  // msg.end", …)` with `kind: kind as any`), so no `kind: "<literal>"` exists to scan.
  test("no source file quotes an activation.* string at all", () => {
    const offenders: string[] = [];
    for (const file of sourceFiles(join(ROOT, "src"))) {
      readFileSync(file, "utf8")
        .split("\n")
        .forEach((line, index) => {
          if (ACTIVATION_LITERAL.test(line)) offenders.push(`${file.slice(ROOT.length + 1)}:${index + 1}`);
        });
    }
    expect(offenders).toEqual([]);
  });
});
