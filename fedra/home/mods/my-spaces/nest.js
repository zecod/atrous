// The sidebar's tree of spaces: worktree spaces under their main checkout's space, and spaces
// whose folder lies inside another space's folder (pocketnote/backend under pocketnote) under it.
// Pure, so scripts/nest.test.mjs can check it.

const norm = (p, win) => {
  const s = (p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
  return win ? s.toLowerCase() : s;
};

// A folder too broad to hold projects as its own: a filesystem root or someone's home. Nearly
// every project lies under the home, and a space there ("~") would swallow the whole list.
export function homeLike(folder, home, win) {
  const f = norm(folder, win);
  return !f || f === "~" || f === norm(home, win) || /^([a-z]:)?(\/root|\/home\/[^/]+|\/users\/[^/]+)?$/i.test(f);
}

const baseName = (p) => (p ?? "").replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p;

// A remembered group's folder or project with no space of its own now: its space was closed (its
// last tab going, an agent that exited, takes the space with it). A row stands in for it, so the
// group keeps its shape; `virtual` rows have no space behind them.
export function groupRow(folder, machine) {
  const id = `group:${machine ?? ""}:${folder}`;
  return { w: { id, folder, machine: machine ?? null, name: baseName(folder) }, g: null, i: Infinity, virtual: true };
}

// rows: [{ w: { id, folder, machine }, g: { repo, linked } | null, … }] in sidebar order.
// groups: [{ folder, machine, projects: [folder] }] remembered groups: the group's folder and each of
// its projects without a space stand in as virtual rows.
// -> roots: [{ r, wt, kids: [node] }], each node's kids its worktrees then its projects, in order.
export function nest(input, { home = "", win = false, groups = [] } = {}) {
  const rows = [...input];
  for (const grp of groups) {
    if (!grp.folder || homeLike(grp.folder, home, win)) continue;
    for (const folder of [grp.folder, ...(grp.projects ?? [])]) {
      const has = (r) => (r.w.machine ?? null) === (grp.machine ?? null) && norm(r.w.folder, win) === norm(folder, win);
      if (folder && !rows.some(has)) rows.push(groupRow(folder, grp.machine));
    }
  }
  const nodes = new Map(rows.map((r) => [r, { r, wt: false, kids: [] }]));
  // Worktrees: under the first space of their repo that is its main checkout.
  const mainOf = new Map();
  for (const r of rows) if (r.g && !r.g.linked && !mainOf.has(r.g.repo)) mainOf.set(r.g.repo, r);
  const wtParent = (r) => (r.g?.linked ? mainOf.get(r.g.repo) ?? null : null);
  // Projects: under the space with the deepest folder holding theirs, on the same machine.
  const holders = rows.filter((r) => !wtParent(r) && !homeLike(r.w.folder, home, win));
  const projectParent = (r) => {
    const f = norm(r.w.folder, win);
    if (!f) return null;
    let best = null;
    for (const c of holders) {
      if (c === r || (c.w.machine ?? null) !== (r.w.machine ?? null)) continue;
      const cf = norm(c.w.folder, win);
      if (f.startsWith(`${cf}/`) && (!best || cf.length > norm(best.w.folder, win).length)) best = c;
    }
    return best;
  };
  const roots = [];
  const wts = new Map(); // parent node -> its worktree nodes, placed before its projects
  for (const r of rows) {
    const node = nodes.get(r);
    const wp = wtParent(r);
    if (wp) {
      node.wt = true;
      const p = nodes.get(wp);
      wts.set(p, [...(wts.get(p) ?? []), node]);
      continue;
    }
    const pp = projectParent(r);
    if (pp) nodes.get(pp).kids.push(node);
    else roots.push(node);
  }
  for (const [p, list] of wts) p.kids.unshift(...list);
  // A virtual top row sits where its first open project is in the list (all closed: at the end).
  const at = new Map(rows.map((r, k) => [r, r.virtual ? Infinity : r.i ?? k]));
  const first = (n) => (n.r.virtual ? Math.min(Infinity, ...n.kids.map(first)) : at.get(n.r));
  return roots.map((n, k) => [first(n), k, n]).sort((a, b) => a[0] - b[0] || a[1] - b[1]).map(([, , n]) => n);
}

// Depth first, as the rows are drawn: [{ ...r, tree: is a worktree, depth }].
export function flatten(nodes, depth = 0) {
  return nodes.flatMap((n) => [{ ...n.r, tree: n.wt, depth }, ...flatten(n.kids, depth + 1)]);
}

// The ids of a node's space and every space under it.
export function spaceIds(n) {
  return new Set([n.r.w.id, ...n.kids.flatMap((k) => [...spaceIds(k)])]);
}
