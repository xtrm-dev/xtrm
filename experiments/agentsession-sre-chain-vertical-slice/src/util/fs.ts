import * as fs from "node:fs";
import * as fsp from "node:fs/promises";
import * as crypto from "node:crypto";

/**
 * Read and hash helpers for files the chain does not own: evidence bodies,
 * sidecar JSON (run inputs, specialist bindings), the activity log.
 *
 * The authoritative run record lives in the durable substrate
 * (`src/chain/durable.ts`, ADR-010 §1), and the atomic-write and
 * append-with-mutex machinery that used to live here is gone from this module:
 * the substrate's commits replace it. The two write helpers below remain only
 * as the single forwarding point for sidecar files the substrate does not
 * own, so their one implementation stays in the adapter module.
 */

export { writeSidecarJson as writeJsonAtomic, appendSidecarJsonl as appendJsonl } from "../chain/durable.ts";

export async function readJsonl<T>(target: string): Promise<T[]> {
  if (!fs.existsSync(target)) return [];
  const raw = await fsp.readFile(target, "utf8");
  const out: T[] = [];
  for (const line of raw.split("\n")) {
    const t = line.trim();
    if (!t) continue;
    try {
      out.push(JSON.parse(t) as T);
    } catch {
      // skip malformed authoritative-line? — record as forensic event upstream
    }
  }
  return out;
}

export async function readJsonSafe<T>(target: string): Promise<T | null> {
  try {
    const raw = await fsp.readFile(target, "utf8");
    return JSON.parse(raw) as T;
  } catch (e: any) {
    if (e?.code === "ENOENT") return null;
    throw e;
  }
}

export async function ensureDir(p: string): Promise<void> {
  await fsp.mkdir(p, { recursive: true });
}

export function sha256File(p: string): string {
  return crypto.createHash("sha256").update(fs.readFileSync(p)).digest("hex");
}

export function sha256String(s: string): string {
  return crypto.createHash("sha256").update(s).digest("hex");
}
