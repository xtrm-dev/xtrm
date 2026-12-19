/**
 * Typed context reference (PRD §10). One vocabulary for drawer traversal, rendered prose,
 * and — when the Agent surface lands — composer `@` mentions.
 * `issue` resolves against the Substrate index; `jira` is an explicit `@jira:KEY-123` in the
 * repository's bound Jira project; `key` is a bare key whose provider is still unknown, so it
 * resolves Substrate first, then the bound Jira project, then prose (ADR-002 D6). `pr` is
 * `owner/repo#N`, or a bare `#N` that resolves against the repository of the reading surface.
 */
export type ContextReference =
  | { kind: "issue"; ref: string }
  | { kind: "pr"; ref: string }
  | { kind: "gh-issue"; ref: string }
  | { kind: "jira"; ref: string }
  | { kind: "key"; ref: string };

/** `@issue:XTRM-3` / `@pr:owner/repo#N` / `@jira:KEY-123` — the serialized form a composer mention emits. */
export const formatReference = (r: ContextReference) => `@${r.kind}:${r.ref}`;

const ISSUE_REF = "[A-Za-z][A-Za-z0-9]*-\\d+(?:\\.\\d+)*";
// No segment may start with a dot: `../..#5` must stay prose (same-origin
// path traversal through the PR API).
const REPO_SEGMENT = "[A-Za-z0-9_-][A-Za-z0-9_.-]*";
const REPO_REF = `${REPO_SEGMENT}/${REPO_SEGMENT}`;
const PR_REF = `${REPO_REF}#\\d+`;
// The bridge's own key shape (ADR-002 §3). An explicit `@jira:` form outside it stays prose:
// the bridge would refuse the key as a bad request, so no chip may promise it resolves.
const JIRA_KEY = "[A-Z][A-Z0-9_]+-\\d+";

/**
 * Explicit `@issue:REF`, explicit `@jira:KEY`, explicit `@pr:owner/repo#N`, a canonical
 * `owner/repo#N`, a bare key (`XTRM-3`, `MMD-551`, `XTRM-252.13.1`), or a bare `#N` pull request
 * scoped to the reading surface. A bare key is provider-unknown: it resolves Substrate first,
 * then the repository's bound Jira project, then prose. Bare keys only render as chips when they resolve. Transcript bare numbers reserve a neutral
 * slot before verification, but only verified bare numbers become links. The canonical PR form is tried before the bare key so a repository
 * named like an issue key stays one reference, and `@jira:` is tried before the bare key so the
 * forced provider is never re-read as a Substrate key.
 */
export const REFERENCE_PATTERN = new RegExp(
  `@jira:(?<jira>${JIRA_KEY})|@issue:(?<issue>${ISSUE_REF})|@pr:(?<pr>${PR_REF})|(?<![\\w/.])(?<canonicalPr>${PR_REF})(?![0-9A-Za-z])|\\b(?<bareIssue>${ISSUE_REF})\\b|(?<![\\w/.])(?<barePr>#\\d+)(?![0-9A-Za-z])`,
  "g",
);

export function parseReference(text: string): ContextReference | null {
  const clean = text.trim();
  const gh = /^@gh-issue:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)$/.exec(clean);
  if (gh) return { kind: "gh-issue", ref: gh[1]! };
  let m = /^@issue:([A-Za-z][A-Za-z0-9]*-\d+(?:\.\d+)*)$/.exec(clean);
  if (m) return { kind: "issue", ref: m[1]! };
  m = /^@jira:([A-Z][A-Z0-9_]+-\d+)$/.exec(clean);
  if (m) return { kind: "jira", ref: m[1]! };
  m = /^@pr:([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+#\d+)$/.exec(clean);
  if (m) return { kind: "pr", ref: m[1]! };
  return null;
}

const HREF_ISSUE_PREFIX = "xtrm-ref:issue:";
const HREF_PR_PREFIX = "xtrm-ref:pr:";
const HREF_JIRA_PREFIX = "xtrm-ref:jira:";
const HREF_KEY_PREFIX = "xtrm-ref:key:";

type MdNode = { type: string; value?: string; url?: string; children?: MdNode[] };

/**
 * remark plugin: turns references in text into `xtrm-ref:` links, which `Markdown`
 * renders as `ReferenceChip`. Code, inline code, and existing links are left untouched.
 */
export function remarkReferences() {
  const split = (value: string): MdNode[] => {
    const out: MdNode[] = [];
    let last = 0;
    REFERENCE_PATTERN.lastIndex = 0;
    for (const m of value.matchAll(REFERENCE_PATTERN)) {
      const g = m.groups ?? {};
      const ref = (g.jira ?? g.pr ?? g.canonicalPr ?? g.barePr ?? g.issue ?? g.bareIssue)!;
      // The href carries the provider the text named: an explicit namespace keeps its provider,
      // a bare key stays `key` until the chip resolves it (Substrate, then Jira, then prose).
      const prefix = g.jira !== undefined
        ? HREF_JIRA_PREFIX
        : g.pr !== undefined || g.canonicalPr !== undefined || g.barePr !== undefined
          ? HREF_PR_PREFIX
          : g.bareIssue !== undefined
            ? HREF_KEY_PREFIX
            : HREF_ISSUE_PREFIX;
      if (m.index! > last) out.push({ type: "text", value: value.slice(last, m.index) });
      out.push({ type: "link", url: prefix + ref, children: [{ type: "text", value: m[0] }] });
      last = m.index! + m[0].length;
    }
    if (last < value.length) out.push({ type: "text", value: value.slice(last) });
    return out;
  };
  const walk = (node: MdNode) => {
    if (!node.children || node.type === "link" || node.type === "linkReference") return;
    node.children = node.children.flatMap((child) => (child.type === "text" && child.value ? split(child.value) : (walk(child), [child])));
  };
  return (tree: MdNode) => walk(tree);
}

/** Reference href → reference, for the markdown `a` renderer. */
export function referenceFromHref(href: string | undefined): ContextReference | null {
  if (!href) return null;
  if (href.startsWith(HREF_ISSUE_PREFIX)) return { kind: "issue", ref: href.slice(HREF_ISSUE_PREFIX.length) };
  if (href.startsWith(HREF_PR_PREFIX)) return { kind: "pr", ref: href.slice(HREF_PR_PREFIX.length) };
  if (href.startsWith(HREF_JIRA_PREFIX)) return { kind: "jira", ref: href.slice(HREF_JIRA_PREFIX.length) };
  if (href.startsWith(HREF_KEY_PREFIX)) return { kind: "key", ref: href.slice(HREF_KEY_PREFIX.length) };
  return null;
}
