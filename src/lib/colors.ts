// Lane palette for the commit graph (index = lane column). Mid-brightness hues (Tailwind 500 scale)
// that stay readable on both the light and the dark theme; neighbours differ in hue and lightness.
export const LANE_COLORS = [
  "#3b82f6", "#8b5cf6", "#10b981", "#f59e0b", "#ec4899",
  "#06b6d4", "#84cc16", "#f97316", "#6366f1", "#14b8a6",
];
export const laneColor = (lane: number) => LANE_COLORS[((lane % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length];

/** hex color -> rgba string with alpha */
export function alpha(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
