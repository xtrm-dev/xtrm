import type { JournalFeedEntryWire } from "../adapters/types.ts";
import { journalFeedRows } from "../activity/substrate.ts";
import type { ActivityRow } from "../activity/types.ts";

export const SYNTHETIC_ACTIVITY_KINDS = [
  "note",
  "finding",
  "decision",
  "blocker",
  "milestone",
  "handoff",
  "result",
  "checkpoint",
  "compaction",
  "cancel",
] as const;

const SYNTHETIC_ACTORS = ["synthetic-lead", "synthetic-reviewer", "synthetic-executor", null] as const;
const DAY_MS = 86_400_000;
const SYNTHETIC_WINDOW_MS = 60 * DAY_MS;

export interface SyntheticActivityOptions {
  repository?: string;
  /** Newest event time; defaults to five minutes before now. */
  now?: number;
  prefix?: string;
}

/**
 * Deterministic synthetic journal wire entries for volume measurements and
 * fixture-only browser runs. Events are newest first and spread across 60 days
 * so the time presets split the population instead of filtering all-or-nothing.
 * Content is illustrative: this is a test condition, never history availability.
 */
export function syntheticJournalEntries(
  count: number,
  opts: SyntheticActivityOptions = {},
): JournalFeedEntryWire[] {
  const total = Math.max(0, Math.floor(count));
  const prefix = opts.prefix ?? "synthetic";
  const base = (opts.now ?? Date.now()) - 5 * 60_000;
  const step = total > 1 ? Math.max(1_000, Math.floor(SYNTHETIC_WINDOW_MS / (total - 1))) : 0;
  return Array.from({ length: total }, (_, i) => {
    const kind = SYNTHETIC_ACTIVITY_KINDS[i % SYNTHETIC_ACTIVITY_KINDS.length]!;
    const issueNumber = 300 + (i % 60);
    const summary = `Synthetic ${kind} event ${i + 1} of ${total}`;
    return {
      id: `${prefix}-${i}`,
      issueRef: `XTRM-${issueNumber}`,
      issueId: `iss_fixture-${issueNumber}`,
      sequence: total - i,
      kind,
      issueRevision: 1 + (i % 3),
      createdAt: base - i * step,
      participantId: SYNTHETIC_ACTORS[i % SYNTHETIC_ACTORS.length] ?? null,
      semantic: { summary },
    };
  });
}

/** One synthetic refresh addition: unique, newer than the base population, same shape. */
export function syntheticRefreshEntry(
  refreshIndex: number,
  count: number,
  opts: SyntheticActivityOptions = {},
): JournalFeedEntryWire {
  const prefix = opts.prefix ?? "synthetic";
  const base = (opts.now ?? Date.now()) - 5 * 60_000;
  const issueNumber = 300 + ((count + refreshIndex) % 60);
  const kind = SYNTHETIC_ACTIVITY_KINDS[(count + refreshIndex) % SYNTHETIC_ACTIVITY_KINDS.length]!;
  return {
    id: `${prefix}-refresh-${refreshIndex}`,
    issueRef: `XTRM-${issueNumber}`,
    issueId: `iss_fixture-${issueNumber}`,
    sequence: count + refreshIndex + 1,
    kind,
    issueRevision: 1,
    createdAt: base + refreshIndex * 1_000,
    participantId: "synthetic-refresh",
    semantic: { summary: `Synthetic refresh event ${refreshIndex}` },
  };
}

/** Normalized rows through the real Substrate mapper, for direct data-layer measurements. */
export function syntheticActivityRows(
  count: number,
  opts: SyntheticActivityOptions = {},
): ActivityRow[] {
  return journalFeedRows(
    {
      projectId: "prj_synthetic",
      entries: syntheticJournalEntries(count, opts),
      nextCursor: null,
    },
    opts.repository ?? "synthetic/repo",
  );
}
