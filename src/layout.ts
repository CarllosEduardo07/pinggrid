export interface Layout {
  /** CSS grid tracks. Each pane spans several so the last row fills the width. */
  tracks: number;
  rows: number;
  spans: number[];
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));

/** Up to 3 side by side, 4 as 2 over 2, 6 as 3 over 3, and so on. */
export function layoutFor(count: number, width: number, minPaneWidth = 240): Layout {
  if (count === 0) return { tracks: 1, rows: 1, spans: [] };
  const ideal = count <= 3 ? count : Math.ceil(Math.sqrt(count));
  const columns = Math.max(1, Math.min(ideal, Math.floor(width / minPaneWidth)));
  const rows = Math.ceil(count / columns);
  const last = count - columns * (rows - 1);
  const tracks = (columns * last) / gcd(columns, last);
  const spans = Array.from({ length: count }, (_, i) => tracks / (i < count - last ? columns : last));
  return { tracks, rows, spans };
}
