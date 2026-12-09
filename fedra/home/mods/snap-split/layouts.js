// The split layouts `tab.arrange` builds (the app's model::ARRANGEMENTS), like Windows' snap
// layouts. Each cell as a share of the tab [x, y, w, h], in reading order (left to right, top to
// bottom): what the snap bar, the layout menu and the empty cells (mods/snap-assist) draw.

export const LAYOUTS = [
  { name: "two-columns", label: "Two columns", cells: [[0, 0, 0.5, 1], [0.5, 0, 0.5, 1]], words: ["left", "right"] },
  { name: "two-rows", label: "Two rows", cells: [[0, 0, 1, 0.5], [0, 0.5, 1, 0.5]], words: ["top", "bottom"] },
  { name: "top-and-two", label: "One on top, two below", cells: [[0, 0, 1, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]], words: ["top", "bottom left", "bottom right"] },
  { name: "left-and-two", label: "One left, two right", cells: [[0, 0, 0.5, 1], [0.5, 0, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]], words: ["left", "top right", "bottom right"] },
  { name: "three-columns", label: "Three columns", cells: [[0, 0, 1 / 3, 1], [1 / 3, 0, 1 / 3, 1], [2 / 3, 0, 1 / 3, 1]], words: ["left", "middle", "right"] },
  { name: "grid", label: "Grid", cells: [[0, 0, 0.5, 0.5], [0.5, 0, 0.5, 0.5], [0, 0.5, 0.5, 0.5], [0.5, 0.5, 0.5, 0.5]], words: ["top left", "top right", "bottom left", "bottom right"] },
];

// The mod that fills an empty cell: a picker for what goes there.
export const ASSIST = "snap-assist";

export const layoutNamed = (name) => LAYOUTS.find((l) => l.name === name) ?? null;

// The cells for tab.arrange: `put` (a pane id, or a placeholder for one still to come) in cell
// `at`, the tab's other panes (panes() of the tab: reading order) in the rest in their order,
// empty cells (ASSIST) for what's left. Empty cells already there give way when there's no
// room (they close); null when the tab's terminals don't fit.
export function cellsFor(layout, tabPanes, put = null, at = -1) {
  const n = layout.cells.length;
  const others = tabPanes.filter((p) => p.pane !== put);
  const free = n - (put ? 1 : 0);
  while (others.length > free) {
    const i = others.map((p) => !p.terminal).lastIndexOf(true);
    if (i < 0) return null;
    others.splice(i, 1);
  }
  const cells = [];
  let k = 0;
  for (let i = 0; i < n; i++) cells.push(put && i === at ? put : (others[k++]?.pane ?? { mod: ASSIST, props: {} }));
  return cells;
}

// A cell's rect inside `r` ({x, y, w, h}), `gap` px between cells.
export function cellRect(r, cell, gap = 0) {
  const [fx, fy, fw, fh] = cell;
  const x0 = r.x + fx * r.w + (fx > 0 ? gap / 2 : 0), y0 = r.y + fy * r.h + (fy > 0 ? gap / 2 : 0);
  const x1 = r.x + (fx + fw) * r.w - (fx + fw < 0.999 ? gap / 2 : 0), y1 = r.y + (fy + fh) * r.h - (fy + fh < 0.999 ? gap / 2 : 0);
  return { x: x0, y: y0, w: Math.max(0, x1 - x0), h: Math.max(0, y1 - y0) };
}
