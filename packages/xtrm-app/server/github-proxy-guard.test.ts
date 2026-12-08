// The retirement guard (XTRM-1276). Console v2 must serve `/api/github` in-process: a proxy to
// Console v1 is what forced its 41 GB forensic store to stay running, and a file-backed GitHub store
// inside v2 would invite the same bleed back. Both are cheap to reintroduce by accident and
// expensive to notice, so this test reads the real `vite.config.ts` and the real server sources and
// fails on either shape.

import { readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import configExport from "../vite.config.ts";

const APP_DIR = resolve(dirname(fileURLToPath(import.meta.url)), "..");

type ProxyMap = Record<string, unknown> | undefined;

interface ServeConfig {
  proxy?: ProxyMap;
  plugins?: Array<{ name?: string }>;
}

/** `defineConfig` accepts an object or a factory; both are read here so neither shape escapes. */
async function resolvedConfig(): Promise<{ server: ServeConfig; preview: ServeConfig; plugins: Array<{ name?: string }> }> {
  const candidate = configExport as unknown;
  const config = typeof candidate === "function" ? await (candidate as (env: { command: string; mode: string }) => Promise<unknown> | unknown)({ command: "serve", mode: "development" }) : candidate;
  const shaped = config as { server?: ServeConfig; preview?: ServeConfig; plugins?: Array<{ name?: string }> };
  return { server: shaped.server ?? {}, preview: shaped.preview ?? {}, plugins: shaped.plugins ?? [] };
}

/** Every `/api/*` proxy target a serve mode declares, so the guard names what it found. */
function proxyTargets(config: ServeConfig): string[] {
  return Object.entries(config.proxy ?? {}).map(([path, value]) => {
    const target = value && typeof value === "object" ? (value as { target?: unknown }).target : value;
    return `${path} -> ${typeof target === "string" ? target : JSON.stringify(target)}`;
  });
}

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "dist") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) out.push(...sourceFiles(path));
    else if (/\.(ts|tsx|mjs|js)$/.test(entry)) out.push(path);
  }
  return out;
}

const CODE_DIRS = ["server", "src", "scripts"].map((dir) => join(APP_DIR, dir));
/** Production sources only: a test may name the pattern it forbids. */
const isTestFile = (path: string): boolean => /\.test\.(ts|tsx)$/.test(path);
const codeFiles = [join(APP_DIR, "vite.config.ts"), ...CODE_DIRS.flatMap(sourceFiles).filter((path) => !isTestFile(path))];

describe("the /api/github proxy is gone", () => {
  it("declares no /api/github proxy target in server or preview", async () => {
    const { server, preview } = await resolvedConfig();
    for (const [mode, config] of [
      ["server", server],
      ["preview", preview],
    ] as const) {
      expect(config.proxy?.["/api/github"], `${mode}.proxy["/api/github"]`).toBeUndefined();
      const proxied = proxyTargets(config).filter((entry) => entry.startsWith("/api/github"));
      expect(proxied, `${mode}.proxy`).toEqual([]);
      // Any proxy at all now means a route left the process; the plugin set covers every /api surface.
      expect(proxyTargets(config), `${mode}.proxy`).toEqual([]);
    }
  });

  it("registers the in-process GitHub plugin, so removing the proxy did not remove the surface", async () => {
    const { plugins } = await resolvedConfig();
    expect(plugins.map((plugin) => plugin.name)).toContain("xtrm-github");
  });

  it("names no v1 port", () => {
    for (const file of codeFiles) {
      expect(/:\s*3030\b/.test(readFileSync(file, "utf8")), `${relative(APP_DIR, file)} names port 3030`).toBe(false);
    }
  });
});

describe("v2 keeps no file-backed GitHub store", () => {
  const GITHUB_SOURCES = ["server/github-api.ts", "server/github-registry.ts"];

  it("opens no sqlite database and no writable store", () => {
    for (const name of GITHUB_SOURCES) {
      const source = readFileSync(join(APP_DIR, name), "utf8");
      for (const shape of ["node:sqlite", "DatabaseSync", ".sqlite", ".db", "writeFileSync", "appendFileSync", "createWriteStream", "node:fs/promises"]) {
        expect(source.includes(shape), `${name} uses ${shape}`).toBe(false);
      }
    }
  });

  it("reads only the registry file, through a read-only path", () => {
    const registry = readFileSync(join(APP_DIR, "server/github-registry.ts"), "utf8");
    // The one fs import the registry is allowed: a read of the operator's config file.
    expect(registry).toContain('import { readFileSync } from "node:fs"');
    expect(registry.includes("readFileSync(")).toBe(true);
  });
});

describe("per-user sign-in keeps one credential file and no data store", () => {
  const source = readFileSync(join(APP_DIR, "server/github-auth.ts"), "utf8");

  it("opens no sqlite database and no second store", () => {
    for (const shape of ["node:sqlite", "DatabaseSync", ".sqlite", ".db", "appendFileSync", "createWriteStream"]) {
      expect(source.includes(shape), `server/github-auth.ts uses ${shape}`).toBe(false);
    }
  });

  it("writes exactly the token file, nowhere else", () => {
    // A user token is the one thing this module persists (XTRM-404 CONSTRAINTS); repository, PR or
    // issue data must never join it, which is what the "no file-backed store" rule above protects.
    expect(source.match(/writeFile\(/g)?.length).toBe(1);
    expect(source).toContain("await writeStore(tokenFile, record)");
    expect(source).toContain("await writeFile(file, ");
  });
});
