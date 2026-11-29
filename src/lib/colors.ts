// Lane palette for the commit graph (index = lane column).
export const LANE_COLORS = [
  "#15a0bf", "#0669f7", "#8e00c2", "#c517b6", "#d90171",
  "#cd0101", "#f25d2e", "#f2ca33", "#7bd938", "#2ece9d",
];
export const laneColor = (lane: number) => LANE_COLORS[((lane % LANE_COLORS.length) + LANE_COLORS.length) % LANE_COLORS.length];

/** hex color -> rgba string with alpha */
export function alpha(hex: string, a: number): string {
  const n = parseInt(hex.slice(1), 16);
  return `rgba(${(n >> 16) & 255}, ${(n >> 8) & 255}, ${n & 255}, ${a})`;
}
