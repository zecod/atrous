import { test, expect, mock } from "bun:test";

// geometry.js reads the core's documents through "atrous"; these tests only use its pure parts.
mock.module("atrous", () => ({ readTextFile: async () => null, home: () => "" }));
const { LAYOUTS, cellsFor, cellRect } = await import("../fedra/home/mods/snap-split/layouts.js");
const { snapBar, zoneAt, zoneWords } = await import("../fedra/home/mods/snap-split/geometry.js");

const term = (pane: string) => ({ pane, terminal: `t-${pane}` });
const empty = (pane: string) => ({ pane, terminal: null, mod: "snap-assist" });

test("the split layouts match the app's tab.arrange names and fill the tab", async () => {
  const model = await Bun.file(new URL("../src/model.rs", import.meta.url)).text();
  // A count of 0 (left-and-stack: any number of cells) is for programs (agent teams), not the picker.
  const names = [...model.matchAll(/\("([a-z-]+)", (\d)\),/g)].map((m) => [m[1], Number(m[2])]).filter(([, n]) => n > 0);
  expect(LAYOUTS.map((l: any) => [l.name, l.cells.length])).toEqual(names);
  for (const l of LAYOUTS) {
    const area = l.cells.reduce((s: number, [, , w, h]: number[]) => s + w * h, 0);
    expect(Math.abs(area - 1)).toBeLessThan(1e-9);
    expect(l.words.length).toBe(l.cells.length);
  }
});

test("cells put the dragged pane where it was dropped, the others in order, empty cells after", () => {
  const grid = LAYOUTS.find((l: any) => l.name === "grid");
  expect(cellsFor(grid, [term("a"), term("b")], "x", 1)).toEqual(["a", "x", "b", { mod: "snap-assist", props: {} }]);
  // already in the tab: it leaves its old place
  expect(cellsFor(grid, [term("a"), term("x"), term("b")], "x", 0)).toEqual(["x", "a", "b", { mod: "snap-assist", props: {} }]);
  const two = LAYOUTS.find((l: any) => l.name === "two-columns");
  // terminals never lose their pane: a layout they don't fit is refused
  expect(cellsFor(two, [term("a"), term("b")], "x", 0)).toBeNull();
  // empty cells give way
  expect(cellsFor(two, [term("a"), empty("m1"), empty("m2")], "x", 1)).toEqual(["a", "x"]);
  // no dragged pane (the layout menu without one): everything in order
  expect(cellsFor(two, [term("a")])).toEqual(["a", { mod: "snap-assist", props: {} }]);
});

test("the snap bar's cells land on their layout, a dim tile takes nothing", () => {
  const area = { x: 100, y: 80, w: 1200, h: 800 };
  const bar = snapBar(area, (l: any) => l.cells.length > 2);
  expect(bar.tiles.length).toBe(LAYOUTS.length + 1);
  const cell = bar.cells.find((c: any) => c.key === "grid:3");
  const at = { x: cell.rect.x + cell.rect.w / 2, y: cell.rect.y + cell.rect.h / 2 };
  const z = zoneAt(at, area, [], 8, bar, null);
  expect(z).toMatchObject({ side: "layout", layout: "grid", index: 3, place: "layout" });
  expect(z.rect.x).toBeGreaterThan(area.x + area.w / 2 - 1);
  expect(z.rect.y).toBeGreaterThan(area.y + area.h / 2 - 1);
  expect(zoneWords(z, area, true, "it")).toBe("Grid: bottom right");
  const dim = bar.cells.find((c: any) => c.key === "two-columns:0");
  expect(dim.disabled).toBe(true);
  expect(zoneAt({ x: dim.rect.x + 1, y: dim.rect.y + 1 }, area, [], 8, bar, null)).toBeNull();
  // narrow tabs get smaller tiles that still fit
  const small = snapBar({ x: 0, y: 60, w: 420, h: 500 });
  expect(small.bar.w).toBeLessThanOrEqual(420);
});

test("cell rects keep the gap between cells and none at the tab's edges", () => {
  const r = { x: 0, y: 0, w: 100, h: 50 };
  expect(cellRect(r, [0, 0, 0.5, 1], 8)).toEqual({ x: 0, y: 0, w: 46, h: 50 });
  expect(cellRect(r, [0.5, 0, 0.5, 1], 8)).toEqual({ x: 54, y: 0, w: 46, h: 50 });
});

test("every copy of agent-order.js is the same file (mods can't import across folders)", async () => {
  const mods = ["start", "my-new-menu", "onboarding", "flow-canvas", "snap-assist"];
  const files = await Promise.all(mods.map((m) => Bun.file(new URL(`../fedra/home/mods/${m}/agent-order.js`, import.meta.url)).text()));
  for (const f of files) expect(f.replace(/\r\n/g, "\n")).toBe(files[0].replace(/\r\n/g, "\n"));
});
