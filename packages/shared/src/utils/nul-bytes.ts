/**
 * Postgres refuses two things JavaScript strings can hold. A NUL: a U+0000
 * in a `text` column fails the insert with 22021 ("invalid byte sequence for
 * encoding UTF8: 0x00"), and one inside any string of a `jsonb` value with
 * 22P05 ("unsupported Unicode escape sequence"). And half of a surrogate
 * pair, which cutting a string at a length leaves of an emoji: in `jsonb` it
 * fails with 22P02. Agent output carries them now and then (a binary file
 * echoed, a tool's raw bytes), and one such line used to fail the whole
 * run: the insert threw, the attach loop replayed the same line on every
 * re-attach, and the third failure failed the task. Every text sink that
 * stores agent output passes through here first; each becomes U+FFFD,
 * the replacement character, so the line still reads as what it was.
 */

// With `u`, a surrogate matches only when it is not part of a pair.
const REFUSED = /[\u0000\p{Surrogate}]/u;
const EVERY_REFUSED = /[\u0000\p{Surrogate}]/gu;
const REPLACEMENT = "\uFFFD";

/** `s` with every NUL and lone surrogate replaced by U+FFFD; the same string when it has none. */
export function stripNul(s: string): string {
  return REFUSED.test(s) ? s.replace(EVERY_REFUSED, REPLACEMENT) : s;
}

/** The first `max` characters of `s`, never half of one, as `stripNul` leaves them. */
export function clipText(s: string, max: number): string {
  const cut = s.length > max && /[\uD800-\uDBFF]/.test(s[max - 1]) ? max - 1 : max;
  return stripNul(s.slice(0, cut));
}

/**
 * `value` with `stripNul` applied to every string in it, however deep:
 * strings, arrays, and plain objects are walked; anything else (numbers,
 * booleans, null, a Date) is returned as is. A value with nothing to
 * replace comes back as the same reference — the common case costs one pass.
 */
export function sanitizeJson<T>(value: T): T {
  if (typeof value === "string") return stripNul(value) as T;
  if (Array.isArray(value)) {
    let changed = false;
    const out = value.map((item) => {
      const clean = sanitizeJson(item);
      if (clean !== item) changed = true;
      return clean;
    });
    return (changed ? out : value) as T;
  }
  if (value && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype) {
    let changed = false;
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
      const cleanKey = stripNul(key);
      const clean = sanitizeJson(item);
      if (clean !== item || cleanKey !== key) changed = true;
      out[cleanKey] = clean;
    }
    return (changed ? out : value) as T;
  }
  return value;
}
