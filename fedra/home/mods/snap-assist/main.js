// An empty cell of a split layout (tab.arrange from mods/snap-split): what goes here, as
// Windows' Snap Assist asks after a window snaps. It looks like the project start screen
// (mods/start): a card per installed agent, in agent-order.js's order, sized to the cell.
//   - Agents of this space in its other tabs, first: moved here (terminal.park, then
//     terminal.keep "into" this pane: this cell's place and share).
//   - Start an agent, or open a terminal: terminal.open "into" this pane.
//   - Leave empty: the cell closes and its neighbours take the room.
//
// Props from tab.arrange: { pane } (this cell's own pane id).

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, run, theme, panes, agents, spaces, terminals, notify } from "atrous";
import { agentOrder, noteAgentUse, cachedAgents, loadAgents } from "./agent-order.js";

const GAP = 10;
const CARD_MIN = 132; // px: the narrowest a card gets before a column goes
const CARD_MAX = 172;
const COLS = 4;
const clip = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export default class SnapAssist extends View {
  init(_props, cx) {
    this.busy = null; // the name of what's on its way here
    this.width = 600;
    this.height = 400;
    this.agentList = cachedAgents(this.machine()); // the last list, at once; checked again below
    this.loaded = false;
    cx.spawn(async (cx) => {
      try { this.agentList = await loadAgents(this.machine()); } catch {}
      this.loaded = true;
      cx.notify();
    });
  }

  me() { return props()?.pane ?? null; }
  tab() { return panes().find((p) => p.pane === this.me())?.tab ?? null; }
  space() {
    const tab = this.tab();
    return spaces().find((s) => (s.tabs ?? []).some((t) => t.id === tab)) ?? null;
  }
  machine() { return this.space()?.machine ?? null; }

  // The agents of this space in its other tabs. Only this computer's: a pane stays on its machine.
  others() {
    const tab = this.tab(), sp = this.space();
    if (!tab || !sp || sp.machine) return [];
    return agents().filter((a) => a.space === sp.id && a.tab !== tab && !a.address.includes("/"));
  }

  bring(a, cx) {
    if (this.busy) return;
    const me = this.me(), addr = a.address;
    this.busy = a.title || a.program?.name || addr;
    this.bringing = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const shown = () => panes().some((p) => p.terminal === addr);
      const here = () => panes().some((p) => p.terminal === addr && p.tab === this.tab());
      const term = () => terminals().find((t) => t.address === addr);
      const until = async (test, ms) => {
        for (let n = 0; n < ms; n += 50) {
          if (test()) return true;
          await cx.sleep(50);
        }
        return test();
      };
      // Out of its own tab first (an emptied tab closes), then into this cell. When this view
      // goes, the move already happened: its pane took this one's place.
      if (shown()) {
        run("terminal.park", { terminal: addr });
        await until(() => !shown() && !term()?.labels?.["atrous.tab"] && term()?.keep === false, 3000);
        await cx.sleep(150);
      }
      run("terminal.keep", { terminal: addr, place: "into", pane: me });
      if (!(await until(here, 2500))) {
        notify({ title: `Couldn't bring ${this.busy} here`, body: "It's still running. Click to bring it back as a tab.", level: "warning",
          action: { name: "terminal.keep", args: { terminal: addr, place: "tab" } } });
        this.busy = null;
        cx.notify();
      }
    });
  }

  // An agent (null: a terminal) started in this cell.
  start(agent, cx) {
    if (this.busy) return;
    this.busy = agent ? agent.name : "a terminal";
    this.bringing = false;
    if (agent) noteAgentUse(agent.key);
    run("terminal.open", { ...(agent ? { argv: agent.run } : {}), place: "into", pane: this.me() });
    // Still here a moment later (it couldn't start): the cards work again.
    cx.timer.after(3000, (cx) => { this.busy = null; cx.notify(); });
    cx.notify();
  }

  // ---- drawing (mods/start's cards) ----

  tile(p, size) {
    const glyph = Math.round(size * 0.58);
    return div().size(size).flex_none().rounded(Math.round(size * 0.27)).bg(p?.tile ?? "#1c1d21").flex().items_center().justify_center()
      .when(Boolean(p?.icon), (el) => el.child(p.tint ? svg(p.icon).size(glyph).text_color(p.color ?? "#ffffff") : image(p.icon).size(glyph)));
  }

  // A card: the tile above the name (and a line under it); `compact`: one line, for small cells.
  card(t, id, p, name, sub, w, compact, action) {
    const base = (el) => el.id(id).w(w).rounded(12).border_1().border_color(t.border).bg(t.surface).cursor_pointer()
      .when(Boolean(this.busy), (e) => e.opacity(0.6))
      .hover((s) => s.bg(t.raised).border_color(t.input))
      .on_click(action).tooltip(sub ? `${name} · ${sub}` : name);
    const label = v_flex().flex_1().min_w(0)
      .child(div().truncate().text_size(compact ? 13.5 : 14).font_semibold().text_color(t.foreground).child(name))
      .when(Boolean(sub), (el) => el.child(div().truncate().text_size(11.5).text_color(t.dim).child(sub)));
    if (compact) return base(h_flex()).h(sub ? 54 : 50).px(12).gap(11).items_center().child(this.tile(p, 30)).child(label);
    return base(v_flex()).h(sub ? 104 : 94).p(14).justify_between().child(this.tile(p, 34)).child(label);
  }

  head(t, text) {
    return div().pb(10).text_size(11.5).font_semibold().text_color(t.dim).child(text);
  }

  button(t, id, icon, label, action) {
    return h_flex().id(id).h(30).px(11).gap(8).items_center().rounded(8).cursor_pointer().text_size(13).text_color(t.muted)
      .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(action)
      .child(svg(icon).size(14)).child(label);
  }

  render() {
    const t = theme();
    const installed = agentOrder(this.agentList).installed;
    const others = this.others();
    // As many columns as fit (up to 4), the cards sharing the width; one line each when the cell
    // is narrow or short (two rows of big cards wouldn't fit).
    const avail = Math.max(CARD_MIN, Math.min(this.width - 40, COLS * CARD_MAX + (COLS - 1) * GAP));
    const cols = Math.max(1, Math.min(COLS, Math.floor((avail + GAP) / (CARD_MIN + GAP))));
    const compact = cols <= 2 || this.height < 430;
    const cardW = compact ? Math.floor((avail - GAP * (cols - 1)) / cols) : Math.min(CARD_MAX, Math.floor((avail - GAP * (cols - 1)) / cols));
    const rowW = Math.max(1, Math.min(cols, Math.max(installed.length, others.length) || cols)) * (cardW + GAP) - GAP;
    const grid = (cards) => h_flex().w_full().flex_wrap().gap(GAP).children(cards);
    const content = this.busy
      ? h_flex().gap(9).items_center().py(10).text_size(13).text_color(t.muted)
        .child(svg("mods/start/spinner.svg").size(14).flex_none().text_color(t.accent).spin(900))
        .child(div().truncate().child(`${this.bringing ? "Bringing" : "Starting"} ${clip(this.busy, 40)}…`))
      : v_flex().w(rowW)
        .when(others.length > 0, (el) => el
          .child(this.head(t, "FROM THIS SPACE"))
          .child(grid(others.map((a, i) => this.card(t, `sa-agent-${i}`, a.program, clip(a.title || a.program?.name || a.address, 48),
            a.tab_name ? `in ${a.tab_name}` : a.address, cardW, true, (_e, cx) => this.bring(a, cx)))))
          .child(div().h(18)))
        .child(this.head(t, "START AN AGENT"))
        .child(installed.length
          ? grid(installed.map((a) => this.card(t, `sa-new-${a.key}`, a, a.name, null, cardW, compact, (_e, cx) => this.start(a, cx))))
          : div().py(6).text_size(12.5).text_color(t.dim).child(this.loaded ? "No coding agents on this computer yet." : "Looking for your agents…"))
        .child(h_flex().pt(14).gap(4)
          .child(this.button(t, "sa-terminal", "mods/start/terminal.svg", "Open a terminal", (_e, cx) => this.start(null, cx)))
          .child(this.button(t, "sa-leave", "mods/start/x.svg", "Leave empty", () => run("pane.close", { pane: this.me() }))));
    // Absolute box outside, scroll area inside (overflow_y_scrollbar wraps its element): a cell
    // too small for everything scrolls.
    return div().id("snap-assist").size_full().bg(t.background)
      .on_size_change((size, cx) => {
        if (Math.abs(size.width - this.width) < 1 && Math.abs(size.height - this.height) < 1) return;
        this.width = size.width;
        this.height = size.height;
        cx.notify();
      })
      .child(v_flex().id("sa-scroll").size_full().overflow_y_scrollbar()
        .child(v_flex().w_full().min_h(this.height).items_center().justify_center().p(20).child(content)));
  }
}
