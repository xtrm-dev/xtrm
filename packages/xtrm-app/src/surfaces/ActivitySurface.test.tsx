// XTRM-757: the mixed Activity feed is ONE list over three sources, filtered by
// counts, and a failing source says so instead of counting as zero.
// Approved grammar (2026-11-24): one merged stream, 32px rows, no dividers, the
// event kind is a chip at the left, and a row opens the real inspector — the
// feed grows no panel of its own.
//
// These assertions are DOM-level on purpose: the merge is unit-tested in
// src/activity/merge.test.ts, but nothing there proves the surface actually
// calls it (a stacked triple list passed every unit test).

import { QueryClient } from "@tanstack/react-query";
import { RouterProvider, createMemoryHistory } from "@tanstack/react-router";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureAdapters } from "../adapters/index.tsx";
import { createFixtureSubstrate } from "../adapters/substrate/fixture.ts";
import { createAppRouter } from "../app/router.tsx";
import type { Adapters, GithubAdapter, PullRequestDetail, PullRequestSummary, Repo } from "../adapters/types.ts";
import { MAX_GLOBAL_ACTIVITY_SCOPES } from "./ActivitySurface.tsx";

function renderActivity(adapters: Partial<Adapters> = {}, url = "/rep/xtrm-dev/xtrm/code/activity") {
  const history = createMemoryHistory({ initialEntries: [url] });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const router = createAppRouter({
    adapters: { ...fixtureAdapters, substrate: createFixtureSubstrate(), ...adapters },
    history,
    queryClient,
  });
  render(<RouterProvider router={router} />);
  return { router, history };
}

const repo = (fullName: string): Repo => {
  const [owner, name] = fullName.split("/") as [string, string];
  return { fullName, displayName: name, owner, name, lastPolledAt: null };
};

const recentIso = () => new Date(Date.now() - 60_000).toISOString();

const originalOffsetWidth = Object.getOwnPropertyDescriptor(HTMLElement.prototype, "offsetWidth");

function setContainerWidth(width: number): void {
  Object.defineProperty(HTMLElement.prototype, "offsetWidth", { configurable: true, get: () => width });
}

afterEach(() => {
  if (originalOffsetWidth !== undefined) Object.defineProperty(HTMLElement.prototype, "offsetWidth", originalOffsetWidth);
});

const pull = (fullName: string, number: number, title = `Recent PR in ${fullName}`): PullRequestSummary => {
  const at = recentIso();
  return {
    number,
    title,
    author: "octocat",
    headBranch: "feature",
    baseBranch: "main",
    state: "open",
    draft: false,
    checks: "passing",
    review: "approved",
    reviewCount: 1,
    additions: 10,
    deletions: 1,
    changedFiles: 1,
    comments: 0,
    mergedAt: null,
    closedAt: null,
    updatedAt: at,
    createdAt: at,
    url: `https://github.com/${fullName}/pull/${number}`,
    body: null,
  };
};

const pullWith = (fullName: string, number: number, title: string, overrides: Partial<PullRequestSummary> = {}): PullRequestSummary => ({
  ...pull(fullName, number, title),
  ...overrides,
});

const pullDetail = (summary: PullRequestSummary): PullRequestDetail => ({
  ...summary,
  mergeable: true,
  mergeableState: "clean",
  commits: 1,
  reviews: [],
  conversationComments: [],
  reviewComments: [],
  files: [],
  unavailableSections: [],
});

function multiRepoGithub(repos: Repo[], pulls: Record<string, PullRequestSummary[]>): GithubAdapter {
  const base = fixtureAdapters.github;
  return {
    ...base,
    async listRepos() {
      return repos;
    },
    async listPulls(repoName) {
      return pulls[repoName] ?? [];
    },
    async listIssues() {
      return [];
    },
    async events() {
      return [];
    },
    async getPull(repoName, number) {
      const found = (pulls[repoName] ?? []).find((item) => item.number === number);
      if (found === undefined) throw new Error(`unknown pull ${repoName}#${number}`);
      return pullDetail(found);
    },
  };
}

const feed = () => screen.findByRole("list", { name: /activity feed/i });

/** The source of a row is not printed on the line; it rides a data attribute for the shell and the tests. */
const sourceOrder = (list: HTMLElement): string[] =>
  within(list)
    .getAllByRole("listitem")
    .map((item) => item.getAttribute("data-source") ?? "");

describe("Activity surface (XTRM-757)", () => {
  it("renders one merged list carrying rows from every source", async () => {
    renderActivity();
    const list = await feed();
    // One <ol>: three stacked lists would fail this.
    expect(within(list).getAllByRole("listitem").length).toBeGreaterThan(3);
    const order = sourceOrder(list);
    expect(new Set(order)).toEqual(new Set(["substrate", "github"]));

    // Ordering is the property a stacked list breaks. GitHub (pushes included,
    // XTRM-1090 seq 2: the git source is gone) and the substrate journal are
    // dated apart, so a MERGED feed interleaves them; stacked lists would emit
    // one contiguous block per source.
    const transitions = order.filter((s, i) => i > 0 && s !== order[i - 1]).length;
    expect(transitions).toBeGreaterThan(0);
  });

  it("opens every source as a tab with its count and never offers Jira", async () => {
    renderActivity();
    await feed();
    const tabs = screen.getAllByRole("tab").map((t) => t.textContent ?? "");
    expect(tabs.join("|")).toMatch(/All/);
    expect(tabs.join("|")).toMatch(/Substrate/);
    expect(tabs.join("|")).toMatch(/GitHub/);
    expect(tabs.some((t) => /^Git\d+$/.test(t))).toBe(false);
    expect(tabs.join("|")).not.toMatch(/Jira/);
    // The first tab is the resting selection.
    expect(screen.getByRole("tab", { name: /^All/ }).getAttribute("aria-selected")).toBe("true");
  });

  it("filters the stream to one source without reordering it", async () => {
    renderActivity();
    const list = await feed();
    const before = sourceOrder(list);
    const githubTab = screen.getAllByRole("tab").find((tab) => /^GitHub\d*$/.test(tab.textContent ?? ""))!;
    await userEvent.click(githubTab);
    const after = sourceOrder(await feed());
    expect(after.every((s) => s === "github")).toBe(true);
    // Filtering is a projection, not a re-sort: the surviving rows keep their order. The list is
    // virtualized, so only the rendered window is compared; filtering may expose more GitHub rows.
    const beforeGithub = before.filter((s) => s === "github");
    const common = Math.min(after.length, beforeGithub.length);
    expect(common).toBeGreaterThan(0);
    expect(after.slice(0, common)).toEqual(beforeGithub.slice(0, common));
  });

  it("never draws a divider between rows and keeps every row at 32px", async () => {
    renderActivity();
    const list = await feed();
    const items = within(list).getAllByRole("listitem");
    for (const item of items) {
      const row = item.querySelector("[data-testid='activity-row']")!;
      // The divider is gone everywhere; the 32px height comes from the row token, not a table band.
      expect(row.className).not.toMatch(/border-b/);
      expect(row.className).toContain("h-row");
      // An expandable row stacks its body under the line, so the item is a column.
      expect(item.className).toContain("flex-col");
    }
  });

  it("names the event with a chip at the left and reuses the reference chip", async () => {
    renderActivity();
    const list = await feed();
    const row = within(list).getAllByRole("listitem")[0]!;
    const line = row.querySelector("[data-testid='activity-row']")!;
    // A chip, not a mono word at the right edge: the kind is read before the sentence.
    const chip = line.querySelector("[data-slot='badge']");
    expect(chip).not.toBeNull();
    expect(chip!.textContent ?? "").toMatch(/note|result|finding|commit|PR|issue|review|comment/i);
    // A work reference renders through the shared chip, which resolves and inspects on its own.
    const linked = within(list)
      .getAllByRole("listitem")
      .find((item) => item.querySelector("[data-reference], [data-testid='activity-refs'] button, [data-testid='activity-refs'] a") !== null);
    expect(linked).not.toBeUndefined();
  });

  it("names a GitHub target once, not as a report plus a link", async () => {
    renderActivity();
    const list = await feed();
    const githubRow = within(list)
      .getAllByRole("listitem")
      .find((item) => item.getAttribute("data-source") === "github" && item.querySelector("[data-reference]") !== null)!;
    const line = githubRow.querySelector("[data-testid='activity-row']")!;
    // Exactly one reference chip on the line, and it carries the number.
    const refs = line.querySelectorAll("[data-reference]");
    expect(refs.length).toBe(1);
    expect(refs[0]!.getAttribute("data-reference") ?? "").toMatch(/^@(pr|gh-issue):/);
    // The old line reported the target as text and then linked it again; the report is gone.
    expect(line.textContent ?? "").not.toMatch(/[\w.-]+\/[\w.-]+#\d+/);
    // The trailing column no longer repeats the same entity.
    expect(line.querySelector("[data-testid='activity-refs']")).toBeNull();
  });

  it("expands the entry body under the row, through the inspector's own renderer", async () => {
    renderActivity();
    const list = await feed();
    const expandable = within(list)
      .getAllByRole("listitem")
      .find((item) => item.querySelector("[data-testid='activity-expand']") !== null)!;
    const toggle = expandable.querySelector("[data-testid='activity-expand']")!;
    expect(toggle.getAttribute("aria-expanded")).toBe("false");
    expect(expandable.querySelector("[data-testid='activity-body']")).toBeNull();
    await userEvent.click(toggle);
    const body = expandable.querySelector("[data-testid='activity-body']")!;
    expect(body).not.toBeNull();
    expect(toggle.getAttribute("aria-expanded")).toBe("true");
    // The line is not repeated in the body: the body is the entry's own text.
    const line = expandable.querySelector("[data-testid='activity-row']")!.textContent ?? "";
    expect(body.textContent ?? "").not.toBe(line);
    // Folding it back removes the body again.
    await userEvent.click(toggle);
    expect(expandable.querySelector("[data-testid='activity-body']")).toBeNull();
  });

  it("never truncates the actor: the target gives up width instead", async () => {
    renderActivity();
    const list = await feed();
    const target = within(list)
      .getAllByRole("listitem")
      .map((item) => item.querySelector("[data-testid='activity-target']"))
      .find((el): el is Element => el !== null);
    expect(target).toBeTruthy();
    // The entity keeps its full width; only the target behind it ellipsises.
    expect(target!.className).toContain("flex-1");
    expect(target!.className).toContain("min-w-0");
    const verb = target!.previousElementSibling!;
    expect(verb.className).toContain("shrink-0");
    expect(verb.className).toContain("whitespace-nowrap");
    const actor = verb.previousElementSibling;
    if (actor !== null) {
      expect(actor.className).toContain("shrink-0");
      expect(actor.className).toContain("whitespace-nowrap");
      expect(actor.className).not.toContain("truncate");
    }
  });

  it("opens the inspector instead of a panel of its own", async () => {
    renderActivity();
    const list = await feed();
    expect(screen.queryByTestId("inspector-drawer")).toBeNull();
    const row = within(list)
      .getAllByRole("listitem")
      .find((item) => item.querySelector("[data-reference], [data-testid='activity-refs'] button") !== null)!;
    await userEvent.click(row.querySelector("[data-testid='activity-row']")!);
    // The one inspector the console already has, not a second sidebar built for the feed.
    const drawer = await screen.findByTestId("inspector-drawer");
    expect(drawer).toBeTruthy();
    expect(screen.queryByTestId("activity-detail")).toBeNull();
  });

  it("shows an em dash, not a zero, for a source whose read failed", async () => {
    const broken = createFixtureSubstrate();
    broken.journalFeed = async () => {
      throw new Error("journal feed unavailable");
    };
    renderActivity({ substrate: broken });
    await feed();
    // The Substrate tab carries a dash; a failed source is never reported as "nothing happened".
    const substrate = screen.getByRole("tab", { name: /^Substrate/ });
    expect(substrate.textContent).toMatch(/—/);
    expect(screen.getByText(/substrate source unavailable/i)).toBeTruthy();
  });
});

describe("Global Activity surface (XTRM-1369)", () => {
  const twoOwners = () => {
    const repos = [repo("alpha/app"), repo("beta/app")];
    const github = multiRepoGithub(repos, {
      "alpha/app": [pull("alpha/app", 1, "Alpha change")],
      "beta/app": [pull("beta/app", 2, "Beta change")],
    });
    return { repos, github };
  };

  it("renders multi-repository rows on the global route and exposes the wide scope controls", async () => {
    const { github } = twoOwners();
    const { router } = renderActivity({ github }, "/activity");
    const list = await feed();
    const items = within(list).getAllByRole("listitem").filter((item) => item.getAttribute("data-source") === "github");
    expect(new Set(items.map((item) => item.getAttribute("data-repository")))).toEqual(new Set(["alpha/app", "beta/app"]));
    expect(screen.getByRole("button", { name: /Organizations filter/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Repositories filter/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Event types filter/ })).toBeTruthy();
    expect(screen.getByRole("button", { name: /Time filter/ })).toBeTruthy();
    expect(screen.getByRole("heading", { name: "Global activity" })).toBeTruthy();
    expect(screen.getByTestId("activity-coverage").textContent).toMatch(/GitHub: .*older history/);
    expect(screen.getByTestId("activity-coverage").textContent).toMatch(/Window: Last 24h/);
    expect(screen.getByTestId("activity-coverage").textContent).toMatch(/Substrate: unavailable/);
    await waitFor(() => expect(router.state.location.search).toMatchObject({ time: "24h" }));
  });

  it("caps loaded global repository scopes and shows a visible truncation notice", async () => {
    const total = MAX_GLOBAL_ACTIVITY_SCOPES + 2;
    const repos = Array.from({ length: total }, (_, index) => repo(`owner${String(index).padStart(2, "0")}/app`));
    const github = multiRepoGithub(
      repos,
      Object.fromEntries(repos.map((item) => [item.fullName, [pull(item.fullName, 1)]])),
    );
    renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    const loaded = new Set(
      within(list)
        .getAllByRole("listitem")
        .filter((item) => item.getAttribute("data-source") === "github")
        .map((item) => item.getAttribute("data-repository")),
    );
    expect(loaded.size).toBe(MAX_GLOBAL_ACTIVITY_SCOPES);
    expect(loaded.has(repos[0]!.fullName)).toBe(true);
    expect(loaded.has(repos[total - 1]!.fullName)).toBe(false);
    const notice = screen.getByTestId("activity-scope-notice");
    expect(notice.textContent).toContain(`Showing ${MAX_GLOBAL_ACTIVITY_SCOPES} of ${total} matching repositories`);
    expect(notice.textContent).toContain(`at most ${MAX_GLOBAL_ACTIVITY_SCOPES} repository scopes`);
  });

  // Regression (PR #612 review, XTRM-1376): duplicate repository names can map
  // to one Substrate project via gitRoots. Exactly one repository owns that
  // project's rows: the shell repository when it maps there, otherwise the
  // lexicographically first fullName. Other mappings get no Substrate scope.
  it("attributes a duplicate-named project to the lexicographically first repository without a shell match", async () => {
    const { github } = twoOwners();
    const substrate = {
      ...createFixtureSubstrate(),
      async listProjects() {
        return [{ id: "prj_app", prefix: "APP", name: "app", gitRoots: ["/home/dev/app"] }];
      },
    };
    renderActivity({ github, substrate }, "/activity?time=all");
    const list = await feed();
    await waitFor(() => {
      const substrateRows = within(list)
        .getAllByRole("listitem")
        .filter((item) => item.getAttribute("data-source") === "substrate");
      expect(substrateRows.length).toBeGreaterThan(0);
    });
    const items = within(list).getAllByRole("listitem");
    const substrateItems = items.filter((item) => item.getAttribute("data-source") === "substrate");
    expect(new Set(substrateItems.map((item) => item.getAttribute("data-repository")))).toEqual(new Set(["alpha/app"]));
    expect(new Set(substrateItems.map((item) => item.getAttribute("data-project")))).toEqual(new Set(["prj_app"]));
    expect(
      new Set(
        items
          .filter((item) => item.getAttribute("data-source") === "github")
          .map((item) => item.getAttribute("data-repository")),
      ),
    ).toEqual(new Set(["alpha/app", "beta/app"]));
    const notice = screen.getByTestId("activity-ambiguous-notice").textContent ?? "";
    expect(notice).toContain("beta/app");
    expect(notice).toMatch(/Substrate project/);
    expect(notice).toContain("GitHub activity is unaffected");
  });

  it("leaves a duplicate repository without a Substrate scope when the attributed owner is filtered out", async () => {
    const { github } = twoOwners();
    const substrate = {
      ...createFixtureSubstrate(),
      async listProjects() {
        return [{ id: "prj_app", prefix: "APP", name: "app", gitRoots: ["/home/dev/app"] }];
      },
    };
    renderActivity({ github, substrate }, "/activity?owner=beta&time=all");
    const list = await feed();
    await waitFor(() => expect(screen.getByTestId("activity-ambiguous-notice")).toBeTruthy());
    const items = within(list).getAllByRole("listitem");
    expect(items.some((item) => item.getAttribute("data-source") === "substrate")).toBe(false);
    expect(new Set(items.map((item) => item.getAttribute("data-repository")))).toEqual(new Set(["beta/app"]));
    const notice = screen.getByTestId("activity-ambiguous-notice").textContent ?? "";
    expect(notice).toContain("beta/app");
    expect(notice).toContain("alpha/app");
  });

  it("loads the shell repository and attributes a duplicate-named project to it on the global default", async () => {
    const repos = [repo("jaggerxtrm/xtrm"), repo("xtrm-dev/xtrm")];
    const github = multiRepoGithub(repos, {
      "xtrm-dev/xtrm": [pull("xtrm-dev/xtrm", 1, "Shell change")],
      "jaggerxtrm/xtrm": [pull("jaggerxtrm/xtrm", 2, "Mirror change")],
    });
    const substrate = {
      ...createFixtureSubstrate(),
      async listProjects() {
        return [{ id: "prj_xtrm", prefix: "XTRM", name: "xtrm", gitRoots: ["/home/dawid/dev/xtrm"] }];
      },
    };
    renderActivity({ github, substrate }, "/activity?time=all");
    const list = await feed();
    await waitFor(() => {
      const substrateRows = within(list)
        .getAllByRole("listitem")
        .filter((item) => item.getAttribute("data-source") === "substrate");
      expect(substrateRows.length).toBeGreaterThan(0);
    });
    const items = within(list).getAllByRole("listitem");
    expect(
      items.some((item) => item.getAttribute("data-source") === "github" && item.getAttribute("data-repository") === "xtrm-dev/xtrm"),
    ).toBe(true);
    const substrateItems = items.filter((item) => item.getAttribute("data-source") === "substrate");
    expect(new Set(substrateItems.map((item) => item.getAttribute("data-repository")))).toEqual(new Set(["xtrm-dev/xtrm"]));
    expect(new Set(substrateItems.map((item) => item.getAttribute("data-project")))).toEqual(new Set(["prj_xtrm"]));
    await waitFor(() => expect(screen.getByTestId("activity-ambiguous-notice")).toBeTruthy());
    const notice = screen.getByTestId("activity-ambiguous-notice").textContent ?? "";
    expect(notice).toContain("Substrate activity is not shown for jaggerxtrm/xtrm");
    expect(notice).toMatch(/Substrate project/);
    expect(notice).toContain("GitHub activity is unaffected");
    expect(screen.getByTestId("activity-coverage").textContent).not.toMatch(/Substrate: unavailable/);
  });

  it("restores Substrate rows on the duplicate-named repository route for the shell repository", async () => {
    const repos = [repo("jaggerxtrm/xtrm"), repo("xtrm-dev/xtrm")];
    const github = multiRepoGithub(repos, {
      "xtrm-dev/xtrm": [pull("xtrm-dev/xtrm", 1, "Shell change")],
    });
    const substrate = {
      ...createFixtureSubstrate(),
      async listProjects() {
        return [{ id: "prj_xtrm", prefix: "XTRM", name: "xtrm", gitRoots: ["/home/dawid/dev/xtrm"] }];
      },
    };
    renderActivity({ github, substrate });
    const list = await feed();
    await waitFor(() => {
      expect(
        within(list)
          .getAllByRole("listitem")
          .some((item) => item.getAttribute("data-source") === "substrate"),
      ).toBe(true);
    });
    const substrateItems = within(list)
      .getAllByRole("listitem")
      .filter((item) => item.getAttribute("data-source") === "substrate");
    expect(new Set(substrateItems.map((item) => item.getAttribute("data-repository")))).toEqual(new Set(["xtrm-dev/xtrm"]));
    expect(new Set(substrateItems.map((item) => item.getAttribute("data-project")))).toEqual(new Set(["prj_xtrm"]));
    expect(screen.queryByTestId("activity-ambiguous-notice")).toBeNull();
    expect(screen.getByTestId("activity-coverage").textContent).not.toMatch(/Substrate: unavailable/);
  });

  it("includes the shell repository in the cap when it sorts last", async () => {
    const shellRepository = repo("xtrm-dev/xtrm");
    const alphabetical = Array.from({ length: MAX_GLOBAL_ACTIVITY_SCOPES }, (_, index) =>
      repo(`owner${String(index).padStart(2, "0")}/app`),
    );
    const repos = [...alphabetical, shellRepository];
    const github = multiRepoGithub(
      repos,
      Object.fromEntries(repos.map((item) => [item.fullName, [pull(item.fullName, 1)]])),
    );
    renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    const loaded = new Set(
      within(list)
        .getAllByRole("listitem")
        .filter((item) => item.getAttribute("data-source") === "github")
        .map((item) => item.getAttribute("data-repository")),
    );
    expect(loaded.size).toBe(MAX_GLOBAL_ACTIVITY_SCOPES);
    expect(loaded.has(shellRepository.fullName)).toBe(true);
    expect(loaded.has(alphabetical[0]!.fullName)).toBe(true);
    expect(loaded.has(alphabetical[MAX_GLOBAL_ACTIVITY_SCOPES - 1]!.fullName)).toBe(false);
    expect(screen.getByTestId("activity-scope-notice").textContent).toContain(
      `Showing ${MAX_GLOBAL_ACTIVITY_SCOPES} of ${repos.length} matching repositories`,
    );
  });

  // Regression (PR #612 review): a degraded URL (stale IDs normalized to an
  // explicit empty selection) must not overwrite the last valid stored filters.
  it("does not persist a degraded filter state over the last valid one", async () => {
    const { github } = twoOwners();
    const stored = JSON.stringify({ owner: ["alpha"], repository: ["alpha/app"], time: "all" });
    localStorage.setItem("xtrm.console.activity.v1", stored);
    const { router } = renderActivity({ github }, "/activity?repository=ghost/missing&time=all");
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ repository: [], time: "all" }),
    );
    // The degraded state is what renders (explicit empty selection, no rows),
    // and the last valid stored filters survive it untouched.
    expect(await screen.findByRole("button", { name: "Reset filters" })).toBeTruthy();
    expect(localStorage.getItem("xtrm.console.activity.v1")).toBe(stored);
  });

  it("persists a valid user change after a degraded mount", async () => {
    const { github } = twoOwners();
    localStorage.setItem(
      "xtrm.console.activity.v1",
      JSON.stringify({ owner: ["alpha"], repository: ["alpha/app"], time: "all" }),
    );
    const { router } = renderActivity({ github }, "/activity?repository=ghost/missing&time=all");
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ repository: [], time: "all" }),
    );
    const reset = await screen.findByRole("button", { name: "Reset filters" });
    await userEvent.click(reset);
    await waitFor(() => expect(router.state.location.search).toMatchObject({ time: "24h" }));
    await waitFor(() =>
      expect(localStorage.getItem("xtrm.console.activity.v1")).toBe(JSON.stringify({ time: "24h" })),
    );
  });

  // A no-op commit (re-selecting the already-selected time preset) on a
  // degraded mount must not clear the mount-time capture: the degraded
  // canonical form would then overwrite the last valid stored filters.
  it("does not persist degraded filters after a no-op time re-selection", async () => {
    const { github } = twoOwners();
    const stored = JSON.stringify({ owner: ["alpha"], repository: ["alpha/app"], time: "all" });
    localStorage.setItem("xtrm.console.activity.v1", stored);
    const { router } = renderActivity({ github }, "/activity?repository=ghost/missing&time=all");
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ repository: [], time: "all" }),
    );
    await userEvent.click(screen.getByRole("button", { name: /Time filter: All available/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /All available/ }));
    // The degraded write happens in a later render/effect, not synchronously
    // with the click: force a re-render (Refresh) and settle before asserting,
    // otherwise this passes even with the capture cleared on the no-op commit.
    await new Promise((resolve) => setTimeout(resolve, 300));
    await userEvent.click(screen.getByRole("button", { name: /Refresh/ }));
    await new Promise((resolve) => setTimeout(resolve, 300));
    expect(localStorage.getItem("xtrm.console.activity.v1")).toBe(stored);
  });

  it("keeps the repository route fixed-scoped with the repository name and a Global activity link", async () => {
    renderActivity();
    await feed();
    expect(screen.getByRole("heading", { name: "Activity" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Global activity" })).toBeNull();
    expect(screen.queryByRole("button", { name: /Organizations filter/ })).toBeNull();
    expect(screen.getByTestId("activity-repo-name").textContent).toBe("xtrm-dev/xtrm");
    expect(screen.getByRole("link", { name: "Global activity" }).getAttribute("href")).toBe("/activity");
  });

  it("keeps a repository route scoped to its own repository even when other tracked repos are recent", async () => {
    const { github } = twoOwners();
    renderActivity({ github }, "/rep/alpha/app/code/activity");
    const list = await feed();
    const repos = within(list)
      .getAllByRole("listitem")
      .filter((item) => item.getAttribute("data-source") === "github")
      .map((item) => item.getAttribute("data-repository"));
    expect(repos).toEqual(["alpha/app"]);
    expect(screen.getByTestId("activity-repo-name").textContent).toBe("alpha/app");
  });

  it("rejects a stale repository ID without broadening to all repositories", async () => {
    const { github } = twoOwners();
    const { router } = renderActivity({ github }, "/activity?repository=ghost/missing&time=all");
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ repository: [], time: "all" }),
    );
    expect(await screen.findByRole("button", { name: "Reset filters" })).toBeTruthy();
    expect(screen.queryByRole("list", { name: /activity feed/i })).toBeNull();
  });

  it("drops explicit repository selections excluded by a new organization filter and reports the count", async () => {
    const { github } = twoOwners();
    const url = `/activity?repository=${encodeURIComponent(JSON.stringify(["alpha/app", "beta/app"]))}&time=all`;
    const { router } = renderActivity({ github }, url);
    const list = await feed();
    expect(within(list).getAllByRole("listitem").length).toBe(2);

    const trigger = screen.getByRole("button", { name: /Organizations filter/ });
    await userEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Organizations options" });
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "alpha" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Apply" }));

    await waitFor(() => expect(router.state.location.search).toMatchObject({ owner: ["beta"], repository: ["beta/app"], time: "all" }));
    expect(screen.getByTestId("activity-filter-notice").textContent).toMatch(/1 repository selection removed/);
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    const after = await feed();
    const repos = within(after)
      .getAllByRole("listitem")
      .filter((item) => item.getAttribute("data-source") === "github")
      .map((item) => item.getAttribute("data-repository"));
    expect(repos).toEqual(["beta/app"]);
  });

  it("restores saved global filters for a later visit", async () => {
    const { github } = twoOwners();
    localStorage.setItem(
      "xtrm.console.activity.v1",
      JSON.stringify({ owner: ["alpha"], repository: ["alpha/app"], time: "all" }),
    );
    const { router } = renderActivity({ github }, "/activity");
    const list = await feed();
    const repos = within(list)
      .getAllByRole("listitem")
      .filter((item) => item.getAttribute("data-source") === "github")
      .map((item) => item.getAttribute("data-repository"));
    expect(repos).toEqual(["alpha/app"]);
    await waitFor(() =>
      expect(router.state.location.search).toMatchObject({ owner: ["alpha"], repository: ["alpha/app"], time: "all" }),
    );
  });

  it("returns Reset filters to defaults, not the shell repository, and keeps Back/Forward in sync", async () => {
    const { github } = twoOwners();
    const url = `/activity?type=${encodeURIComponent(JSON.stringify(["review"]))}&time=all`;
    const { router, history } = renderActivity({ github }, url);
    expect(await screen.findByRole("button", { name: "Reset filters" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Reset filters" }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ time: "24h" }));
    const resetSearch = router.state.location.search as Record<string, unknown>;
    expect(resetSearch.owner).toBeUndefined();
    expect(resetSearch.repository).toBeUndefined();
    expect(resetSearch.type).toBeUndefined();
    const resetList = await feed();
    const resetRepos = within(resetList)
      .getAllByRole("listitem")
      .filter((item) => item.getAttribute("data-source") === "github")
      .map((item) => item.getAttribute("data-repository"));
    expect(new Set(resetRepos)).toEqual(new Set(["alpha/app", "beta/app"]));

    history.back();
    await waitFor(() => expect(router.state.location.search).toMatchObject({ type: ["review"], time: "all" }));
    expect(await screen.findByRole("button", { name: "Reset filters" })).toBeTruthy();
    history.forward();
    await waitFor(() => expect(router.state.location.search).toMatchObject({ time: "24h" }));
  });

  it("intersects owner and repository multi-selects and treats Clear as unrestricted", async () => {
    const repos = [repo("alpha/app"), repo("alpha/tools"), repo("beta/app")];
    const github = multiRepoGithub(repos, {
      "alpha/app": [pull("alpha/app", 1, "Alpha app change")],
      "alpha/tools": [pull("alpha/tools", 2, "Alpha tools change")],
      "beta/app": [pull("beta/app", 3, "Beta app change")],
    });
    const { router } = renderActivity(
      { github },
      `/activity?owner=${encodeURIComponent(JSON.stringify(["alpha"]))}&repository=${encodeURIComponent(JSON.stringify(["alpha/app", "alpha/tools"]))}&time=all`,
    );
    const reposOf = (list: HTMLElement) =>
      within(list)
        .getAllByRole("listitem")
        .filter((item) => item.getAttribute("data-source") === "github")
        .map((item) => item.getAttribute("data-repository"));
    let list = await feed();
    expect(reposOf(list).sort()).toEqual(["alpha/app", "alpha/tools"]);

    // Narrow the repository selection inside the owner filter: both dimensions intersect.
    await userEvent.click(screen.getByRole("button", { name: /Repositories filter/ }));
    let dialog = await screen.findByRole("dialog", { name: "Repositories options" });
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "alpha/tools" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ owner: ["alpha"], repository: ["alpha/app"], time: "all" }));
    list = await feed();
    expect(reposOf(list)).toEqual(["alpha/app"]);

    // Clear restores the unrestricted null scope, not an explicit empty selection.
    await userEvent.click(screen.getByRole("button", { name: /Repositories filter/ }));
    dialog = await screen.findByRole("dialog", { name: "Repositories options" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Clear" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ owner: ["alpha"], time: "all" }));
    expect((router.state.location.search as Record<string, unknown>).repository).toBeUndefined();
    list = await feed();
    expect(reposOf(list).sort()).toEqual(["alpha/app", "alpha/tools"]);

    await userEvent.click(screen.getByRole("button", { name: /Organizations filter/ }));
    dialog = await screen.findByRole("dialog", { name: "Organizations options" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Clear" }));
    await userEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect((router.state.location.search as Record<string, unknown>).owner).toBeUndefined());
    list = await feed();
    expect(reposOf(list).sort()).toEqual(["alpha/app", "alpha/tools", "beta/app"]);
  });

  it("shows the no-matches empty state with Reset filters when filters match nothing", async () => {
    const { github } = twoOwners();
    renderActivity({ github }, `/activity?type=${encodeURIComponent(JSON.stringify(["review"]))}&time=all`);
    expect(await screen.findByText("No activity matches these filters")).toBeTruthy();
    expect(screen.queryByRole("list", { name: /activity feed/i })).toBeNull();
    expect(screen.getByRole("button", { name: "Reset filters" })).toBeTruthy();
  });

  it("does not substitute the shell repository into global rows or filters", async () => {
    localStorage.setItem("xtrm.console.repo.v1", "beta/app");
    const { github } = twoOwners();
    const { router } = renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    const rows = within(list)
      .getAllByRole("listitem")
      .filter((item) => item.getAttribute("data-source") === "github")
      .map((item) => item.getAttribute("data-repository"));
    expect(new Set(rows)).toEqual(new Set(["alpha/app", "beta/app"]));
    const search = router.state.location.search as Record<string, unknown>;
    expect(search.repository).toBeUndefined();
    expect(search.owner).toBeUndefined();
  });

  it("resolves the Inspector to the row's own repository across scopes", async () => {
    const { repos, github: base } = twoOwners();
    const calls: string[] = [];
    const github: GithubAdapter = {
      ...base,
      async getPull(repoName, number) {
        calls.push(`${repoName}#${number}`);
        return base.getPull(repoName, number);
      },
    };
    renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    const betaRow = within(list)
      .getAllByRole("listitem")
      .find((item) => item.getAttribute("data-repository") === "beta/app")!;
    await userEvent.click(betaRow.querySelector("[data-testid='activity-target'] button") as HTMLElement);
    const drawer = await screen.findByTestId("inspector-drawer");
    await waitFor(() => expect(drawer.textContent).toContain("Beta change"));
    expect(calls).toContain("beta/app#2");
    expect(calls).not.toContain("alpha/app#2");
  });

  it("searches repositories by owner, groups them by owner, and commits time and repository controls once", async () => {
    const { github } = twoOwners();
    const { router } = renderActivity({ github }, "/activity");
    await feed();

    const repoTrigger = screen.getByRole("button", { name: /Repositories filter/ });
    await userEvent.click(repoTrigger);
    const dialog = await screen.findByRole("dialog", { name: "Repositories options" });
    expect(within(dialog).getByRole("group", { name: "alpha" })).toBeTruthy();
    expect(within(dialog).getByRole("group", { name: "beta" })).toBeTruthy();
    expect(within(dialog).getByTestId("activity-repositories-filter-count").textContent).toBe("2 selected");
    const search = within(dialog).getByRole("textbox", { name: "Search repositories" });
    await userEvent.type(search, "beta");
    expect(within(dialog).queryByRole("checkbox", { name: "alpha/app" })).toBeNull();
    expect(within(dialog).getByRole("checkbox", { name: "beta/app" })).toBeTruthy();
    await userEvent.clear(search);
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "beta/app" }));
    expect(within(dialog).getByTestId("activity-repositories-filter-count").textContent).toBe("1 selected");
    await userEvent.click(within(dialog).getByRole("button", { name: "Apply" }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ repository: ["alpha/app"], time: "24h" }));
    await waitFor(() => expect(document.activeElement).toBe(repoTrigger));

    await userEvent.click(screen.getByRole("button", { name: /Time filter: Last 24h/ }));
    await userEvent.click(await screen.findByRole("menuitem", { name: /All available/ }));
    await waitFor(() => expect(router.state.location.search).toMatchObject({ repository: ["alpha/app"], time: "all" }));
  });

  it("closes a popover with Escape and commits the draft atomically", async () => {
    const { github } = twoOwners();
    const { router } = renderActivity({ github }, "/activity");
    await feed();
    const trigger = screen.getByRole("button", { name: /Event types filter/ });
    await userEvent.click(trigger);
    const dialog = await screen.findByRole("dialog", { name: "Event types options" });
    await userEvent.click(within(dialog).getByRole("checkbox", { name: "Pull requests" }));
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Event types options" })).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(trigger));
    await waitFor(() => {
      const search = router.state.location.search as { type?: string[] };
      expect(search.type).toBeDefined();
      expect(search.type).not.toContain("pr");
      expect(search.type).toContain("review");
    });
  });

  it("refreshes the feed from the header without leaving the control stuck", async () => {
    let pullReads = 0;
    const repos = [repo("alpha/app")];
    const base = multiRepoGithub(repos, { "alpha/app": [pull("alpha/app", 1)] });
    const github: GithubAdapter = {
      ...base,
      async listPulls(repoName) {
        pullReads += 1;
        return base.listPulls(repoName);
      },
    };
    renderActivity({ github }, "/activity");
    await feed();
    const readsBefore = pullReads;
    const button = screen.getByRole("button", { name: "Refresh" });
    await userEvent.click(button);
    await waitFor(() => expect(pullReads).toBeGreaterThan(readsBefore));
    await waitFor(() => expect(button.hasAttribute("disabled")).toBe(false));
    expect(screen.getByTestId("activity-refresh-time").textContent).toMatch(/Updated/);
  });

  it("keeps successful rows beside one compact expandable partial-failure warning", async () => {
    const broken = createFixtureSubstrate();
    broken.journalFeed = async () => {
      throw new Error("journal feed unavailable");
    };
    renderActivity({ substrate: broken }, "/activity?time=all");
    const list = await feed();
    expect(within(list).getAllByRole("listitem").length).toBeGreaterThan(0);
    expect(screen.getAllByTestId("activity-partial-warning")).toHaveLength(1);
    expect(screen.getByText(/substrate source unavailable/i)).toBeTruthy();
    const details = screen.getByRole("button", { name: "Details" });
    await userEvent.click(details);
    expect(screen.getByTestId("activity-partial-details").textContent).toMatch(/journal feed unavailable/);
  });
});

describe("Global Activity geometry, day separators and anchoring (XTRM-1370)", () => {
  const globalFixture = (pulls: PullRequestSummary[]) => {
    const repos = [repo("alpha/app")];
    return { repos, github: multiRepoGithub(repos, { "alpha/app": pulls }) };
  };

  const globalRowItems = (list: HTMLElement) =>
    within(list)
      .getAllByRole("listitem")
      .filter((item) => item.getAttribute("data-source") !== null);

  it("anchors time, kind, repository, reference and actor in fixed wide slots", async () => {
    setContainerWidth(960);
    const { github } = globalFixture([pullWith("alpha/app", 1, "Alpha change", { author: "octocat" })]);
    renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    const item = globalRowItems(list).find((entry) => entry.getAttribute("data-source") === "github")!;
    const row = item.querySelector("[data-testid='activity-row']") as HTMLElement;
    expect(row.getAttribute("data-activity-layout")).toBe("wide");
    expect(row.className).toContain("h-row");
    expect(row.className).not.toMatch(/border-b/);
    const grid = row.firstElementChild as HTMLElement;
    expect(grid.className).toContain("grid-cols-[1rem_4.5rem_8rem_10rem_minmax(0,1fr)_7rem]");
    expect(grid.className).toContain("gap-2");
    expect(grid.className).toContain("pl-3");
    expect(grid.className).toContain("pr-3");

    const time = row.querySelector("time")!;
    expect(time.getAttribute("data-utc")).toMatch(/Z$/);
    expect(time.getAttribute("title")).toBe(`${time.getAttribute("data-utc")} UTC`);
    expect(time.textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(time.className).toContain("tabular");

    const kindSlot = row.querySelector("[data-testid='activity-kind']")!;
    expect(kindSlot.querySelector("[data-slot='badge']")!.textContent).toBe("PR opened");
    const repoSlot = row.querySelector("[data-testid='activity-repo']")!;
    expect(repoSlot.textContent).toBe("alpha/app");
    expect(repoSlot.getAttribute("title")).toBe("alpha/app");
    expect(repoSlot.getAttribute("aria-label")).toBe("Repository alpha/app");
    expect(repoSlot.firstElementChild!.className).toContain("text-ink-faint");
    expect(repoSlot.lastElementChild!.className).toContain("text-ink");

    const target = row.querySelector("[data-testid='activity-target'] button")!;
    expect(target.getAttribute("data-reference")).toBe("@pr:alpha/app#1");
    expect(target.textContent).toContain("#1");
    expect(target.textContent).toContain("Alpha change");
    expect(target.firstElementChild!.className).toContain("shrink-0");

    const actor = row.querySelector("[data-testid='activity-actor']")!;
    expect(actor.textContent).toBe("octocat");
    expect(actor.getAttribute("title")).toBe("octocat");
    expect(actor.getAttribute("aria-label")).toBe("Actor octocat");
    expect(actor.className).toContain("truncate");

    // Row actions are reserved in layout even while hidden, so hover/focus shifts nothing.
    const wrapper = row.querySelector("[data-testid='activity-row-actions']")!;
    const actions = wrapper.parentElement!;
    expect(actions.className).toContain("shrink-0");
    expect(actions.className).toContain("opacity-0");
    // The actions reserve a fixed two-button width on every global row (href
    // rows render two buttons, others one), so the actor column never shifts.
    expect(wrapper.className).toContain("w-11");
    expect(wrapper.className).toContain("justify-end");
    for (const entry of globalRowItems(list)) {
      expect(entry.querySelector("[data-testid='activity-row-actions']")!.className).toContain("w-11");
    }
  });

  it("uses the 48px two-line constrained form below 820px", async () => {
    setContainerWidth(700);
    const { github } = globalFixture([pullWith("alpha/app", 1, "Alpha change", { author: "octocat" })]);
    renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    const item = globalRowItems(list).find((entry) => entry.getAttribute("data-source") === "github")!;
    const row = item.querySelector("[data-testid='activity-row']") as HTMLElement;
    await waitFor(() => expect(row.getAttribute("data-activity-layout")).toBe("narrow"));
    expect(row.className).toContain("h-row-tall");
    const body = row.firstElementChild as HTMLElement;
    expect(body.className).toContain("flex-col");
    const lines = [...body.children] as HTMLElement[];
    expect(lines).toHaveLength(2);
    expect(lines[0]!.textContent).toContain("#1");
    expect(lines[0]!.textContent).toContain("Alpha change");
    expect(lines[0]!.querySelector("[data-testid='activity-kind']")).not.toBeNull();
    expect(lines[1]!.querySelector("time")!.textContent).toMatch(/^\d{2}:\d{2}:\d{2}$/);
    expect(lines[1]!.querySelector("[data-testid='activity-repo']")!.getAttribute("title")).toBe("alpha/app");
    expect(lines[1]!.querySelector("[data-testid='activity-actor']")!.textContent).toBe("octocat");
    expect(row.querySelector(".hidden")).toBeNull();
  });

  it("wraps toolbar controls below 520px instead of truncating them", async () => {
    setContainerWidth(480);
    const { github } = globalFixture([pullWith("alpha/app", 1, "Alpha change")]);
    renderActivity({ github }, "/activity?time=all");
    await feed();
    const toolbar = screen.getByTestId("activity-toolbar");
    expect(toolbar.querySelectorAll(".flex-wrap").length).toBeGreaterThanOrEqual(2);
    expect(screen.getByRole("heading", { name: "Global activity" }).className).not.toContain("truncate");
    for (const control of ["Organizations filter", "Repositories filter", "Event types filter", "Time filter"]) {
      expect(screen.getByRole("button", { name: new RegExp(control) })).toBeTruthy();
    }
  });

  it("renders Today/Yesterday day separators inside the virtualized scroll region", async () => {
    setContainerWidth(960);
    const now = new Date();
    const yesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1, 12).toISOString();
    const { github } = globalFixture([
      pullWith("alpha/app", 1, "Today change", { createdAt: new Date(now.getTime() - 60_000).toISOString(), updatedAt: new Date(now.getTime() - 60_000).toISOString() }),
      pullWith("alpha/app", 2, "Yesterday change", { createdAt: yesterday, updatedAt: yesterday }),
    ]);
    renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    await waitFor(() => expect(screen.getAllByTestId("activity-day-separator").length).toBeGreaterThanOrEqual(2));
    const separators = screen.getAllByTestId("activity-day-separator");
    expect(separators[0]!.textContent).toMatch(/^Today/);
    expect(separators[1]!.textContent).toMatch(/^Yesterday/);
    expect(separators[0]!.querySelectorAll("span")).toHaveLength(2);
    expect(separators[0]!.querySelectorAll("span")[1]!.textContent).not.toBe("");
    expect(separators[0]!.closest("li")!.nextElementSibling!.getAttribute("data-kind")).toBe("pr.opened");
    const scroller = list.closest(".overflow-y-auto");
    expect(scroller).not.toBeNull();
    expect(scroller!.contains(separators[0]!)).toBe(true);
    expect(screen.getByTestId("activity-toolbar").contains(list)).toBe(false);
  });

  it("inserts new rows at the top when already there, keeping an expanded selection", async () => {
    setContainerWidth(960);
    const pulls = [pullWith("alpha/app", 1, "First change", { body: "First body" })];
    const { github } = globalFixture(pulls);
    renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    const expand = within(list).getAllByTestId("activity-expand")[0]!;
    await userEvent.click(expand);
    expect(screen.getByTestId("activity-body")).toBeTruthy();

    pulls.push(pullWith("alpha/app", 2, "Newest change"));
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await screen.findByText("Newest change");
    expect(screen.queryByTestId("activity-new-events")).toBeNull();
    const firstItem = globalRowItems(await feed())[0]!;
    expect(firstItem.textContent).toContain("Newest change");
    expect(screen.getByTestId("activity-body")).toBeTruthy();
    expect(screen.getByTestId("activity-expand").getAttribute("aria-expanded")).toBe("true");
  });

  it("buffers new rows while scrolled and shows a single new-events bar that returns to the top", async () => {
    setContainerWidth(960);
    const pulls = [pullWith("alpha/app", 1, "First change")];
    const { github } = globalFixture(pulls);
    renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    await screen.findByText("First change");
    const scroller = list.closest(".overflow-y-auto") as HTMLElement;
    scroller.scrollTop = 80;
    fireEvent.scroll(scroller);

    pulls.push(pullWith("alpha/app", 2, "Newest change", { createdAt: new Date(Date.now() - 5_000).toISOString(), updatedAt: new Date(Date.now() - 5_000).toISOString() }));
    await userEvent.click(screen.getByRole("button", { name: "Refresh" }));
    const bar = await screen.findByTestId("activity-new-events");
    expect(bar.textContent).toMatch(/1 new event - Show/);
    expect(screen.queryByText("Newest change")).toBeNull();
    await userEvent.click(within(bar).getByRole("button"));
    await waitFor(() => expect(screen.queryByTestId("activity-new-events")).toBeNull());
    expect(await screen.findByText("Newest change")).toBeTruthy();
    expect(scroller.scrollTop).toBe(0);
  });

  it("keeps Space on the chevron to expansion, inspects on Enter and returns focus on Inspector close", async () => {
    setContainerWidth(960);
    const { github } = globalFixture([pullWith("alpha/app", 1, "Keyboard change", { body: "Keyboard body" })]);
    renderActivity({ github }, "/activity?time=all");
    const list = await feed();
    const item = globalRowItems(list)[0]!;
    const row = item.querySelector("[data-testid='activity-row']") as HTMLElement;
    const expand = item.querySelector("[data-testid='activity-expand']") as HTMLElement;
    expand.focus();
    await userEvent.keyboard(" ");
    expect(item.querySelector("[data-testid='activity-body']")).not.toBeNull();
    expect(item.style.height).toBe("");
    expect(screen.queryByTestId("inspector-drawer")).toBeNull();

    row.focus();
    await userEvent.keyboard("{ArrowLeft}");
    expect(item.querySelector("[data-testid='activity-body']")).toBeNull();
    await userEvent.keyboard("{ArrowRight}");
    expect(item.querySelector("[data-testid='activity-body']")).not.toBeNull();

    row.focus();
    await userEvent.keyboard("{Enter}");
    await screen.findByTestId("inspector-drawer");
    // Move focus off the row first: in a real browser opening the inspector
    // takes focus into the drawer, so without the focus-return effect the
    // row would not be re-focused on close. (In jsdom focus stays put unless
    // blurred, which made the earlier version of this assertion vacuous.)
    (document.activeElement as HTMLElement | null)?.blur();
    expect(document.activeElement).toBe(document.body);
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("inspector-drawer")).toBeNull());
    await waitFor(() => expect(document.activeElement).toBe(row));
  });
});
