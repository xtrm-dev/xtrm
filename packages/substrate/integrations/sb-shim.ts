// Stable `sb` shim (XTRM-1297).
//
// Why: the substrate CLI is reached through node's global bin directory, which
// on a developer host is an fnm "multishell" directory
// (/run/user/<uid>/fnm_multishells/<id>/bin/sb). Those directories are
// transient — one per shell, pruned at any time — so PATH loses `sb` in cron
// jobs, systemd units, non-login shells and any shell whose multishell was
// collected. When `sb` drops out of PATH it falls through to /usr/bin/sb,
// GNU lrzsz's ZMODEM "send batch" command: a different program that accepts
// the argv and silently does something else.
//
// The shim resolves the entry point from the node installation itself, so
// `sb` works in every shell and never needs node on PATH. It is written to a
// stable, caller-supplied bin directory (default <home>/.local/bin, the same
// convention the gh shim uses) and carries SB_SHIM_MARKER so the writer never
// clobbers a file it did not write.
//
// Overrides honoured by the shim: SB_SUBSTRATE_ENTRY (path to sb-ux), SB_NODE
// (node binary). The writer honours home/binDir/force only; it takes no
// hardcoded path.

import { execFileSync } from "node:child_process";
import { accessSync, chmodSync, constants, existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { homedir } from "node:os";

export const SB_SHIM_MARKER = "xtrm-sb-shim v1";

// The published artifact ships dist/cli/sb-ux.js; a source checkout installs
// the TypeScript entry (cli/sb-ux.ts). The shim prefers the built entry and
// falls back to the source entry so an enrollment of a checkout also works.
const ENTRY_RELATIVES = ["dist/cli/sb-ux.js", "cli/sb-ux.ts"] as const;
const SUBSTRATE_PACKAGE = "@jaggerxtrm/substrate";

const SHIM_SOURCE = `#!/bin/sh
# ${SB_SHIM_MARKER} — stable entry point for the Substrate CLI.
#
# The CLI normally lives under a node installation and is reached through an
# fnm "multishell" bin directory. Those directories are transient, so \`sb\`
# drops out of PATH in cron jobs, systemd units, non-login shells and any shell
# whose multishell was collected — and then falls through to /usr/bin/sb, GNU
# lrzsz's ZMODEM "send batch" command. This shim resolves the entry point from
# the node installation itself and runs it on the node that owns the install,
# so \`sb\` works in every shell and needs no node on PATH.
#
# Overrides: SB_SUBSTRATE_ENTRY (path to sb-ux), SB_NODE (node binary).
set -eu

entry_under() {
    for rel in dist/cli/sb-ux.js cli/sb-ux.ts; do
        candidate="$1/lib/node_modules/${SUBSTRATE_PACKAGE}/$rel"
        if [ -f "$candidate" ]; then
            printf '%s' "$candidate"
            return 0
        fi
    done
    return 1
}

find_entry() {
    if [ -n "\${SB_SUBSTRATE_ENTRY:-}" ]; then
        printf '%s' "$SB_SUBSTRATE_ENTRY"
        return 0
    fi

    node_bin=\${SB_NODE:-}
    if [ -z "$node_bin" ]; then
        for probe in "$HOME/.local/share/fnm/aliases/default/bin/node" "$(command -v node 2>/dev/null || true)"; do
            if [ -n "$probe" ] && [ -x "$probe" ]; then
                node_bin=$probe
                break
            fi
        done
    fi
    if [ -n "$node_bin" ]; then
        real=$(readlink -f "$node_bin" 2>/dev/null || printf '%s' "$node_bin")
        if entry=$(entry_under "$(dirname "$(dirname "$real")")"); then
            printf '%s' "$entry"
            return 0
        fi
    fi

    # Another fnm node version may own the install (a default-version bump).
    for version in $(ls -1dt "$HOME"/.local/share/fnm/node-versions/*/installation 2>/dev/null); do
        if entry=$(entry_under "$version"); then
            printf '%s' "$entry"
            return 0
        fi
    done

    # Last resort: ask npm for its global root.
    root=$(npm root -g 2>/dev/null || true)
    if [ -n "$root" ]; then
        if entry=$(entry_under "$(dirname "$(dirname "$root")")"); then
            printf '%s' "$entry"
            return 0
        fi
    fi

    return 1
}

if ! entry=$(find_entry); then
    printf '%s\\n' 'sb: cannot find the Substrate CLI (${SUBSTRATE_PACKAGE}).' \\
        '    Set SB_SUBSTRATE_ENTRY to .../substrate/dist/cli/sb-ux.js (or cli/sb-ux.ts),' \\
        '    or SB_NODE to a node binary, or reinstall: npm i -g ${SUBSTRATE_PACKAGE}' >&2
    exit 1
fi

# Prefer the node that owns the installation, so the CLI never runs on a node
# whose globals differ from the tree it lives in.
owner_prefix=\${entry%%/lib/node_modules/*}
if [ -x "$owner_prefix/bin/node" ]; then
    node_bin=$owner_prefix/bin/node
elif [ -n "\${SB_NODE:-}" ] && [ -x "\${SB_NODE}" ]; then
    node_bin=$SB_NODE
else
    node_bin=$(command -v node 2>/dev/null || true)
fi
if [ -z "$node_bin" ]; then
    printf '%s\\n' "sb: found $entry but no node binary to run it (set SB_NODE)" >&2
    exit 1
fi

exec "$node_bin" "$entry" "$@"
`;

export interface ShimWrite {
  path: string;
  status: "written" | "unchanged" | "refused";
  reason?: string;
}

export function sbShimSource(): string {
  return SHIM_SOURCE;
}

// Default <home>/.local/bin/sb; binDir overrides the directory (the gh shim's
// convention). The caller supplies both, never a hardcoded host path.
export function sbShimPath(home: string = homedir(), binDir?: string): string {
  return join(binDir ?? join(home, ".local", "bin"), "sb");
}

export function isSbShimFile(path: string): boolean {
  try {
    // Bounded read: PATH may hold an arbitrary binary, never a shim.
    return readFileSync(path).subarray(0, 4096).toString("utf8").includes(SB_SHIM_MARKER);
  } catch {
    return false;
  }
}

// Idempotent: identical content is a no-op, and a file this writer did not
// create is refused unless the caller passes an explicit force.
export function writeSbShim(options: { home?: string; binDir?: string; force?: boolean } = {}): ShimWrite {
  const path = sbShimPath(options.home ?? homedir(), options.binDir);
  const content = sbShimSource();
  if (existsSync(path)) {
    let current: string | null = null;
    try {
      current = readFileSync(path, "utf8");
    } catch {
      current = null;
    }
    if (current === content) return { path, status: "unchanged" };
    if (current === null || !current.includes(SB_SHIM_MARKER)) {
      if (options.force !== true) {
        return { path, status: "refused", reason: `${path} exists and was not written by the substrate shim; pass --force to replace it` };
      }
    }
  }
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, content, { mode: 0o755 });
  // writeFileSync mode is masked by umask; the shim must always be executable.
  chmodSync(path, 0o755);
  return { path, status: "written" };
}

// -- resolution mirror of the shim (used by the enrollment check) -------------

export interface SbEntryResolution {
  entry: string;
  node: string | null;
}

function isExecutableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

function realpathOr(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
}

function entryUnder(prefix: string): string | null {
  for (const rel of ENTRY_RELATIVES) {
    const candidate = join(prefix, "lib", "node_modules", SUBSTRATE_PACKAGE, rel);
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

function nodeOnPath(pathEnv: string): string | null {
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "node");
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

export function resolveSbNode(env: NodeJS.ProcessEnv = process.env, home: string = homedir()): string | null {
  const explicit = env["SB_NODE"];
  if (explicit && isExecutableFile(explicit)) return explicit;
  const fnmDefault = join(home, ".local", "share", "fnm", "aliases", "default", "bin", "node");
  if (isExecutableFile(fnmDefault)) return fnmDefault;
  return nodeOnPath(env["PATH"] ?? "");
}

// The TS mirror of the shim's find_entry. It answers what the shipped shim
// would resolve, so the enrollment check can prove the shim targets this
// checkout without parsing shell output.
export function resolveSbEntry(options: { home?: string; env?: NodeJS.ProcessEnv; allowNpmRoot?: boolean } = {}): SbEntryResolution | null {
  const home = options.home ?? homedir();
  const env = options.env ?? process.env;
  const explicit = env["SB_SUBSTRATE_ENTRY"];
  if (explicit) {
    if (!existsSync(explicit)) return null;
    return { entry: explicit, node: resolveSbNode(env, home) };
  }
  const node = resolveSbNode(env, home);
  if (node) {
    const entry = entryUnder(dirname(dirname(realpathOr(node))));
    if (entry) return { entry, node };
  }
  const versions = join(home, ".local", "share", "fnm", "node-versions");
  let versionDirs: string[] = [];
  try {
    versionDirs = readdirSync(versions);
  } catch {
    versionDirs = [];
  }
  const newestFirst = versionDirs
    .map((name) => ({ name, mtime: statMtime(join(versions, name)) }))
    .sort((a, b) => b.mtime - a.mtime || a.name.localeCompare(b.name));
  for (const version of newestFirst) {
    const prefix = join(versions, version.name, "installation");
    const entry = entryUnder(prefix);
    if (entry) {
      const ownerNode = join(prefix, "bin", "node");
      return { entry, node: isExecutableFile(ownerNode) ? ownerNode : node };
    }
  }
  if (options.allowNpmRoot !== false) {
    try {
      const root = execFileSync("npm", ["root", "-g"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] }).trim();
      if (root) {
        const entry = entryUnder(dirname(dirname(root)));
        if (entry) return { entry, node };
      }
    } catch {
      // no npm on PATH, or it failed — no further fallback
    }
  }
  return null;
}

function statMtime(path: string): number {
  try {
    return statSync(path).mtimeMs;
  } catch {
    return 0;
  }
}

// The package root of a resolved entry: <prefix>/lib/node_modules/<pkg> for an
// installed copy, or the entry's own package directory for an override.
export function entryPackageRoot(entry: string): string {
  const marker = `/lib/node_modules/${SUBSTRATE_PACKAGE}/`;
  const at = entry.indexOf(marker);
  if (at >= 0) return entry.slice(0, at + marker.length - 1);
  return dirname(dirname(entry));
}

// -- PATH identity -------------------------------------------------------------

export interface SbBinaryIdentity {
  path: string;
  kind: string;
  version: string | null;
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0]?.trim().slice(0, 200) ?? "";
}

export function sbBinaryIdentity(path: string): SbBinaryIdentity {
  let kind = "file";
  try {
    const head = readFileSync(path).subarray(0, 64).toString("latin1");
    if (head.startsWith("\x7fELF")) kind = "ELF binary";
    else if (head.startsWith("#!")) {
      const interp = head.slice(2).split("\n", 1)[0]?.trim() ?? "";
      kind = interp ? `script (${interp})` : "script";
    }
  } catch {
    kind = "unreadable file";
  }
  let version: string | null = null;
  try {
    const out = execFileSync(path, ["--version"], { encoding: "utf8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"] });
    version = firstLine(out) || null;
  } catch {
    version = null;
  }
  return { path, kind, version };
}

// True when the binary identifies itself as the Substrate CLI (its version
// line is `sb <semver>`), never when it identifies as GNU lrzsz.
export function looksLikeSubstrate(identity: SbBinaryIdentity): boolean {
  const version = identity.version;
  if (version === null) return false;
  return /^sb \d+\.\d+\.\d+/.test(version) && !/lrzsz/i.test(version);
}

export function findSbOnPath(pathEnv: string = process.env["PATH"] ?? ""): string | null {
  for (const dir of pathEnv.split(":")) {
    if (!dir) continue;
    const candidate = join(dir, "sb");
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

// The offending PATH `sb` when it is not the shim and does not identify as the
// Substrate CLI; null when `sb` is absent, the shim, or a real substrate entry.
export function shadowingSb(env: NodeJS.ProcessEnv = process.env): string | null {
  const found = findSbOnPath(env["PATH"] ?? "");
  if (found === null) return null;
  if (isSbShimFile(found)) return null;
  if (looksLikeSubstrate(sbBinaryIdentity(found))) return null;
  return found;
}
