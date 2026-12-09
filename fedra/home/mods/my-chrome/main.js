// Personal copy of the shipped `workspace-chrome` mod (cloned from 0.1.12). Changes: the
// footer's Settings opens mods/my-settings (Settings plus a "Usage & activity" tab); the brand
// shows the Atrous logo (atrous.png here); the brand copy links Fedra's agent skills.
import { View, div, image, svg } from "gpui-kit";
import { h_flex, v_flex } from "gpui-base";
import { theme, run, props, window, shared, setShared, updates, layout, exec, home, appHome, readTextFile } from "atrous";
import * as fs from "fs/promises";

const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");

// The agent skills Fedra ships (skills/<name> in the app home): atrous-agents (talk to another
// agent by its Atrous ID with atc); atrous-browser (drive the Browser panel) is retired, agents
// use Playwright: its links are taken away and never made again (RETIRED). Only agents
// running inside Atrous get them. Claude Code: Atrous's account launcher gives each one it starts
// the skills as a plugin for that session (accounts/launch.mjs, --plugin-dir), nothing in
// ~/.claude/skills. Codex can't take a skill for one launch: a link in ~/.codex/skills, and the
// skill says it's for Codex inside Atrous only. Checked once per start by the brand block (always
// in the Fedra layout): when Codex lacks the link (or it's broken), or an older Atrous's link is
// still in ~/.claude/skills, that skill's own install.mjs sets it right. It touches only these
// skills' links, never another app's skills. Each can be switched off with shared
// "<name>.link": false; the launcher leaves a switched-off or retired one out too.
const SKILLS = ["atrous-browser", "atrous-agents"];
const RETIRED = new Set(["atrous-browser"]); // as accounts/launch.mjs RETIRED_SKILLS
async function linkSkill(name) {
  const skill = `${slash(appHome())}/skills/${name}`;
  if (!(await readTextFile(`${skill}/install.mjs`).catch(() => null))) return; // not shipped here
  const h = slash(home());
  // A scratch or test home (ATROUS_HOME elsewhere) never takes over the person's agent skills.
  if (slash(appHome()).toLowerCase() !== `${h}/.config/atrous`.toLowerCase()) return;
  const shows = (dir) => readTextFile(`${h}/${dir}/skills/${name}/SKILL.md`).then(Boolean, () => false);
  const codex = await fs.readdir(`${h}/.codex`).then(() => true, () => false);
  // Switched off in the onboarding (or Settings), or retired: stays off, its Codex link too.
  const want = !RETIRED.has(name) && shared(`${name}.link`) !== false;
  const due = (await shows(".claude")) || (codex && want !== (await shows(".codex")));
  if (due) await exec("node", want ? [`${skill}/install.mjs`] : [`${skill}/install.mjs`, "--remove"]).catch(() => null);
}

function find(node, id) {
  if (node?.id === id) return node;
  for (const child of node?.children ?? []) {
    const found = find(child, id);
    if (found) return found;
  }
  return null;
}

// The sidebar's rail goes by its width, not a flag: dragging its edge narrows it too.
const narrow = () => (find(layout(), "sidebar")?.size?.px ?? Infinity) < 160;

// To the rail (on macOS wide enough for the traffic lights), or back to the width it had.
function toggleSidebar() {
  const width = find(layout(), "sidebar")?.size?.px;
  if (!narrow()) setShared("sidebar.width", width);
  // Mods edited before the rail went by width still read the flag.
  setShared("sidebar.collapsed", !narrow());
  run("layout.resize", { id: "sidebar", px: narrow() ? (shared("sidebar.width") ?? 268) : window()?.platform === "macos" ? 76 : 44 });
}

export default class WorkspaceChrome extends View {
  init(_props, cx) {
    if (!props()?.footer) cx.spawn(async () => { for (const name of SKILLS) await linkSkill(name).catch(() => null); });
  }
  button(id, label, action) {
    const t = theme();
    return div().id(id).size(26).flex_none().flex().items_center().justify_center().rounded(6).text_color(t.muted).hover(s => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()).on_click(action).child(label);
  }
  render() {
    const t = theme();
    const collapsed = narrow();
    if (props()?.footer) {
      const row = (id, icon, label, dim, action) => h_flex().id(id).h(28).px(8).gap(9).items_center().rounded(8)
        .text_color(dim ? t.dim : t.muted).hover(s => s.bg(t.hover).text_color(t.foreground)).cursor_pointer()
        .on_click(action).child(svg(`mods/my-chrome/${icon}.svg`).size(14))
        .when(!collapsed, el => el.child(label));
      // Add machine, then Settings; the usage card sits under them (its own block in the layout).
      // A dot by Settings when an update waits for the person (not during an automatic download).
      const { app, mode } = updates();
      const waiting = Boolean(app.ready || (app.available && !(mode === "auto" && app.downloading)));
      return v_flex().size_full().bg(t.chrome).border_t(1).border_color(t.border).px(8).pt(4).pb(4).text_size(13)
        .child(row("machine", "plus", "Add machine", true, () => run("mod.open", { name: "machine-add" })))
        .child(row("settings", "settings", "Settings", false, () => run("mod.open", { name: "my-settings" }))
          .when(waiting, el => el.child(div().size(6).rounded_full().bg(t.accent))));
    }
    return h_flex().size_full().bg(t.chrome).pl(collapsed ? 6 : 14).pr(10).gap(4).items_center().text_size(13.5)
      .when(window()?.platform === "macos" && !window()?.fullscreen && !collapsed, el => el.pl(76))
      .when(!collapsed, el => el.child(h_flex().flex_1().gap(8).items_center().child(image("mods/my-chrome/atrous.png").size(22)).child(div().font_semibold().text_color(t.foreground).child("Atrous"))))
      .when(!collapsed, el => el.child(this.button("search", svg("mods/my-chrome/search.svg").size(15), () => run("mod.open", { name: "picker" }))))
      // On the macOS rail the traffic lights fill the row; the agents list's » unfolds it.
      .when(!(collapsed && window()?.platform === "macos"), el => el.child(this.button("sidebar-toggle", svg("mods/my-chrome/sidebar.svg").size(15), toggleSidebar)));
  }
}
