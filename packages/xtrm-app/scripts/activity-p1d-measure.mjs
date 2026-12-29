#!/usr/bin/env node
// XTRM-1371 (Global Activity P1-D) measurement harness.
//
// Modes:
//   node scripts/activity-p1d-measure.mjs synthetic --out docs/activity-p1d-synthetic-measurements.json
//   node scripts/activity-p1d-measure.mjs live --out docs/activity-p1d-live-measurements.json
//
// Synthetic runs are bounded (100 / 1,000 / 10,000 events, 20 filter and 20
// refresh samples per size). Live runs read the tracked repositories once,
// then a bounded number of warm refreshes through a counting proxy; the proxy
// count is the GitHub upstream request count, not the adapter-call estimate.

import { spawn, execFileSync } from "node:child_process";
import { createServer as createHttpServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { chromium } from "@playwright/test";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const APP_DIR = path.resolve(__dirname, "..");
const MODE = process.argv[2] ?? "synthetic";
const rawArgs = process.argv.slice(3);
const outFlag = rawArgs.indexOf("--out");
const OUT_PATH = outFlag >= 0 ? path.resolve(APP_DIR, rawArgs[outFlag + 1]) : path.join(APP_DIR, `docs/activity-p1d-${MODE}-measurements.json`);
const SYNTHETIC_COUNTS = [100, 1_000, 10_000];
const FILTER_SAMPLES = 20;
const REFRESH_SAMPLES = 20;
const LIVE_REFRESH_SAMPLES = 5;
const LIVE_REPOS = ["xtrm-dev/xtrm", "xtrm-dev/core", "xtrm-dev/specialists"];
const BASELINE_REPO = "xtrm-dev/xtrm";
const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const round = (value, digits = 2) => Math.round(value * 10 ** digits) / 10 ** digits;
const nowIso = () => new Date().toISOString();

function quantiles(values) {
  const sorted = [...values].sort((a, b) => a - b);
  if (sorted.length === 0) return { n: 0, p50: null, p95: null, max: null };
  const at = (q) => sorted[Math.min(sorted.length - 1, Math.max(0, Math.ceil(q * sorted.length) - 1))];
  return {
    n: sorted.length,
    p50: round(at(0.5)),
    p95: round(at(0.95)),
    max: round(sorted.at(-1)),
    min: round(sorted[0]),
    samples: sorted.map((value) => round(value)),
  };
}

function machineMeta() {
  const cpus = os.cpus();
  return {
    platform: os.platform(),
    release: os.release(),
    arch: os.arch(),
    cpuModel: cpus[0]?.model ?? "unknown",
    cpuCount: cpus.length,
    totalMemoryGiB: round(os.totalmem() / 2 ** 30, 1),
    node: process.version,
  };
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = createNetServer();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address !== null ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function waitForHttp(url, timeoutMs = 30_000) {
  const deadline = Date.now() + timeoutMs;
  let lastError = null;
  while (Date.now() < deadline) {
    try {
      const response = await fetch(url, { signal: AbortSignal.timeout(1_000) });
      if (response.ok) return;
      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }
    await delay(150);
  }
  throw new Error(`server did not become ready at ${url}: ${String(lastError)}`);
}

async function startVite(envExtra) {
  const port = await freePort();
  const url = `http://127.0.0.1:${port}`;
  const child = spawn(
    path.join(APP_DIR, "node_modules/.bin/vite"),
    ["--host", "127.0.0.1", "--port", String(port), "--strictPort"],
    {
      cwd: APP_DIR,
      env: {
        ...process.env,
        VITE_XTRM_GITHUB: "fixture",
        VITE_XTRM_SUBSTRATE: "fixture",
        VITE_XTRM_JIRA: "fixture",
        VITE_XTRM_RESEARCH: "fixture",
        VITE_XTRM_AGENT_HOST: "fixture",
        ...envExtra,
      },
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  let logs = "";
  child.stdout.on("data", (chunk) => (logs += chunk));
  child.stderr.on("data", (chunk) => (logs += chunk));
  await waitForHttp(url);
  return {
    url,
    logs: () => logs,
    stop: async () => {
      if (child.exitCode !== null) return;
      child.kill("SIGTERM");
      for (let i = 0; i < 20 && child.exitCode === null; i += 1) await delay(100);
      if (child.exitCode === null) child.kill("SIGKILL");
    },
  };
}

async function readDomAndHeap(cdp, page) {
  await cdp.send("HeapProfiler.collectGarbage").catch(() => undefined);
  const { metrics } = await cdp.send("Performance.getMetrics");
  const heapBytes = metrics.find((entry) => entry.name === "JSHeapUsedSize")?.value ?? 0;
  const dom = await page.evaluate(() => {
    const list = document.querySelector('ol[aria-label="Activity feed"]');
    const rows = list ? [...list.querySelectorAll(":scope > li[data-activity-row-id]")] : [];
    return {
      domNodes: document.querySelectorAll("*").length,
      feedDomNodes: list ? list.querySelectorAll("*").length + 1 : 0,
      renderedRows: rows.length,
      bodyChars: document.body?.innerText?.length ?? 0,
    };
  });
  return {
    domNodes: dom.domNodes,
    feedDomNodes: dom.feedDomNodes,
    renderedRows: dom.renderedRows,
    bodyChars: dom.bodyChars,
    heapUsedMB: round(heapBytes / 2 ** 20, 2),
  };
}

async function measureScroll(page) {
  return page.evaluate(async () => {
    const list = document.querySelector('ol[aria-label="Activity feed"]');
    if (!list) throw new Error("activity feed list not found");
    const scroller = list.closest(".overflow-y-auto");
    if (!scroller) throw new Error("activity scroller not found");
    scroller.scrollTop = 0;
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    const maxScrollTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight);
    const frames = [];
    let previous = performance.now();
    const steps = 30;
    for (let step = 1; step <= steps; step += 1) {
      scroller.scrollTop = Math.round((maxScrollTop * step) / steps);
      await new Promise((resolve) =>
        requestAnimationFrame((now) => {
          frames.push(now - previous);
          previous = now;
          resolve(undefined);
        }),
      );
    }
    await new Promise((resolve) => requestAnimationFrame(() => resolve(undefined)));
    await new Promise((resolve) => setTimeout(resolve, 40));
    const rows = [...list.querySelectorAll(":scope > li[data-activity-row-id]")];
    return {
      maxScrollTop,
      frames,
      renderedRowsAtBottom: rows.length,
      firstRenderedId: rows[0]?.getAttribute("data-activity-row-id") ?? null,
      lastRenderedId: rows.at(-1)?.getAttribute("data-activity-row-id") ?? null,
    };
  });
}

async function measureTimeFilter(page, targetText) {
  await page.getByRole("button", { name: /^Time filter/ }).click();
  await page.locator('[role="menuitem"]').filter({ hasText: targetText }).first().waitFor({ state: "visible", timeout: 5_000 });
  return page.evaluate(async (text) => {
    const tablist = document.querySelector('[role="tablist"][aria-label="Activity source"]');
    const tab = tablist?.querySelector('[role="tab"]');
    const list = document.querySelector('ol[aria-label="Activity feed"]');
    const signature = () => `${tab?.textContent ?? ""}|${list?.querySelector(":scope > li[data-activity-row-id]")?.getAttribute("data-activity-row-id") ?? ""}`;
    const items = [...document.querySelectorAll('[role="menuitem"]')];
    const item = items.find((entry) => (entry.textContent ?? "").trim() === text) ?? items.find((entry) => (entry.textContent ?? "").trim().includes(text));
    if (!(item instanceof HTMLElement)) throw new Error(`menu item not found: ${text}`);
    const before = signature();
    const start = performance.now();
    return await new Promise((resolve) => {
      let done = false;
      const finish = (timedOut) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        observer.disconnect();
        requestAnimationFrame(() => resolve({ ms: performance.now() - start, timedOut, after: signature() }));
      };
      const check = () => {
        if (signature() !== before) finish(false);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      const timer = setTimeout(() => finish(true), 5_000);
      check();
      item.click();
    });
  }, targetText);
}

async function measureRefreshUpdate(page) {
  return page.evaluate(async () => {
    const button = [...document.querySelectorAll("button")].find((entry) => (entry.textContent ?? "").trim() === "Refresh");
    if (!(button instanceof HTMLElement)) throw new Error("Refresh button not found");
    const tab = document.querySelector('[role="tablist"][aria-label="Activity source"] [role="tab"]');
    const list = document.querySelector('ol[aria-label="Activity feed"]');
    const signature = () => `${tab?.textContent ?? ""}|${list?.querySelector(":scope > li[data-activity-row-id]")?.getAttribute("data-activity-row-id") ?? ""}`;
    const before = signature();
    const start = performance.now();
    return await new Promise((resolve) => {
      let done = false;
      const finish = (timedOut) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        observer.disconnect();
        requestAnimationFrame(() => resolve({ ms: performance.now() - start, timedOut, after: signature() }));
      };
      const check = () => {
        if (signature() !== before) finish(false);
      };
      const observer = new MutationObserver(check);
      observer.observe(document.body, { childList: true, subtree: true, characterData: true });
      const timer = setTimeout(() => finish(true), 5_000);
      check();
      button.click();
    });
  });
}

async function waitSyntheticReady(page, count, globalRoute) {
  const feed = page.getByRole("list", { name: /activity feed/i });
  await feed.waitFor({ state: "visible", timeout: 20_000 });
  if (!globalRoute) {
    const substrateTab = page.getByRole("tab", { name: /^Substrate/ });
    await substrateTab.click();
    await substrateTab.waitFor({ state: "visible" });
  }
  await page.waitForFunction(
    ({ expected, globalMode }) => {
      const tabs = [...document.querySelectorAll('[role="tablist"][aria-label="Activity source"] [role="tab"]')];
      const target = globalMode ? tabs[0] : tabs.find((tab) => (tab.textContent ?? "").trim().startsWith("Substrate"));
      const digits = (target?.textContent ?? "").match(/(\d+)\s*$/);
      return digits !== null && Number(digits[1]) === expected;
    },
    { expected: count, globalMode: globalRoute },
    { timeout: 20_000 },
  );
  await feed.locator("> li[data-activity-row-id]").first().waitFor({ state: "visible", timeout: 20_000 });
  await page.waitForTimeout(120);
}

async function measureSynthetic(browser, baseUrl) {
  const results = { baseline_repository: [], global: [] };
  for (const count of SYNTHETIC_COUNTS) {
    for (const mode of ["baseline_repository", "global"]) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
      const page = await context.newPage();
      const cdp = await context.newCDPSession(page);
      await cdp.send("Performance.enable");
      const globalRoute = mode === "global";
      const url = globalRoute
        ? `/activity?time=all&type=journal&fixtureActivityEvents=${count}&fixtureActivityBump=1&fixtureActivityOnly=1`
        : `/rep/xtrm-dev/xtrm/code/activity?time=all&fixtureActivityEvents=${count}&fixtureActivityBump=1&fixtureActivityOnly=1`;
      const loadStart = performance.now();
      await page.goto(`${baseUrl}${url}`);
      await waitSyntheticReady(page, count, globalRoute);
      const loadMs = performance.now() - loadStart;
      const initial = await readDomAndHeap(cdp, page);

      const filterSamples = [];
      if (globalRoute) {
        for (let i = 0; i < FILTER_SAMPLES; i += 1) {
          const target = i % 2 === 0 ? "Last 7d" : "All available";
          const sample = await measureTimeFilter(page, target);
          if (sample.timedOut) throw new Error(`synthetic filter timed out at ${count} (${target})`);
          filterSamples.push(sample.ms);
        }
      }

      const refreshSamples = [];
      for (let i = 0; i < REFRESH_SAMPLES; i += 1) {
        const refresh = page.getByRole("button", { name: "Refresh", exact: true });
        await refresh.waitFor({ state: "visible" });
        await page.waitForFunction(() => {
          const button = [...document.querySelectorAll("button")].find((entry) => (entry.textContent ?? "").trim() === "Refresh");
          return button instanceof HTMLButtonElement && !button.disabled;
        });
        const sample = await measureRefreshUpdate(page);
        if (sample.timedOut) throw new Error(`synthetic refresh timed out at ${count}/${mode} sample ${i + 1}`);
        refreshSamples.push(sample.ms);
      }

      const scrollStart = performance.now();
      const scrollRaw = await measureScroll(page);
      const scrollMs = performance.now() - scrollStart;
      const afterScroll = await readDomAndHeap(cdp, page);
      results[mode].push({
        events: count,
        route: globalRoute ? "/activity?time=all&type=journal" : "/rep/xtrm-dev/xtrm/code/activity?time=all (Substrate source)",
        source: "synthetic fixture journal events (test condition, not history availability)",
        loadMs: round(loadMs),
        filterMs: quantiles(filterSamples),
        updateMs: quantiles(refreshSamples),
        scroll: {
          steps: 30,
          totalMs: round(scrollMs),
          frameMs: quantiles(scrollRaw.frames),
          maxScrollTop: scrollRaw.maxScrollTop,
          renderedRowsAtBottom: scrollRaw.renderedRowsAtBottom,
          firstRenderedId: scrollRaw.firstRenderedId,
          lastRenderedId: scrollRaw.lastRenderedId,
          domAfterScroll: afterScroll,
        },
        dom: initial,
      });
      await context.close();
    }
  }
  return results;
}

function startCountingProxy(getPhase) {
  const hits = [];
  const server = createHttpServer((req, res) => {
    const path = req.url ?? "/";
    // Pin the origin: a protocol-relative (//host/...) or absolute-form
    // (http://host/...) request target must never retarget the proxy — the
    // forwarded headers include the backend's Authorization. Only an
    // origin-relative path is proxied, and the resolved origin is asserted.
    if (!path.startsWith("/") || path.startsWith("//")) {
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: "counting proxy: only origin-relative paths are proxied" }));
      return;
    }
    hits.push({ phase: getPhase(), method: req.method ?? "GET", path, at: Date.now() });
    const headers = { ...req.headers, host: "api.github.com" };
    // Constant host (never derived from user input): CodeQL's SSRF query does
    // not recognise a validated `new URL(userValue, base)` construction, so
    // the host is pinned here and the path guard above is kept as defence in
    // depth (the forwarded headers include the backend's Authorization).
    const upstream = https.request(
      { hostname: "api.github.com", port: 443, path, method: req.method, headers },
      (upstreamRes) => {
        res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
        upstreamRes.pipe(res);
      },
    );
    upstream.on("error", (error) => {
      if (!res.headersSent) res.writeHead(502, { "content-type": "application/json" });
      res.end(JSON.stringify({ message: `counting proxy failed: ${String(error)}` }));
    });
    req.pipe(upstream);
  });
  return {
    server,
    hits,
    listen: async () => {
      const port = await freePort();
      await new Promise((resolve, reject) => {
        server.once("error", reject);
        server.listen(port, "127.0.0.1", resolve);
      });
      return `http://127.0.0.1:${port}`;
    },
    stop: () => new Promise((resolve) => server.close(() => resolve())),
  };
}

function ghRateLimit() {
  try {
    const raw = execFileSync("gh", ["api", "rate_limit", "--jq", ".resources.core"], { encoding: "utf8", timeout: 15_000 });
    return JSON.parse(raw);
  } catch {
    return null;
  }
}

async function waitLiveReady(page) {
  const feed = page.getByRole("list", { name: /activity feed/i });
  await feed.waitFor({ state: "visible", timeout: 90_000 });
  await feed.locator("> li[data-activity-row-id]").first().waitFor({ state: "visible", timeout: 90_000 });
  await page.waitForFunction(
    () => {
      const coverage = document.querySelector('[data-testid="activity-coverage"]');
      if (!coverage) return false;
      const text = coverage.textContent ?? "";
      return !text.includes("loading coverage") && !document.body.innerText.includes("Loading activity");
    },
    null,
    { timeout: 90_000 },
  );
  await page.waitForTimeout(250);
}

async function measureLiveRefresh(page) {
  const refresh = page.getByRole("button", { name: "Refresh", exact: true });
  await refresh.waitFor({ state: "visible" });
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll("button")].find((entry) => (entry.textContent ?? "").trim() === "Refresh");
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  const beforeTitle = await page.getByTestId("activity-refresh-time").getAttribute("title");
  const start = performance.now();
  await refresh.click();
  await page.waitForFunction(
    (previous) => {
      const label = document.querySelector('[data-testid="activity-refresh-time"]');
      const title = label?.getAttribute("title");
      return typeof title === "string" && title.length > 0 && title !== previous;
    },
    beforeTitle,
    { timeout: 90_000 },
  );
  await page.waitForFunction(() => {
    const button = [...document.querySelectorAll("button")].find((entry) => (entry.textContent ?? "").trim() === "Refresh");
    return button instanceof HTMLButtonElement && !button.disabled;
  });
  return performance.now() - start;
}

async function measureLive(browser) {
  const registryDir = path.join(APP_DIR, "e2e/.results");
  await mkdir(registryDir, { recursive: true });
  const registryPath = path.join(registryDir, `p1d-github-repos-${process.pid}.json`);
  await writeFile(registryPath, JSON.stringify([BASELINE_REPO]));

  let phase = "startup";
  const proxy = startCountingProxy(() => phase);
  const proxyUrl = await proxy.listen();
  const rateLimitBefore = ghRateLimit();
  const vite = await startVite({
    VITE_XTRM_GITHUB: "live",
    XTRM_GITHUB_API_BASE_URL: proxyUrl,
    XTRM_GITHUB_REPOS: registryPath,
  });
  const apiHits = [];
  const result = {
    meta: {
      method: {
        source: "live GitHub API via Console v2 backend, fixture Substrate adapter (10 canned journal rows for xtrm-dev/xtrm)",
        upstream_request_count: "counted by local forwarding proxy between Console backend and https://api.github.com",
        api_request_count: "browser requests to /api/github counted with page.on('request')",
        filter_latency: "time-preset click to committed DOM mutation plus next animation frame",
        update_latency: "Refresh click to settled refresh + Updated label change (includes live GitHub network and server reads)",
      },
      repos: LIVE_REPOS,
      baseline_repo: BASELINE_REPO,
      rate_limit_limit: rateLimitBefore?.limit ?? 5000,
      rate_limit_before: rateLimitBefore,
    },
    baseline_single_repo: {},
    real_multi_repo: {},
  };
  const totalUpstream = () => proxy.hits.length;
  const totalApi = () => apiHits.length;

  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 1 });
  const page = await context.newPage();
  page.on("request", (request) => {
    if (request.url().includes("/api/github")) apiHits.push({ phase, url: request.url() });
  });
  const cdp = await context.newCDPSession(page);
  await cdp.send("Performance.enable");

  try {
    // P0 baseline: single repository route, tracked repo xtrm-dev/xtrm.
    phase = "baseline_initial";
    const baselineStart = performance.now();
    await page.goto(`${vite.url}/rep/${BASELINE_REPO}/code/activity?time=all`);
    await waitLiveReady(page);
    const baselineLoadMs = performance.now() - baselineStart;
    result.baseline_single_repo.initial = {
      upstreamRequests: proxy.hits.filter((hit) => hit.phase === "baseline_initial").length,
      apiRequests: apiHits.filter((hit) => hit.phase === "baseline_initial").length,
      loadMs: round(baselineLoadMs),
      dom: await readDomAndHeap(cdp, page),
    };

    phase = "baseline_refresh_1";
    const beforeBaselineRefreshUp = totalUpstream();
    const beforeBaselineRefreshApi = totalApi();
    const baselineRefreshMs = await measureLiveRefresh(page);
    await delay(250);
    result.baseline_single_repo.refresh = {
      samples: [round(baselineRefreshMs)],
      p50: round(baselineRefreshMs),
      p95: round(baselineRefreshMs),
      upstreamRequests: totalUpstream() - beforeBaselineRefreshUp,
      apiRequests: totalApi() - beforeBaselineRefreshApi,
    };

    // Real multi-repository workload: three tracked public repositories.
    await writeFile(registryPath, JSON.stringify(LIVE_REPOS));
    phase = "multi_initial";
    const multiStart = performance.now();
    await page.goto(`${vite.url}/activity?time=all`);
    await waitLiveReady(page);
    const multiLoadMs = performance.now() - multiStart;
    const multiDom = await readDomAndHeap(cdp, page);

    phase = "multi_filter";
    const filterSamples = [];
    for (let i = 0; i < FILTER_SAMPLES; i += 1) {
      const target = i % 2 === 0 ? "Last 30d" : "All available";
      const sample = await measureTimeFilter(page, target);
      if (sample.timedOut) throw new Error(`live filter timed out on ${target}`);
      filterSamples.push(sample.ms);
    }
    const filterUpstream = proxy.hits.filter((hit) => hit.phase === "multi_filter").length;

    phase = "multi_scroll";
    const scrollRaw = await measureScroll(page);
    const afterScroll = await readDomAndHeap(cdp, page);

    const refreshSamples = [];
    const refreshDetails = [];
    for (let i = 0; i < LIVE_REFRESH_SAMPLES; i += 1) {
      phase = `multi_refresh_${i + 1}`;
      const beforeUp = totalUpstream();
      const beforeApi = totalApi();
      const ms = await measureLiveRefresh(page);
      await delay(200);
      const upstreamRequests = totalUpstream() - beforeUp;
      const apiRequests = totalApi() - beforeApi;
      refreshSamples.push(ms);
      refreshDetails.push({ sample: i + 1, ms: round(ms), upstreamRequests, apiRequests });
    }

    const multiTabs = await page.evaluate(() =>
      [...document.querySelectorAll('[role="tablist"][aria-label="Activity source"] [role="tab"]')].map((tab) => (tab.textContent ?? "").trim()),
    );
    result.real_multi_repo = {
      initial: {
        repoList: LIVE_REPOS,
        upstreamRequests: proxy.hits.filter((hit) => hit.phase === "multi_initial").length,
        apiRequests: apiHits.filter((hit) => hit.phase === "multi_initial").length,
        loadMs: round(multiLoadMs),
        tabs: multiTabs,
        dom: multiDom,
        scroll: {
          steps: 30,
          frameMs: quantiles(scrollRaw.frames),
          maxScrollTop: scrollRaw.maxScrollTop,
          renderedRowsAtBottom: scrollRaw.renderedRowsAtBottom,
          firstRenderedId: scrollRaw.firstRenderedId,
          lastRenderedId: scrollRaw.lastRenderedId,
          domAfterScroll: afterScroll,
        },
      },
      filter: {
        samples: quantiles(filterSamples),
        upstreamRequestsDuringFilter: filterUpstream,
      },
      refresh: {
        samples: quantiles(refreshSamples),
        details: refreshDetails,
        meanUpstreamRequests: round(refreshDetails.reduce((sum, item) => sum + item.upstreamRequests, 0) / refreshDetails.length, 1),
        meanApiRequests: round(refreshDetails.reduce((sum, item) => sum + item.apiRequests, 0) / refreshDetails.length, 1),
      },
    };
    result.rate_limit = { before: rateLimitBefore, after: ghRateLimit() };
  } finally {
    await context.close();
    await vite.stop();
    await proxy.stop();
    try {
      await writeFile(registryPath, JSON.stringify(LIVE_REPOS));
    } catch {
      // registry temp file is under ignored e2e/.results
    }
  }
  return result;
}

async function main() {
  const browser = await chromium.launch({ headless: true, args: ["--enable-precise-memory-info"] });
  let payload;
  try {
    const meta = {
      issue: "XTRM-1371",
      generated_at: nowIso(),
      mode: MODE,
      viewport: "1440x900",
      browser: `chromium ${browser.version()}`,
      machine: machineMeta(),
    };
    if (MODE === "synthetic") {
      const vite = await startVite({});
      try {
        payload = {
          meta: {
            ...meta,
            method: {
              source: "synthetic fixture journal events (test condition, not history availability); fixture GitHub activity rows emptied via fixtureActivityOnly=1", 
              global_route: "/activity?time=all&type=journal&fixtureActivityEvents=N&fixtureActivityBump=1&fixtureActivityOnly=1",
              baseline_route: "/rep/xtrm-dev/xtrm/code/activity?time=all&fixtureActivityEvents=N&fixtureActivityBump=1&fixtureActivityOnly=1 with Substrate source selected (P0 baseline)",
              fixture_activity_only: "tracked repository list remains (5 fixture repos) but GitHub activity rows are empty so the measured dataset is exactly N synthetic normalized events",
              filter_latency: "time-preset click to committed DOM mutation plus next animation frame (n=20)",
              update_latency: "Refresh click to new row/tab-count DOM mutation plus next animation frame (n=20, local fixture)",
              scroll: "30 programmatic scroll steps across feed height, rAF frame deltas",
              heap: "Chromium CDP HeapProfiler.collectGarbage then Performance.getMetrics JSHeapUsedSize (retained heap, MB), read before and after scroll",
            },
            warmup: "Each route/size opens a fresh browser context and loads Vite-cached modules",
          },
          ...(await measureSynthetic(browser, vite.url)),
        };
      } finally {
        await vite.stop();
      }
    } else if (MODE === "live") {
      const live = await measureLive(browser);
      payload = {
        meta: { ...meta, ...live.meta },
        baseline_single_repo: live.baseline_single_repo,
        real_multi_repo: live.real_multi_repo,
        rate_limit: live.rate_limit,
      };
    } else {
      throw new Error(`unknown mode: ${MODE}`);
    }
  } finally {
    await browser.close();
  }
  payload.meta.generated_at = nowIso();
  await mkdir(path.dirname(OUT_PATH), { recursive: true });
  await writeFile(OUT_PATH, `${JSON.stringify(payload, null, 2)}\n`);
  console.log(`wrote ${OUT_PATH}`);
  console.log(JSON.stringify(payload.meta, null, 2));
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
