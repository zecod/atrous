// Personal copy of the shipped `pane` header (cloned from 0.1.12). Change, marked
// `// smart split`: dragging the header (not just Atrous's top-center grip) hands the
// pane's terminal to the snap-split overlay, so it can go beside another pane of the
// tab, into its own tab, and so on (mods/snap-split).
//
// A pane's header, for layouts that frame their panes:
//   { "tab": "active", "pane": { "header": { "content": { "mod": "my-pane" } } } }
// Shows the program's icon (the app's program table), what the session is about (the title the
// agent gave it, as the sidebar shows it, else the program's name), the folder, and the agent's status; buttons lay out the tab (the split
// layouts, mods/snap-split's choose popup: where this pane goes), split, zoom and close this pane. Props from the app: { pane, terminal }. Click: focus the pane. The start screen of a
// new project (mods/start) gets no header. A Claude Code agent team's teammate (accounts/tmux.mjs)
// shows its icon and @name in the color Claude Code gave it, and that color underlines its header.

import { View, div, svg, image } from "gpui-kit";
import { h_flex } from "gpui-base";
import { panes, terminals, props, run, theme, home, openOverlay } from "atrous";
import { armDrag, dragMove, dragLeft, disarm } from "./drag-out.js"; // smart split

// A Claude Code agent team's teammate in its own pane (accounts/tmux.mjs labels it): its name
// and the color Claude Code gave it, as my-spaces/subagents.js shows them.
const TEAM_COLORS = { red: "#e5534b", blue: "#4c8dff", green: "#3fb950", yellow: "#d4a72c", purple: "#a371f7", orange: "#f0883e", pink: "#e86fae", cyan: "#39c5cf" };
function teammate(address) {
  if (!address) return null;
  const l = terminals().find((x) => x.address === address)?.labels ?? {};
  const name = l["atrous.teammate"];
  return name ? { name, color: TEAM_COLORS[String(l["atrous.color"] ?? "").toLowerCase()] ?? null } : null;
}

function icon(p, size, color) {
  if (!p?.icon) return null;
  return p.tint ? svg(p.icon).size(size).flex_none().text_color(color) : image(p.icon).w(size).h(size).flex_none();
}

const clean = (s) => (s ?? "").replace(/^[^\p{L}\p{N}]+/u, "").trim();
const isPath = (s) => /^[~/]|^[A-Za-z]:\\/.test(s) || s.includes("@");

// The session's title (Claude Code and others name their sessions; the spinner before it goes),
// as my-spaces' agentTitle has it; the program's name when the title is only that, or a path.
function sessionTitle(p) {
  const prog = p.program?.name;
  const live = clean(p.title);
  if (live && live !== prog && live.toLowerCase() !== p.program?.key && !isPath(live)) return live;
  return prog || p.title || "shell";
}

function folder(cwd) {
  if (!cwd) return "";
  const h = home();
  return cwd === h ? "~" : cwd.startsWith(h + "/") ? "~" + cwd.slice(h.length) : cwd;
}

export default class Pane extends View {
  init() { this.hovered = false; }

  me() {
    return panes().find((p) => p.pane === props()?.pane);
  }

  button(t, id, icon, command, args) {
    return div()
      .id(id)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()) // smart split: a button press isn't a drag
      .on_click((_e, cx) => {
        cx.stop_propagation();
        run(command, args);
      })
      .child(svg(`mods/pane/${icon}.svg`).size(14));
  }

  // The tab's split layouts (two columns ... a 2x2 grid): a popup where a click puts this pane.
  layoutButton(t, pane) {
    return div()
      .id(`ph-l-${pane}`)
      .p(3)
      .rounded(4)
      .text_color(t.dim)
      .hover((s) => s.bg(t.hover).text_color(t.foreground))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation()) // smart split: a button press isn't a drag
      .on_click((_e, cx) => {
        cx.stop_propagation();
        openOverlay({ mod: "snap-split", kind: "popup", frame: "none", width: 312, height: 172, props: { choose: true, pane } });
      })
      .tooltip("Split layouts")
      .child(svg("mods/my-pane/layouts.svg").size(14));
  }

  render(cx) {
    const t = theme();
    const p = this.me();
    if (!p) return div();
    // The new-project start screen (mods/start) has nothing to name, split or zoom: no header,
    // just its own background over the header's room.
    if (p.mod === "start") return div().size_full().bg(t.background);
    // A split layout's empty cell (mods/snap-assist) is called that, not by its mod's name.
    const name = p.mod === "snap-assist" ? "Empty cell" : sessionTitle(p);
    const mate = teammate(p.terminal);
    // A teammate's icon in its color, as Claude Code draws its teammates: Claude Code's, also while
    // its pane still waits for it.
    const pic = mate?.color ? svg("icons/claude.svg").size(14).flex_none().text_color(mate.color) : icon(p.program, 14, t.dim);
    const st = p.status;
    const pane = p.pane;
    return h_flex()
      .id(`pane-head-${pane}`)
      .size_full()
      .px(10)
      .gap(8)
      .items_center()
      .bg(t.background)
      .border_b(1)
      .border_color(mate?.color ?? t.border)
      .text_size(12)
      .on_hover((hovered, cx) => { this.hovered = hovered; if (!hovered) dragLeft(this); cx.notify(); }) // smart split: dragLeft
      .on_click(() => run("pane.focus", { pane }))
      // smart split: press, then move 6 px (or off the header) with the button down
      .when(Boolean(p.terminal), (el) => el
        .on_mouse_down("left", (e) => armDrag(this, p.terminal, e, { from: "pane" }))
        .on_mouse_move((e) => dragMove(this, e))
        .on_mouse_up("left", () => disarm(this)))
      .when(Boolean(pic), (el) => el.child(pic))
      .when(Boolean(mate), (el) => el.child(div().id(`ph-mate-${pane}`).flex_none().font_semibold()
        .text_color(mate.color ?? t.foreground).tooltip(`Agent team teammate @${mate.name}`).child(`@${mate.name}`)))
      .child(div().id(`ph-name-${pane}`).flex_shrink(1).min_w(40).truncate().max_w(420).font_medium().text_color(t.foreground)
        .when(name !== p.program?.name && Boolean(p.program?.name), (el) => el.tooltip(`${p.program.name}: ${name}`)).child(name))
      .child(div().flex_1().truncate().text_color(t.dim).child(folder(p.cwd)))
      .when(st === "working", el => el.child(svg("mods/workspace-chrome/spinner.svg").size(12).flex_none().text_color(t.working).spin(900)))
      .when(st === "blocked", el => el.child(div().flex_none().px(6).h(18).flex().items_center().rounded(5).bg(t.blocked + "26").text_size(10.5).font_semibold().text_color(t.blocked).child("Needs you")))
      .when(st === "done", el => el.child(div().size(7).flex_none().rounded(4).bg(t.done)))
      .when(this.hovered, el => el
        .child(this.layoutButton(t, pane))
        .child(this.button(t, `ph-r-${pane}`, "split-right", "pane.split", { direction: "right", pane }))
        .child(this.button(t, `ph-d-${pane}`, "split-down", "pane.split", { direction: "down", pane }))
        .child(this.button(t, `ph-z-${pane}`, p.zoomed ? "unzoom" : "zoom", "pane.zoom", { pane }))
        .child(this.button(t, `ph-x-${pane}`, "close", "pane.close", { pane })));
  }
}
