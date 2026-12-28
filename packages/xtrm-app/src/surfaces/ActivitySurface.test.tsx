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
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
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
    // Filtering is a projection, not a re-sort: the surviving rows keep their order.
    expect(after).toEqual(before.filter((s) => s === "github"));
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

  // Regression (PR #612 review): Substrate projects bind by repository name
  // only, so alpha/app + beta/app would both claim the "app" project and stamp
  // its rows with whichever scope sorted first (or with the filtered owner).
  // Duplicate-named repositories must load no Substrate rows at all.
  it("never attributes Substrate rows for duplicate-named repositories", async () => {
    const { github } = twoOwners();
    const substrate = {
      ...createFixtureSubstrate(),
      async listProjects() {
        return [{ id: "prj_app", prefix: "APP", name: "app", gitRoots: [] }];
      },
    };
    renderActivity({ github, substrate }, "/activity?time=all");
    const list = await feed();
    await waitFor(() => expect(screen.getByTestId("activity-ambiguous-notice")).toBeTruthy());
    const items = within(list).getAllByRole("listitem");
    expect(items.some((item) => item.getAttribute("data-source") === "substrate")).toBe(false);
    expect(
      new Set(
        items
          .filter((item) => item.getAttribute("data-source") === "github")
          .map((item) => item.getAttribute("data-repository")),
      ),
    ).toEqual(new Set(["alpha/app", "beta/app"]));
    const notice = screen.getByTestId("activity-ambiguous-notice").textContent ?? "";
    expect(notice).toContain("alpha/app");
    expect(notice).toContain("beta/app");
    expect(notice).toContain("GitHub activity is unaffected");
  });

  it("keeps Substrate rows unattributed for a duplicate name even under an owner filter", async () => {
    const { github } = twoOwners();
    const substrate = {
      ...createFixtureSubstrate(),
      async listProjects() {
        return [{ id: "prj_app", prefix: "APP", name: "app", gitRoots: [] }];
      },
    };
    renderActivity({ github, substrate }, "/activity?owner=beta&time=all");
    const list = await feed();
    await waitFor(() => expect(screen.getByTestId("activity-ambiguous-notice")).toBeTruthy());
    const items = within(list).getAllByRole("listitem");
    expect(items.some((item) => item.getAttribute("data-source") === "substrate")).toBe(false);
    expect(new Set(items.map((item) => item.getAttribute("data-repository")))).toEqual(new Set(["beta/app"]));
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
