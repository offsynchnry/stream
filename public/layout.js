// Works out where each video goes. Positions and sizes are fractions of the
// wall (0 to 1), so they can be used directly as CSS percentages.
const VIDEO_RATIO = 16 / 9;
const LARGE_SHARE = 3 / 4;

function grid(count, cols) {
  const rows = Math.ceil(count / cols);
  const missing = cols * rows - count;
  return Array.from({ length: count }, (_, i) => {
    const row = Math.floor(i / cols);
    const indent = row === rows - 1 ? missing / 2 : 0; // centre an incomplete last row
    return { x: (i % cols + indent) / cols, y: row / rows, w: 1 / cols, h: 1 / rows };
  });
}

// The number of columns that shows 16:9 videos as large as possible.
function bestColumns(count, width, height) {
  let best = { cols: 1, size: 0 };
  for (let cols = 1; cols <= count; cols++) {
    const size = Math.min(width / cols, (height / Math.ceil(count / cols)) * VIDEO_RATIO);
    if (size > best.size) best = { cols, size };
  }
  return best.cols;
}

// layout: 'auto', 'large' (first video large, the others beside it) or a number of columns.
export function arrange(count, layout, width, height) {
  if (count === 0) return [];
  if (layout === 'large' && count > 1) {
    const side = 1 - LARGE_SHARE;
    const others = arrange(count - 1, 'auto', width * side, height);
    return [
      { x: 0, y: 0, w: LARGE_SHARE, h: 1 },
      ...others.map((c) => ({ ...c, x: LARGE_SHARE + c.x * side, w: c.w * side })),
    ];
  }
  const cols = Number(layout) || bestColumns(count, width, height);
  return grid(count, Math.min(cols, count));
}
