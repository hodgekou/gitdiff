// Cheap content fingerprints: compare big values (repo state, work status, ref lists) without keeping
// their full JSON / text around.

/**
 * Fingerprint of a string: its length plus two independent 32-bit hashes (FNV-1a and a multiplicative
 * one), so a collision needs the same length and both hashes to match (~2^-64 for unrelated inputs).
 */
export function hashString(s: string): string {
  let fnv = 0x811c9dc5;
  let mul = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    fnv = Math.imul(fnv ^ c, 0x01000193);
    mul = (Math.imul(mul, 31) + c) | 0;
  }
  return `${s.length.toString(36)}.${(fnv >>> 0).toString(36)}.${(mul >>> 0).toString(36)}`;
}

/** Fingerprint of a JSON-serialisable value (undefined counts as null). */
export const hashJson = (v: unknown): string => hashString(JSON.stringify(v ?? null));
