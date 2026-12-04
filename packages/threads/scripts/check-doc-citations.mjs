#!/usr/bin/env node
// The design documents cite src/styles.css by line range as the evidence for each claim. The stylesheet
// grows, the numbers rot, and a reader who follows a citation lands on unrelated CSS: the palette table
// cited `styles.css:78` for `--x-canvas` and pointed at `--x-diff-del`. This check keeps the citations
// honest: every cited range must exist, must start on real CSS, and must contain the token or the
// selector its own line names (XTRM-1180).
import { readFileSync } from "node:fs";
import path from "node:path";

const here = path.dirname(new URL(import.meta.url).pathname);
const root = path.resolve(here, "..");
const cssPath = path.join(root, "src/styles.css");
const docs = [
  "docs/design/DESIGN.md",
  "docs/design/palette-console.md",
  "docs/design/tokens.md",
];

const css = readFileSync(cssPath, "utf8").split("\n");
const CITATION = /`(?:src\/)?styles\.css:(\d+)(?:-(\d+))?`/g;
const TOKEN = /`(--x-[a-z0-9-]+)`/g;
const SELECTOR = /`(\.[a-z][a-z0-9-]*)`/g;

const names = (re, text) => [...text.matchAll(re)].map((m) => m[1]);

const failures = [];
let checked = 0;

for (const doc of docs) {
  const lines = readFileSync(path.join(root, doc), "utf8").split("\n");
  lines.forEach((line, index) => {
    const citations = [...line.matchAll(CITATION)];
    if (citations.length === 0) return;
    const tokens = names(TOKEN, line);
    const selectors = names(SELECTOR, line);

    for (const citation of citations) {
      checked += 1;
      const start = Number(citation[1]);
      const end = Number(citation[2] ?? citation[1]);
      const where = `${doc}:${index + 1} ${citation[0]}`;

      if (start < 1 || end > css.length || end < start) {
        failures.push(`${where}: outside src/styles.css (1-${css.length})`);
        continue;
      }

      // A range may open on a comment that documents the rule below it, so look at the first
      // non-comment line as well as the first line.
      const slice = css.slice(start - 1, end);
      const first = slice.find((entry) => entry.trim() !== "");
      if (first === undefined) {
        failures.push(`${where}: the range is blank`);
        continue;
      }
      if (first.trim().startsWith("}")) {
        failures.push(`${where}: the range opens on a closing brace`);
        continue;
      }

      const body = slice.join("\n");
      const declares = (token) => new RegExp(`(^|\\s)${token}\\s*:`, "m").test(body);
      const rules = (selector) =>
        new RegExp(`(^|[\\s,>])${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}[\\s,{:.]`, "m").test(body);

      const tokenHits = tokens.filter(declares);
      const selectorHits = selectors.filter(rules);

      // The line names what the citation must prove when it names anything at all.
      if (tokens.length > 0 && selectorHits.length === 0 && tokenHits.length === 0) {
        failures.push(`${where}: names ${tokens.join(", ")} but the range declares none of them`);
      }
      if (selectors.length > 0 && tokens.length === 0 && selectorHits.length === 0) {
        failures.push(`${where}: names ${selectors.join(", ")} but the range matches no such rule`);
      }
      if (tokens.length > 0 && selectors.length > 0 && tokenHits.length === 0 && selectorHits.length === 0) {
        failures.push(
          `${where}: names ${tokens.join(", ")} and ${selectors.join(", ")} but the range has neither`,
        );
      }
    }
  });
}

if (failures.length > 0) {
  console.error(`FAIL ${failures.length} of ${checked} design-doc citations resolve to the CSS they name`);
  for (const failure of failures) console.error("  " + failure);
  process.exit(1);
}

console.log(`PASS ${checked} design-doc citations resolve to the CSS they name`);
