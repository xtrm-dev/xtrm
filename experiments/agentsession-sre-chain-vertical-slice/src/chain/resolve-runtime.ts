/**
 * Runtime-chain resolution: ChainDefinition → the `ResolvedChain` a host runs.
 *
 * Why this module exists (XTRM-1292, ADR-010 §7): the compiler produces an
 * authored, frozen definition (`xtrm.resolved-chain.v1`), and the scheduler
 * consumes the runtime topology in `./types.ts`. Until now the only bridge
 * between the two was `newResolvedChain()` in `./topology.ts`, which builds the
 * ONE hard-coded SRE shape. That made every chain an SRE chain at run time even
 * though the contracts layer could already describe any other shape.
 *
 * This resolver is chain-agnostic on purpose: every runtime position is derived
 * from the definition's own vocabulary (authored class, authored edges, the
 * gate's declared remediation) and never from a step id, a role name or a chain
 * name.
 *
 *   entry position   the definition's `topology.entry_step`
 *   gate position    the step whose authored class is "gate" (exactly one)
 *   close position   the coordinator-class step that is not the entry step
 *                    (exactly one) — the close phase of a coordinator
 *                    participant, mirroring the SRE chain's entry/close pair
 *   fixer position   the gate's declared `remediation.back_to`; a chain with no
 *                    remediation falls back to its single class-"step" step
 *
 * The runtime `ResolvedChain` in `./types.ts` still names two of these positions
 * `reviewer_step_id` and `diagnostician_step_id`. Those names are historical
 * (the SRE chain was the first and only chain) and are consumed by frozen
 * modules (the reducer, the scheduler's trusted context), so this module fills
 * them positionally: `reviewer_step_id` IS the gate, `diagnostician_step_id` IS
 * the fixer. Nothing in the runtime branches on those names.
 *
 * Role identity: a step's role is the specialist it binds at materialization
 * time (`specialist.name`). A deterministic executor binds no specialist, so its
 * role identity is its step id. Roles therefore belong to the chain, not to this
 * runtime; `ParticipantRole` admits any authored name.
 *
 * Deliberately NOT here: compilation, freeze verification, policy grants,
 * scheduling, evidence, or any IO. This is a pure mapping from an approved
 * authored form to the immutable topology a run executes.
 */

import type { ChainDefinition } from "../chain-contracts/index.ts";
import type { ChainStep, ParticipantRole, ResolvedChain } from "./types.ts";
import { nowIso } from "../util/ids.ts";

/**
 * Model binding applied to every step of the resolved chain.
 *
 * Per-step model/fallback_model are NOT authored-form fields: they are
 * materialization bindings (ADR-001 §2), so the host supplies them when it
 * materializes the chain for a run.
 */
export interface RuntimeChainBinding {
  /** provider/model-id every step dispatches to. */
  model: string;
  fallback_model?: string;
}

export interface RuntimeChainArgs {
  definition: ChainDefinition;
  /** Bead the run is anchored to. Provenance only, never a scheduler input. */
  root_bead_id: string;
  binding: RuntimeChainBinding;
  fingerprint: ResolvedChain["fingerprint"];
  /** Overrides `definition.metadata.name` (repeated runs of one definition). */
  chain_id?: string;
}

/** The definition does not describe a runnable runtime shape. */
export class RuntimeChainResolutionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeChainResolutionError";
  }
}

type DefinitionStep = ChainDefinition["topology"]["steps"][number];

function singlePosition(
  candidates: readonly DefinitionStep[],
  what: string,
  why: string,
): DefinitionStep {
  if (candidates.length === 1) return candidates[0]!;
  const named = candidates.map((s) => s.step_id).join(", ") || "none";
  throw new RuntimeChainResolutionError(
    `${why} — expected exactly one ${what} position, found ${candidates.length} (${named})`,
  );
}

/** The step's role identity: the bound specialist, else the step id. */
function roleOf(step: DefinitionStep): ParticipantRole {
  return step.specialist?.name ?? step.step_id;
}

function toChainStep(step: DefinitionStep, binding: RuntimeChainBinding): ChainStep {
  return {
    step_id: step.step_id,
    role: roleOf(step),
    class: step.class,
    needs: [...step.depends_on],
    model: binding.model,
    ...(binding.fallback_model !== undefined ? { fallback_model: binding.fallback_model } : {}),
    ...(step.routes.length > 0 ? { routes: step.routes.map((r) => ({ ...r })) } : {}),
    ...(step.remediation ? { remediation: { ...step.remediation } } : {}),
    ...(step.result_requirements ? { result_requirements: { ...step.result_requirements } } : {}),
  };
}

/**
 * Resolve the runtime chain for a definition.
 *
 * Throws `RuntimeChainResolutionError` when the definition cannot execute: no
 * unique gate, no unique close position, or no resolvable fixer position. Those
 * are shape problems in the authored definition, not runtime failures, so the
 * host must refuse the run rather than start one that can never close.
 */
export function resolveRuntimeChain(args: RuntimeChainArgs): ResolvedChain {
  const authored = args.definition.topology;
  if (authored.steps.length === 0) {
    throw new RuntimeChainResolutionError(
      "definition has no steps — nothing to run",
    );
  }

  const entryStep = authored.steps.find((s) => s.step_id === authored.entry_step);
  if (!entryStep) {
    throw new RuntimeChainResolutionError(
      `entry_step ${authored.entry_step} is not a step in this topology`,
    );
  }

  // The reducer routes exactly one gate position: a verdict is evidence, and the
  // routing decision needs to know whose verdict it is. A second gate would make
  // that position ambiguous, so it is refused here instead of guessed later.
  const gate = singlePosition(
    authored.steps.filter((s) => s.class === "gate"),
    "gate",
    "a runnable chain needs one gate that judges the work and routes the verdict",
  );

  const close = singlePosition(
    authored.steps.filter((s) => s.class === "coordinator" && s.step_id !== authored.entry_step),
    "coordinator close",
    "a runnable chain needs one terminal coordinator position to close the run on",
  );

  // The fixer position is the step the gate sends work back to. Declared
  // remediation wins; a chain that declares none falls back to its single
  // class-"step" position. A chain with neither is not runnable (nothing can
  // absorb a non-PASS verdict), which is a refusal, not a default.
  const fixer =
    gate.remediation !== undefined
      ? (() => {
          const target = authored.steps.find((s) => s.step_id === gate.remediation!.back_to);
          if (!target) {
            throw new RuntimeChainResolutionError(
              `gate ${gate.step_id} declares remediation back_to ${gate.remediation.back_to}, which is not a step in this topology`,
            );
          }
          return target;
        })()
      : singlePosition(
          authored.steps.filter((s) => s.class === "step"),
          "fixer",
          `gate ${gate.step_id} declares no remediation, so the fixer position must be unambiguous`,
        );

  return {
    chain_id: args.chain_id ?? args.definition.metadata.name,
    root_bead_id: args.root_bead_id,
    topology: authored.steps.map((s) => toChainStep(s, args.binding)),
    entry_step_id: authored.entry_step,
    close_step_id: close.step_id,
    // Positional, legacy names — see the module docblock.
    reviewer_step_id: gate.step_id,
    diagnostician_step_id: fixer.step_id,
    created_at: nowIso(),
    fingerprint: args.fingerprint,
  };
}
