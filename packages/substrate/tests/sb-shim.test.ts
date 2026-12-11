// Stable `sb` shim + shadow-aware enrollment (XTRM-1297).
//
// The shim is the product fix for PATH losing `sb` when an fnm multishell
// directory is collected: it resolves the entry from the node installation and
// needs no node on PATH. These tests drive the real shim script (never a
// reimplementation) against fake node prefixes, and drive the enrollment check
// against a decoy /usr/bin/sb-style binary and against the shim.

import { describe, it, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { SB_SHIM_MARKER, isSbShimFile, resolveSbEntry, sbShimPath, sbShimSource, writeSbShim } from "../integrations/sb-shim.ts";
import { checkSbEnrolled, checkSbShim } from "../integrations/setup.ts";

// The shim needs printf/ls/dirname from PATH; it must not need node.
const BASE_PATH = "/usr/bin:/bin";
const SETUP_TS = new URL("../integrations/setup.ts", import.meta.url).pathname;
const VERSION_SCRIPT = "#!/bin/sh\nprintf 'sb 9.9.9\\n'\n";

// Local temp dirs: this file imports only setup.ts/sb-shim.ts, so it runs
// without the package's installed deps. The suite wrapper owns the root when
// SUBSTRATE_TEST_TMP is set (CORE-2612).
const suiteTmp = process.env["SUBSTRATE_TEST_TMP"] ?? null;
const created: string[] = [];
function tempDir(prefix: string): string {
  const dir = mkdtempSync(join(suiteTmp ?? tmpdir(), prefix));
  created.push(dir);
  return dir;
}
after(() => {
  for (const dir of created) rmSync(dir, { recursive: true, force: true });
});

function script(path: string, body: string): string {
  writeFileSync(path, body);
  chmodSync(path, 0o755);
  return path;
}

// A stand-in for node: runs the resolved entry through /bin/sh. It proves the
// shim executes the OWNING node with the resolved entry and the caller's argv.
function fakeNode(prefix: string): string {
  mkdirSync(join(prefix, "bin"), { recursive: true });
  return script(join(prefix, "bin", "node"), "#!/bin/sh\nexec /bin/sh \"$@\"\n");
}

function install(prefix: string, entryRel: "dist/cli/sb-ux.js" | "cli/sb-ux.ts" = "dist/cli/sb-ux.js"): string {
  const pkg = join(prefix, "lib", "node_modules", "@jaggerxtrm", "substrate");
  mkdirSync(dirname(join(pkg, entryRel)), { recursive: true });
  mkdirSync(join(pkg, "node_modules"), { recursive: true });
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@jaggerxtrm/substrate", bin: { sb: "cli/sb-ux.ts" } }));
  script(join(pkg, entryRel), VERSION_SCRIPT);
  return pkg;
}

function runShim(shim: string, args: string[], env: Record<string, string>): { status: number | null; stdout: string; stderr: string } {
  const r = spawnSync(shim, args, { encoding: "utf8", env });
  return { status: r.status, stdout: r.stdout, stderr: r.stderr };
}

describe("sb shim writer (XTRM-1297)", () => {
  it("writes an executable shim at <home>/.local/bin/sb and is idempotent", () => {
    const home = tempDir("sb-shim-write-");
    const path = sbShimPath(home);
    assert.equal(path, join(home, ".local", "bin", "sb"));
    const first = writeSbShim({ home });
    assert.equal(first.status, "written");
    assert.ok(existsSync(path));
    assert.equal(readFileSync(path, "utf8"), sbShimSource());
    assert.ok(isSbShimFile(path), "the shim carries its marker");
    assert.equal(statSync(path).mode & 0o777, 0o755, "the shim must be executable");
    const second = writeSbShim({ home });
    assert.equal(second.status, "unchanged", "matching content is a no-op");
  });

  it("refuses to clobber a file it did not write, and replaces it with force", () => {
    const home = tempDir("sb-shim-refuse-");
    const path = sbShimPath(home);
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(path, "#!/bin/sh\necho not-ours\n");
    const refused = writeSbShim({ home });
    assert.equal(refused.status, "refused");
    assert.match(refused.reason ?? "", /--force/);
    assert.equal(readFileSync(path, "utf8"), "#!/bin/sh\necho not-ours\n", "a foreign file must survive");
    const forced = writeSbShim({ home, force: true });
    assert.equal(forced.status, "written");
    assert.ok(isSbShimFile(path));
  });

  it("honours an explicit binDir instead of a hardcoded path", () => {
    const home = tempDir("sb-shim-home-");
    const binDir = tempDir("sb-shim-bindir-");
    const result = writeSbShim({ home, binDir });
    assert.equal(result.path, join(binDir, "sb"));
    assert.ok(existsSync(result.path));
    assert.ok(!existsSync(sbShimPath(home)));
  });
});

describe("sb shim runtime resolution (XTRM-1297)", () => {
  it("resolves via the owning node's prefix and runs that node", () => {
    const prefix = tempDir("sb-shim-prefix-");
    install(prefix, "dist/cli/sb-ux.js");
    const node = fakeNode(prefix);
    const home = tempDir("sb-shim-home-");
    writeSbShim({ home });
    const r = runShim(sbShimPath(home), ["--version"], { HOME: home, PATH: BASE_PATH, SB_NODE: node });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /sb 9\.9\.9/);
  });

  it("falls back to the source entry in the same prefix (no dist)", () => {
    const prefix = tempDir("sb-shim-src-");
    const pkg = install(prefix, "cli/sb-ux.ts");
    assert.ok(!existsSync(join(pkg, "dist")));
    const node = fakeNode(prefix);
    const home = tempDir("sb-shim-home-");
    writeSbShim({ home });
    const r = runShim(sbShimPath(home), ["--version"], { HOME: home, PATH: BASE_PATH, SB_NODE: node });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /sb 9\.9\.9/);
  });

  it("resolves via another fnm node version when the current node does not own the install", () => {
    const home = tempDir("sb-shim-fnm-");
    const otherPrefix = join(home, ".local", "share", "fnm", "node-versions", "v20.0.0", "installation");
    install(otherPrefix, "dist/cli/sb-ux.js");
    fakeNode(otherPrefix);
    // A current node whose own prefix has no install, so resolution must fall
    // through to the version directories.
    const currentPrefix = tempDir("sb-shim-current-");
    const currentNode = fakeNode(currentPrefix);
    const currentBin = tempDir("sb-shim-current-bin-");
    script(join(currentBin, "node"), `#!/bin/sh\nexec "${currentNode}" "$@"\n`);
    writeSbShim({ home });
    const r = runShim(sbShimPath(home), ["--version"], { HOME: home, PATH: `${currentBin}:${BASE_PATH}` });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /sb 9\.9\.9/);
  });

  it("resolves via npm root -g as the last resort", () => {
    const prefix = tempDir("sb-shim-npmroot-");
    install(prefix, "dist/cli/sb-ux.js");
    fakeNode(prefix);
    const otherPrefix = tempDir("sb-shim-othernode-");
    const otherNode = fakeNode(otherPrefix);
    const bindir = tempDir("sb-shim-fakebin-");
    script(join(bindir, "npm"), `#!/bin/sh\nprintf '%s\\n' '${join(prefix, "lib", "node_modules")}'\n`);
    const home = tempDir("sb-shim-home-");
    writeSbShim({ home });
    const r = runShim(sbShimPath(home), ["--version"], { HOME: home, PATH: `${bindir}:${BASE_PATH}`, SB_NODE: otherNode });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /sb 9\.9\.9/);
  });

  it("exits 1 with a clear message when nothing resolves", () => {
    const prefix = tempDir("sb-shim-empty-");
    const node = fakeNode(prefix);
    const bindir = tempDir("sb-shim-nonpm-");
    script(join(bindir, "npm"), "#!/bin/sh\nexit 1\n");
    const home = tempDir("sb-shim-home-");
    writeSbShim({ home });
    const r = runShim(sbShimPath(home), ["--version"], { HOME: home, PATH: `${bindir}:${BASE_PATH}`, SB_NODE: node });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /cannot find the Substrate CLI/);
    assert.match(r.stderr, /SB_SUBSTRATE_ENTRY/);
  });

  it("runs with only the shim bin dir and /usr/bin on PATH", () => {
    const home = tempDir("sb-shim-minpath-");
    writeSbShim({ home });
    const entry = script(join(tempDir("sb-shim-entry-"), "sb-ux.js"), VERSION_SCRIPT);
    const r = runShim(sbShimPath(home), ["--version"], {
      HOME: home,
      PATH: `${join(home, ".local", "bin")}:/usr/bin:/bin`,
      SB_SUBSTRATE_ENTRY: entry,
      SB_NODE: "/bin/sh",
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /sb 9\.9\.9/);
  });

  it("mirrors the shim's resolution for the enrollment check", () => {
    const prefix = tempDir("sb-shim-mirror-");
    const pkg = install(prefix, "dist/cli/sb-ux.js");
    const node = fakeNode(prefix);
    const resolved = resolveSbEntry({ home: tempDir("sb-shim-home-"), env: { SB_NODE: node }, allowNpmRoot: false });
    assert.ok(resolved);
    assert.equal(resolved.entry, join(pkg, "dist", "cli", "sb-ux.js"));
    assert.ok(resolved.node && resolved.node.endsWith(join("bin", "node")));
  });
});

describe("enrollment refuses a shadowing sb (XTRM-1297)", () => {
  it("fails on a decoy first on PATH, naming the decoy, and passes with the shim first", () => {
    const prefix = tempDir("sb-enroll-prefix-");
    const pkg = install(prefix, "dist/cli/sb-ux.js");
    const node = fakeNode(prefix);
    const home = tempDir("sb-enroll-home-");
    const decoyBin = tempDir("sb-enroll-decoy-");
    const decoy = script(join(decoyBin, "sb"), "#!/bin/sh\nprintf 'sb (lrzsz) 0.12.20\\n'\n");
    const savedPath = process.env["PATH"];
    const savedNode = process.env["SB_NODE"];
    try {
      process.env["PATH"] = `${decoyBin}:${BASE_PATH}`;
      delete process.env["SB_NODE"];
      const decoyed = checkSbEnrolled(pkg, home);
      assert.equal(decoyed.ok, false, "a non-substrate sb must not enroll");
      assert.ok(decoyed.detail?.includes(decoy), `detail must name the decoy: ${decoyed.detail}`);
      assert.match(decoyed.detail ?? "", /not the Substrate CLI/);
      assert.match(decoyed.detail ?? "", /lrzsz/);

      writeSbShim({ home });
      assert.equal(writeSbShim({ home }).status, "unchanged");
      process.env["PATH"] = `${join(home, ".local", "bin")}:${decoyBin}:${BASE_PATH}`;
      process.env["SB_NODE"] = node;
      const shimmed = checkSbEnrolled(pkg, home);
      assert.equal(shimmed.ok, true, shimmed.detail);
      assert.match(shimmed.detail ?? "", /substrate shim/);
      assert.equal(checkSbShim(pkg, home).ok, true);
    } finally {
      if (savedPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = savedPath;
      if (savedNode === undefined) delete process.env["SB_NODE"];
      else process.env["SB_NODE"] = savedNode;
    }
  });

  it("fails closed when no shim is installed, and when the shim path is foreign", () => {
    const prefix = tempDir("sb-enroll-noshim-prefix-");
    const pkg = install(prefix);
    const home = tempDir("sb-enroll-noshim-home-");
    const missing = checkSbShim(pkg, home);
    assert.equal(missing.ok, false);
    assert.match(missing.detail ?? "", /no stable sb shim/);
    mkdirSync(join(home, ".local", "bin"), { recursive: true });
    writeFileSync(sbShimPath(home), "#!/bin/sh\necho foreign\n");
    const foreign = checkSbShim(pkg, home);
    assert.equal(foreign.ok, false);
    assert.match(foreign.detail ?? "", new RegExp(SB_SHIM_MARKER.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")));
  });
});

describe("setup.ts shim action (XTRM-1297)", () => {
  it("writes the shim via the CLI verb and is idempotent", () => {
    const home = tempDir("sb-shim-cli-");
    const first = spawnSync("node", [SETUP_TS, "shim", "--home", home, "--json"], { encoding: "utf8" });
    assert.equal(first.status, 0, first.stderr);
    const parsed = JSON.parse(first.stdout) as { action: string; status: string; path: string };
    assert.equal(parsed.action, "shim");
    assert.equal(parsed.status, "written");
    assert.equal(parsed.path, sbShimPath(home));
    const second = spawnSync("node", [SETUP_TS, "shim", "--home", home, "--json"], { encoding: "utf8" });
    assert.equal(second.status, 0, second.stderr);
    assert.equal((JSON.parse(second.stdout) as { status: string }).status, "unchanged");
  });

  it("--help prints usage and writes nothing", () => {
    const home = tempDir("sb-shim-help-");
    const r = spawnSync("node", [SETUP_TS, "shim", "--help"], { encoding: "utf8", env: { ...process.env, HOME: home } });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /usage: node integrations\/setup\.ts shim/);
    assert.ok(!existsSync(sbShimPath(home)), "--help must not write the shim");
  });

  it("an unknown flag exits 2 and writes nothing instead of using the default path", () => {
    const home = tempDir("sb-shim-unknown-");
    const r = spawnSync("node", [SETUP_TS, "shim", "--binDir", join(home, "wrong"), "--json"], {
      encoding: "utf8",
      env: { ...process.env, HOME: home },
    });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /unknown argument --binDir/);
    assert.ok(!existsSync(sbShimPath(home)), "a mistyped flag must not write to the default path");
  });

  it("a missing flag value exits 2 and writes nothing", () => {
    const home = tempDir("sb-shim-novalue-");
    const r = spawnSync("node", [SETUP_TS, "shim", "--home"], { encoding: "utf8", env: { ...process.env, HOME: home } });
    assert.equal(r.status, 2, r.stderr);
    assert.match(r.stderr, /--home requires a path value/);
    assert.ok(!existsSync(sbShimPath(home)), "a missing value must not write the shim");
  });
});
