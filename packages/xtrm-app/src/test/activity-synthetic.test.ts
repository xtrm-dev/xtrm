import { describe, expect, it } from "vitest";
import { syntheticActivityRows, syntheticJournalEntries, syntheticRefreshEntry } from "./activity-synthetic.ts";

describe("synthetic Activity volume generator (XTRM-1371)", () => {
  it("generates the requested normalized event counts deterministically", () => {
    const now = Date.parse("2026-12-28T12:00:00Z");
    for (const count of [100, 1_000, 10_000]) {
      const entries = syntheticJournalEntries(count, { now });
      expect(entries).toHaveLength(count);
      expect(new Set(entries.map((entry) => entry.id)).size).toBe(count);
      expect(entries[0]!.createdAt).toBeGreaterThan(entries[count - 1]!.createdAt);
      expect(syntheticJournalEntries(count, { now })).toEqual(entries);
    }
  });

  it("maps synthetic wire entries through the production mapper to normalized rows", () => {
    const rows = syntheticActivityRows(100, { now: Date.parse("2026-12-28T12:00:00Z"), repository: "synthetic/repo" });
    expect(rows).toHaveLength(100);
    expect(rows.every((row) => row.source === "substrate" && row.repository === "synthetic/repo" && row.projectId === "prj_synthetic")).toBe(true);
    expect(rows[0]!.id).toBe("substrate:synthetic-0");
    expect(new Set(rows.map((row) => row.kind)).size).toBeGreaterThan(5);
  });

  it("adds unique newer refresh events on demand", () => {
    const now = Date.parse("2026-12-28T12:00:00Z");
    const population = syntheticJournalEntries(100, { now });
    const refresh = syntheticRefreshEntry(1, 100, { now });
    expect(refresh.id).toBe("synthetic-refresh-1");
    expect(refresh.createdAt).toBeGreaterThan(population[0]!.createdAt);
    expect(population.some((entry) => entry.id === refresh.id)).toBe(false);
  });
});
