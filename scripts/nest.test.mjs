import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { nest, flatten, spaceIds, homeLike } from "../fedra/home/mods/my-spaces/nest.js";
import { scanCommand, parseScan, offered, kindOf } from "../fedra/home/mods/add-project/scan.js";

const row = (id, folder, g = null, machine = null) => ({ w: { id, folder, machine }, g });
const shape = (nodes) => nodes.map((n) => (n.kids.length ? { [n.r.w.id]: shape(n.kids) } : n.r.w.id));

test("projects inside a space's folder nest under it, whatever order the spaces were made in", () => {
  const rows = [row("web", "/u/dev/pocketnote/web"), row("other", "/u/dev/other"), row("pocketnote", "/u/dev/pocketnote"), row("ios", "/u/dev/pocketnote/ios/")];
  assert.deepEqual(shape(nest(rows, { home: "/u" })), ["other", { pocketnote: ["web", "ios"] }]);
});

test("the deepest holder wins, and a sibling with a shared prefix is not inside", () => {
  const rows = [row("a", "/x/app"), row("b", "/x/app/backend"), row("c", "/x/app/backend/api"), row("d", "/x/app-two")];
  assert.deepEqual(shape(nest(rows)), [{ a: [{ b: ["c"] }] }, "d"]);
});

test("home, roots and other machines never hold projects", () => {
  const rows = [row("home", "/Users/me"), row("p", "/Users/me/dev/p"), row("root", "/"), row("remote", "/srv/app", null, "box"), row("local", "/srv/app/api")];
  assert.deepEqual(shape(nest(rows, { home: "/Users/me" })), ["home", "p", "root", "remote", "local"]);
  assert.ok(homeLike("/home/bob", "", false) && homeLike("C:\\Users\\Bob", "", true) && homeLike("~", "", false));
  assert.ok(!homeLike("/home/bob/dev", "", false));
});

test("worktrees stay under their checkout, before its projects, and a checkout can itself be a project", () => {
  const repo = JSON.stringify([null, "/d/mono/backend/.git"]);
  const rows = [
    row("mono", "/d/mono"),
    row("backend", "/d/mono/backend", { repo, linked: false }),
    row("api", "/d/mono/backend/api"),
    row("topic", "/wt/backend/topic", { repo, linked: true }),
  ];
  const roots = nest(rows);
  assert.deepEqual(shape(roots), [{ mono: [{ backend: ["topic", "api"] }] }]);
  assert.deepEqual(flatten(roots).map((r) => [r.w.id, r.depth, r.tree]), [["mono", 0, false], ["backend", 1, false], ["topic", 2, true], ["api", 2, false]]);
  assert.deepEqual([...spaceIds(roots[0])].sort(), ["api", "backend", "mono", "topic"]);
});

test("a remembered group keeps its shape when its spaces close", () => {
  const groups = [{ folder: "/d/pocketnote", machine: null, projects: ["/d/pocketnote/web", "/d/pocketnote/ios"] }, { folder: "/d/pocketnote", machine: "box", projects: [] }];
  // the group's own space closed: a stand-in holds its open project and its closed one
  const roots = nest([row("other", "/d/other"), row("web", "/d/pocketnote/web")], { groups });
  assert.deepEqual(shape(roots), ["other", { "group::/d/pocketnote": ["web", "group::/d/pocketnote/ios"] }, "group:box:/d/pocketnote"]);
  assert.equal(roots[1].r.virtual, true);
  assert.equal(roots[1].r.w.name, "pocketnote");
  // everything open again: real spaces only, no stand-ins
  const open = nest([row("other", "/d/other"), row("web", "/d/pocketnote/web"), row("ios", "/d/pocketnote/ios"), row("pn", "/d/pocketnote/")], { groups: groups.slice(0, 1) });
  assert.deepEqual(shape(open), ["other", { pn: ["web", "ios"] }]);
});

test("Windows paths compare without case and with either slash", () => {
  const rows = [row("p", "C:\\Dev\\PocketNote"), row("w", "c:/dev/pocketnote/web")];
  assert.deepEqual(shape(nest(rows, { win: true })), [{ p: ["w"] }]);
});

test("the scan output parses, and inside a git checkout only nested checkouts are offered", () => {
  const scan = parseScan("top no\nsub\tweb\t.git package.json\nsub\tandroid\t.git build.gradle.kts settings.gradle.kts\nsub\tios\t.git PocketNote.xcodeproj\n");
  assert.deepEqual(scan.subs.map((s) => s.name), ["android", "ios", "web"]);
  assert.deepEqual(offered(scan).length, 3);
  assert.deepEqual(offered({ ...scan, top: true, subs: [...scan.subs, { name: "crate", markers: ["Cargo.toml"] }] }).map((s) => s.name), ["android", "ios", "web"]);
  assert.equal(kindOf(["PocketNote.xcodeproj", ".git"]), "Xcode \u00b7 git");
  assert.equal(kindOf(["package.json"]), "Node");
});

test("the scan command finds the projects one level down (sh)", { skip: process.platform === "win32" }, async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "atrous-scan-"));
  try {
    const mk = async (rel, file) => { await fs.mkdir(path.join(dir, rel), { recursive: true }); if (file) await fs.writeFile(path.join(dir, rel, file), ""); };
    await mk("backend/.git"); await mk("backend", "package.json");
    await mk("ios/PocketNote.xcodeproj");
    await mk("android", "settings.gradle.kts");
    await mk("docs", "README.md");
    await mk("node_modules/x", "package.json"); await mk("node_modules", "package.json");
    await mk(".hidden", "package.json");
    await mk("with space", "go.mod");
    const { cmd, args } = scanCommand(dir, false);
    const r = spawnSync(cmd, args, { encoding: "utf8" });
    assert.equal(r.status, 0, r.stderr);
    const scan = parseScan(r.stdout);
    assert.equal(scan.top, false);
    assert.deepEqual(scan.subs.map((s) => [s.name, kindOf(s.markers)]), [["android", "Gradle"], ["backend", "Node \u00b7 git"], ["ios", "Xcode"], ["with space", "Go"]]);
    assert.notEqual(spawnSync(cmd, scanCommand(path.join(dir, "missing"), false).args).status, 0);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
});
