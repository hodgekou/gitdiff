// Download progress of an in-app update (pure: unit-tested).

/** Whole percent in [0, 100], or null when the size is unknown. */
export function updatePercent(downloaded: number, total: number | null | undefined): number | null {
  if (!total || total <= 0 || !Number.isFinite(downloaded)) return null;
  return Math.min(100, Math.max(0, Math.floor((downloaded / total) * 100)));
}
