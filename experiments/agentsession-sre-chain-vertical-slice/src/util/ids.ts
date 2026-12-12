import * as crypto from "node:crypto";

export function shortId(prefix: string, len = 6): string {
  return `${prefix}-${crypto.randomBytes(len).toString("hex").slice(0, len)}`;
}

export function nowIso(): string {
  return new Date().toISOString();
}

/** The separators `participantId` inserts between its two parts. */
const PARTICIPANT_SEPARATOR = "::";

export function participantId(chainId: string, role: string): string {
  // `participantId` is `<chain>::<role>` and every execution id is derived from
  // it, so a part that itself contains the separator makes the id ambiguous:
  // chain "a::b" with role "c" and chain "a" with role "b::c" both encode to
  // `a::b::c`, and both attempts would share one transcript directory.
  // Participation is per chain and role, so the pair is the identity and the
  // separator inside a part cannot be escaped without changing that identity.
  // Fail closed instead, and name the pair that would collide.
  const ambiguous = ambiguousParticipant(chainId, role);
  if (ambiguous) {
    throw new Error(
      `participant id is ambiguous: chain ${JSON.stringify(chainId)} with role ${JSON.stringify(role)}` +
        " would produce the same participant id as" +
        ` chain ${JSON.stringify(ambiguous.chainId)} with role ${JSON.stringify(ambiguous.role)}` +
        ` because the separator ${JSON.stringify(PARTICIPANT_SEPARATOR)} either occurs inside a part` +
        " or is reconstituted across the join by a chain id ending in ':' or a role starting with ':'",
    );
  }
  return `${chainId}${PARTICIPANT_SEPARATOR}${role}`;
}

/**
 * The other (chain, role) pair that `participantId` would encode identically,
 * or null. Splitting the FIRST separator occurrence out of the joined id gives
 * the counterpart, which covers both ways the join can be ambiguous: a part
 * that itself contains the separator, and a separator reconstituted ACROSS the
 * join (chain "a:" with role "b" and chain "a" with role ":b" both encode to
 * "a:::b", so both would share one participant id and one transcript directory).
 */
function ambiguousParticipant(chainId: string, role: string): { chainId: string; role: string } | null {
  const inChain = chainId.indexOf(PARTICIPANT_SEPARATOR);
  if (inChain >= 0) {
    const head = chainId.slice(0, inChain);
    const tail = chainId.slice(inChain + PARTICIPANT_SEPARATOR.length);
    return { chainId: head, role: `${tail}${PARTICIPANT_SEPARATOR}${role}` };
  }
  const inRole = role.indexOf(PARTICIPANT_SEPARATOR);
  if (inRole >= 0) {
    const head = role.slice(0, inRole);
    const tail = role.slice(inRole + PARTICIPANT_SEPARATOR.length);
    return { chainId: `${chainId}${PARTICIPANT_SEPARATOR}${head}`, role: tail };
  }
  // Neither part carries the separator, but the join can still move it: a chain
  // id ending in ':' and a role starting with ':' reconstitute `::` across the
  // boundary, so ("a:", "b") and ("a", ":b") both encode to "a:::b". The pair
  // is unambiguous only when its one occurrence is the one the join inserted;
  // any other occurrence, before or after it, means another split is valid.
  const joined = `${chainId}${PARTICIPANT_SEPARATOR}${role}`;
  const first = joined.indexOf(PARTICIPANT_SEPARATOR);
  if (first !== chainId.length) {
    return {
      chainId: joined.slice(0, first),
      role: joined.slice(first + PARTICIPANT_SEPARATOR.length),
    };
  }
  // Overlapping occurrences matter here: "a:::b" has `::` at index 1 AND 2, so
  // the search starts one character after the join, not after the separator.
  const shifted = joined.indexOf(PARTICIPANT_SEPARATOR, chainId.length + 1);
  if (shifted < 0) return null;
  return {
    chainId: joined.slice(0, shifted),
    role: joined.slice(shifted + PARTICIPANT_SEPARATOR.length),
  };
}

/**
 * Characters that survive `filesystemSafeId` unchanged. Everything else is
 * escaped as `_` + lowercase hex + `_`, so the output alphabet is `[a-z0-9_-]`
 * and a literal `_` only ever delimits an escape.
 */
const SAFE_ID_CHAR = /^[a-z0-9-]$/;

/**
 * Injective, filesystem-safe re-encoding of an id fragment.
 *
 * The previous derivation replaced every RUN of non-alphanumeric characters
 * with one `-`, which is a substitution, not an escape: chain "a-b" with role
 * "c" and chain "a" with role "b-c" both became `a-b-c` and shared one
 * transcript directory (XTRM-1295). This encoder maps distinct inputs to
 * distinct outputs:
 *
 *   - `a`..`z`, `0`..`9` and `-` are kept as they are;
 *   - every other character becomes `_` + the lowercase hex of its code point
 *     + `_`. `_` itself is escaped that way (`_5f_`), so an escape delimiter
 *     is never mistaken for a literal underscore, and `::` becomes
 *     `_3a__3a_` instead of collapsing into the `-` that also separates an
 *     attempt from its participant.
 *
 * The output is path-safe everywhere and contains no uppercase characters, so
 * a case-insensitive filesystem cannot fold two distinct ids into one name
 * either. Legacy execution ids (which used `[A-Za-z0-9-]`) contain no `_` and
 * therefore never equal a new id from a different pair.
 */
export function filesystemSafeId(value: string): string {
  let out = "";
  for (const ch of value) {
    if (SAFE_ID_CHAR.test(ch)) {
      out += ch;
    } else {
      out += `_${ch.codePointAt(0)!.toString(16)}_`;
    }
  }
  return out;
}

/**
 * Execution id of one attempt of one participant. Injective over
 * (chain, role, attempt): `participantId` rejects a separator inside a part or
 * reconstituted across the join, `filesystemSafeId` escapes instead of
 * substituting, and the attempt is a non-negative integer appended after the
 * last `-` of the id.
 */
export function executionId(participantId: string, attempt: number): string {
  // A signed or fractional attempt would inject a `-` into the id and could
  // alias another participant's id (`a-` attempt 1 vs `a` attempt -1).
  if (!Number.isSafeInteger(attempt) || attempt < 0) {
    throw new Error(`attempt must be a non-negative integer, got ${String(attempt)}`);
  }
  return `exec-${filesystemSafeId(participantId)}-${attempt}`;
}

export function idempotencyKey(chainId: string, stepId: string, attempt: number, kind: string): string {
  return `${chainId}/step:${stepId}/attempt:${attempt}/${kind}`;
}
