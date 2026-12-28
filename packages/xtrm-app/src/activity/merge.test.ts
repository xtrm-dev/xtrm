import { describe, expect, it } from "vitest";
import { activityCounts, activityTypeGroup, filterActivity, mergeActivity, sortActivity } from "./merge.ts";
import type { ActivityRow, ActivitySourceState } from "./types.ts";

const row = (
  id: string,
  source: ActivityRow["source"],
  at: number,
  over: Partial<ActivityRow> = {},
): ActivityRow => ({
  id,
  source,
  repository: null,
  projectId: null,
  kind: "note",
  actor: null,
  verb: "noted",
  object: id,
  refs: [],
  at,
  meta: [],
  body: null,
  ...over,
});

const state = (
  source: ActivitySourceState["source"],
  rows: ActivityRow[],
  error: string | null = null,
  pending = false,
): ActivitySourceState => ({
  source,
  rows,
  cursor: null,
  error,
  pending,
});

describe("activity merge (XTRM-757, XTRM-1368)", () => {
  it("orders newest first and breaks a same-timestamp tie by id, deterministically", () => {
    const rows = [row("b", "jira", 1000), row("a", "jira", 1000), row("c", "github", 2000)];
    expect(sortActivity(rows).map((r) => r.id)).toEqual(["c", "a", "b"]);
    expect(sortActivity([...rows].reverse()).map((r) => r.id)).toEqual(["c", "a", "b"]);
  });

  it("dedupes a duplicate observation by id across pages and scopes", () => {
    const duplicate = row("x", "substrate", 10);
    const merged = mergeActivity([[duplicate], [duplicate, row("y", "github", 20)]]);
    expect(merged.map((r) => r.id)).toEqual(["y", "x"]);
  });

  it("filters by source, and null means everything", () => {
    const rows = [row("a", "jira", 1), row("b", "github", 2)];
    expect(filterActivity(rows, { source: "jira" }).map((r) => r.id)).toEqual(["a"]);
    expect(filterActivity(rows, { source: null })).toHaveLength(2);
    expect(filterActivity(rows)).toHaveLength(2);
  });

  it("filters by owner and repository over the loaded rows", () => {
    const rows = [
      row("a", "github", 1, { repository: "xtrm-dev/xtrm", kind: "push" }),
      row("b", "github", 2, { repository: "xtrm-dev/console", kind: "push" }),
      row("c", "github", 3, { repository: "other/repo", kind: "push" }),
      row("d", "substrate", 4, { repository: "xtrm-dev/xtrm", projectId: "p1", kind: "journal.note" }),
      row("e", "substrate", 5, { repository: null, projectId: "p2", kind: "journal.note" }),
    ];
    expect(filterActivity(rows, { owner: "xtrm-dev" }).map((r) => r.id)).toEqual(["a", "b", "d"]);
    expect(filterActivity(rows, { owner: ["xtrm-dev", "other"] }).map((r) => r.id)).toEqual(["a", "b", "c", "d"]);
    expect(filterActivity(rows, { repository: "xtrm-dev/xtrm" }).map((r) => r.id)).toEqual(["a", "d"]);
    expect(filterActivity(rows, { repository: ["other/repo", "xtrm-dev/xtrm"] }).map((r) => r.id)).toEqual(["a", "c", "d"]);
    expect(filterActivity(rows, { owner: [] })).toEqual([]);
  });

  it("filters by event-type group across the supported kinds", () => {
    expect(activityTypeGroup("pr.opened")).toBe("pr");
    expect(activityTypeGroup("pr.merged")).toBe("pr");
    expect(activityTypeGroup("review.approved")).toBe("review");
    expect(activityTypeGroup("issue_comment")).toBe("review");
    expect(activityTypeGroup("issue.closed")).toBe("issue");
    expect(activityTypeGroup("push")).toBe("push");
    expect(activityTypeGroup("release")).toBe("push");
    expect(activityTypeGroup("journal.note")).toBe("journal");
    expect(activityTypeGroup("something_else")).toBe("other");
    const rows = [
      row("pr", "github", 1, { kind: "pr.opened" }),
      row("rev", "github", 2, { kind: "review.approved" }),
      row("issue", "github", 3, { kind: "issue.closed" }),
      row("push", "github", 4, { kind: "push" }),
      row("release", "github", 5, { kind: "release" }),
      row("journal", "substrate", 6, { kind: "journal.note" }),
    ];
    expect(filterActivity(rows, { type: "pr" }).map((r) => r.id)).toEqual(["pr"]);
    expect(filterActivity(rows, { type: "review" }).map((r) => r.id)).toEqual(["rev"]);
    expect(filterActivity(rows, { type: "push" }).map((r) => r.id)).toEqual(["push", "release"]);
    expect(filterActivity(rows, { type: ["pr", "journal"] }).map((r) => r.id)).toEqual(["pr", "journal"]);
    expect(filterActivity(rows, { type: [] })).toEqual([]);
  });

  it("filters by time preset relative to the given now", () => {
    const now = Date.parse("2026-12-28T12:00:00Z");
    const hour = 60 * 60 * 1000;
    const rows = [
      row("recent", "github", now - 2 * hour),
      row("two-days", "github", now - 2 * 24 * hour),
      row("ten-days", "github", now - 10 * 24 * hour),
      row("old", "github", now - 40 * 24 * hour),
    ];
    expect(filterActivity(rows, { time: "24h" }, now).map((r) => r.id)).toEqual(["recent"]);
    expect(filterActivity(rows, { time: "7d" }, now).map((r) => r.id)).toEqual(["recent", "two-days"]);
    expect(filterActivity(rows, { time: "30d" }, now).map((r) => r.id)).toEqual(["recent", "two-days", "ten-days"]);
    expect(filterActivity(rows, { time: "all" }, now).map((r) => r.id)).toEqual(["recent", "two-days", "ten-days", "old"]);
  });

  it("counts per source under filters other than source, and a failed source is unavailable not zero", () => {
    const rows = [
      row("s1", "substrate", 1, { repository: "o/r", kind: "journal.note" }),
      row("s2", "substrate", 2, { repository: "o/r", kind: "journal.note" }),
      row("j1", "jira", 3, { repository: "o/r" }),
    ];
    const counts = activityCounts(
      [
        state("substrate", rows.filter((r) => r.source === "substrate")),
        // The failed source carries rows on purpose: if it were counted, github
        // would read 1 instead of unavailable, and the rows would leak into all.
        state("github", [row("h1", "github", 9, { repository: "o/r", kind: "push" })], "github unreachable"),
        state("jira", [rows[2]!]),
      ],
      { source: "substrate", repository: "o/r" },
    );
    expect(counts.bySource.substrate).toBe(2);
    expect(counts.bySource.jira).toBe(1);
    expect(counts.bySource.github).toBeNull();
    expect(counts.all).toBe(3);
  });

  it("reports all as unavailable when every observed source failed or is pending, and zero when answered empty", () => {
    const failed = activityCounts([
      state("substrate", [], "down"),
      state("github", [], "down"),
    ]);
    expect(failed.all).toBeNull();
    expect(failed.bySource.substrate).toBeNull();
    expect(failed.bySource.github).toBeNull();
    expect(failed.bySource.jira).toBe(0);
    const pending = activityCounts([state("substrate", [], null, true), state("github", [row("h", "github", 1)])]);
    expect(pending.bySource.substrate).toBeNull();
    expect(pending.bySource.github).toBe(1);
    expect(pending.all).toBe(1);
    const empty = activityCounts([state("substrate", []), state("github", []), state("jira", [])]);
    expect(empty).toEqual({ all: 0, bySource: { substrate: 0, github: 0, jira: 0 } });
  });

  it("one failing repository scope never blanks the scopes that answered", () => {
    const scoped = (source: ActivitySourceState["source"], repository: string, rows: ActivityRow[], error: string | null = null) => ({
      ...state(source, rows, error),
      scope: { repository, projectId: null },
    });
    const states = [
      scoped("github", "o/a", [], "o/a unreachable"),
      scoped("github", "o/b", [
        row("gb1", "github", 10, { repository: "o/b", kind: "push" }),
        row("gb2", "github", 11, { repository: "o/b", kind: "push" }),
      ]),
      scoped("substrate", "o/b", [row("sb1", "substrate", 12, { repository: "o/b", kind: "journal.note" })]),
      scoped("substrate", "o/a", [row("sa1", "substrate", 13, { repository: "o/a", kind: "journal.note" })]),
    ];
    // Unfiltered: github counts the scope that answered (2), not null; all agrees.
    const unfiltered = activityCounts(states);
    expect(unfiltered.bySource.github).toBe(2);
    expect(unfiltered.bySource.substrate).toBe(2);
    expect(unfiltered.all).toBe(4);
    // Repository filter excludes the failing scope entirely: same answer, scoped down.
    const filtered = activityCounts(states, { repository: "o/b" });
    expect(filtered.bySource.github).toBe(2);
    expect(filtered.bySource.substrate).toBe(1);
    expect(filtered.all).toBe(3);
    // Every github scope failing makes github unavailable, while substrate still counts.
    const githubDown = activityCounts([
      scoped("github", "o/a", [], "down"),
      scoped("github", "o/b", [], "down"),
      scoped("substrate", "o/b", [row("sb1", "substrate", 12, { repository: "o/b", kind: "journal.note" })]),
    ]);
    expect(githubDown.bySource.github).toBeNull();
    expect(githubDown.bySource.substrate).toBe(1);
    expect(githubDown.all).toBe(1);
  });

  it("counts a row observed twice only once", () => {
    const duplicate = row("x", "substrate", 10);
    const counts = activityCounts([state("substrate", [duplicate, duplicate]), state("github", [])]);
    expect(counts.bySource.substrate).toBe(1);
    expect(counts.all).toBe(1);
  });
});
