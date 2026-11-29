// Cheap, non-cryptographic fingerprint of a list of lines (as if joined with "\n") without building the
// joined string. Two independent 32-bit hashes (FNV-1a and a murmur-style multiply/rotate) plus the
// length make an accidental collision between two cached texts practically impossible.

export interface LinesFingerprint {
  /** length of lines.join("\n") */
  chars: number;
  /** stable key: length + both hashes, base 36 */
  key: string;
}

/**
 * Fingerprint of `lines.join("\n")`. Stops early and returns null once the text gets longer than
 * `maxChars` (so oversized inputs cost at most `maxChars` characters of work).
 */
export function fingerprintLines(lines: readonly string[], maxChars = Infinity): LinesFingerprint | null {
  let h1 = 0x811c9dc5; // FNV-1a offset basis
  let h2 = 0x9747b28c; // arbitrary seed
  let chars = 0;
  for (let i = 0; i < lines.length; i++) {
    const l = lines[i];
    chars += l.length + (i > 0 ? 1 : 0);
    if (chars > maxChars) return null;
    if (i > 0) {
      h1 = Math.imul(h1 ^ 10, 0x01000193);
      h2 = mix(h2, 10);
    }
    for (let k = 0; k < l.length; k++) {
      const c = l.charCodeAt(k);
      h1 = Math.imul(h1 ^ c, 0x01000193);
      h2 = mix(h2, c);
    }
  }
  h2 ^= chars;
  h2 = Math.imul(h2 ^ (h2 >>> 16), 0x85ebca6b);
  h2 = Math.imul(h2 ^ (h2 >>> 13), 0xc2b2ae35);
  h2 ^= h2 >>> 16;
  return { chars, key: `${chars.toString(36)}.${(h1 >>> 0).toString(36)}.${(h2 >>> 0).toString(36)}` };
}

function mix(h: number, c: number): number {
  h ^= Math.imul(c, 0xcc9e2d51);
  h = (h << 15) | (h >>> 17);
  return Math.imul(h, 5) + 0xe6546b64;
}
