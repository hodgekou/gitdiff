// Deterministic pixel avatars generated locally (no Gravatar: emails never leave the machine).
const cache = new Map<string, HTMLCanvasElement>();
const urlCache = new Map<string, string>();

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

/** Canvas with a 5x5 mirrored identicon for this identity (email preferred). */
export function avatarCanvas(key: string): HTMLCanvasElement {
  const k = key.trim().toLowerCase();
  const hit = cache.get(k);
  if (hit) return hit;
  const size = 64;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d")!;
  let h = hash(k);
  const hue = h % 360;
  ctx.fillStyle = `hsl(${hue}, 55%, 22%)`;
  ctx.fillRect(0, 0, size, size);
  ctx.fillStyle = `hsl(${hue}, 85%, 62%)`;
  const cell = size / 6;
  const off = cell / 2;
  for (let y = 0; y < 5; y++) {
    for (let x = 0; x < 3; x++) {
      h = Math.imul(h ^ (h >>> 15), 2246822507) >>> 0;
      if (h & 1) {
        ctx.fillRect(off + x * cell, off + y * cell, cell, cell);
        ctx.fillRect(off + (4 - x) * cell, off + y * cell, cell, cell);
      }
    }
  }
  cache.set(k, c);
  return c;
}

export function avatarUrl(key: string): string {
  const k = key.trim().toLowerCase();
  let u = urlCache.get(k);
  if (!u) {
    u = avatarCanvas(k).toDataURL();
    urlCache.set(k, u);
  }
  return u;
}
