// Deterministic pixel avatars generated locally (no Gravatar: emails never leave the machine).
//
// The identicon is a 5x5 grid with a half-cell margin, i.e. 6 cells of 2 px: it is drawn at its native
// 12x12 px (576 bytes of pixels instead of 16 KB for the old 64x64 canvas) and scaled up by the callers
// with image smoothing off. Both caches are LRU-bounded (authors of every repo opened in a session used
// to stay forever).
import { Lru } from "./lru";

/** Native size of the identicon canvas (6 cells × 2 px). */
const NATIVE = 12;
/** Size of the PNG data URL used by <img> (an exact multiple of NATIVE: crisp cells without CSS help). */
const URL_SIZE = 48;
const MAX_AUTHORS = 500;

const canvases = new Lru<string, HTMLCanvasElement>({ maxEntries: MAX_AUTHORS });
const urls = new Lru<string, string>({ maxEntries: MAX_AUTHORS });
let scratch: HTMLCanvasElement | null = null;

function hash(s: string): number {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return h >>> 0;
}

const norm = (key: string) => key.trim().toLowerCase();

/** Draw the identicon of `k` (normalized) into a `size`×`size` context (size a multiple of 6). */
function paint(ctx: CanvasRenderingContext2D, k: string, size: number) {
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
}

/** Small canvas with a 5x5 mirrored identicon for this identity (email preferred); draw it with smoothing off. */
export function avatarCanvas(key: string): HTMLCanvasElement {
  const k = norm(key);
  const hit = canvases.get(k);
  if (hit) return hit;
  const c = document.createElement("canvas");
  c.width = c.height = NATIVE;
  const ctx = c.getContext("2d");
  if (ctx) paint(ctx, k, NATIVE);
  canvases.set(k, c);
  return c;
}

/** PNG data URL of the identicon (for <img>). */
export function avatarUrl(key: string): string {
  const k = norm(key);
  let u = urls.get(k);
  if (!u) {
    // one reusable canvas for every URL: no per-author canvas is kept for <img> avatars
    scratch ??= document.createElement("canvas");
    scratch.width = scratch.height = URL_SIZE;
    const ctx = scratch.getContext("2d");
    if (ctx) paint(ctx, k, URL_SIZE);
    u = scratch.toDataURL();
    urls.set(k, u);
  }
  return u;
}
