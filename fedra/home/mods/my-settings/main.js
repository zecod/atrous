// My settings: a copy of the stock Settings (herdr-app's frame/settings, kept in step with its later changes) with an "Accounts" section
// (accounts.js: several Claude Code / Codex logins) and a "Usage & activity" section (usage.js).
// Writes changes immediately; no Save step.
//
// Open: `mod.open my-settings` (Look), `mod.open accounts` (Accounts), or openOverlay({ mod:
// "my-settings", kind: "dialog", width: 960, height: 660, props: { section: "usage" } }) for a
// section ({ section: "accounts", login: { tool, id } } opens that account's sign-in too). While it's open, `my-settings.section:<id>` (keys.json, `atrous do`) shows a
// section: look, machines, alerts, updates, privacy, accounts, skills, usage; `my-settings.opencode:on|off`
// flips Privacy's OpenCode switch; `my-settings.refresh`
// refreshes the usage numbers; `my-settings.login:<tool>:<id>` opens the login window of an added
// account. With props { section: "usage", only: true } it is the standalone usage dialog instead
// (what `mod.open usage-stats` opens).

import { View, div, svg, image } from "gpui-kit";
import { v_flex, h_flex, Scrollbar, InputState, Input, Popup } from "gpui-base";
import { core, run, exec, home, theme, themes, fonts, updates, settings, layout, layoutOptions, unavailableLayoutOptions, layouts, shared, setShared, appHome, readTextFile, writeTextFile, playSound, props, closeOverlay, notify, window, nextCommand } from "atrous";
import { UsagePage } from "./usage.js";
import { AccountsPage } from "./accounts.js";
import { SkillsPage } from "./skills.js";

const I = (name) => `mods/my-settings/${name}.svg`;

// OpenCode's status in Atrous: opencode/atrous-status.js, an OpenCode plugin that reports
// working / idle / needs you as OSC 7501 (OpenCode doesn't), put in OpenCode's global plugins
// folder by opencode/install.mjs. On by default (shared "agents.opencodeStatus" !== false); the
// status bar (my-status) installs it on start while it's on and missing. A scratch or test home
// (ATROUS_HOME elsewhere) never touches the person's OpenCode.
const slash = (p) => String(p ?? "").replace(/\\/g, "/").replace(/\/+$/, "");
async function opencodeStatus(op) {
  const h = slash(home());
  if (slash(appHome()).toLowerCase() !== `${h}/.config/atrous`.toLowerCase()) return { ok: false, why: "This Atrous runs from another home (ATROUS_HOME): it leaves OpenCode alone." };
  const r = await exec("node", [`${slash(appHome())}/mods/my-settings/opencode/install.mjs`, op, "--home", h]).catch((e) => ({ code: -1, stdout: "", stderr: String(e) }));
  try { return JSON.parse(r.stdout); } catch { return { ok: false, why: (r.stderr || "node didn't run").trim().split("\n")[0] }; }
}

const SECTIONS = [
  { id: "look", title: "Look", icon: "palette" },
  ...(window()?.platform === "macos" ? [{ id: "keyboard", title: "Keyboard", icon: "keyboard" }] : []),
  { id: "machines", title: "Machines", icon: "server" },
  { id: "alerts", title: "Alerts", icon: "bell" },
  { id: "updates", title: "Updates", icon: "refresh" },
  { id: "privacy", title: "Privacy", icon: "shield" },
  { id: "accounts", title: "Accounts", icon: "users" },
  { id: "skills", title: "Skills", icon: "sk-skills" },
  { id: "usage", title: "Usage & activity", icon: "us-activity" },
];
// The usage page's content width in this dialog (960 wide, nav 190 + border, padding 2 × 28):
// the heatmap is laid out for it before its first measurement.
const USAGE_WIDTH = 713;

const LOOKS = { fedra: "Fedra", flow: "Flow", terminals: "Terminals", main: "Classic" };
// Layouts left out of the picker unless shown now (Classic, the stock layout Fedra replaces).
// Still reachable with Ctrl+Shift+L.
const HIDDEN_LOOKS = new Set(["main"]);
const APPEARANCES = [
  [null, "System"],
  ["light", "Light"],
  ["dark", "Dark"],
];

// What the app uses when settings.json names no font (settings.rs).
const DEFAULT_FONT = "JetBrains Mono";
const DEFAULT_UI_FONT = "Geist";

export default class Settings extends View {
  init(_props, cx) {
    const asked = props()?.section;
    this.section = SECTIONS.some((s) => s.id === asked) ? asked : "look";
    // The standalone usage dialog: only the usage page, at the size it was opened with.
    this.only = Boolean(props()?.only) && this.section === "usage";
    this.usage = null; // the usage page, made the first time its section shows
    this.usageFocus = 0;
    this.accounts = null; // the accounts page, likewise
    this.loginAsk = 0;
    this.skills = null; // the skills page (skills.js), likewise
    this.skillsFocus = 0;
    this.picking = null; // "font" | "ui_font" | "wsl" while its list is open
    this.filter = "";
    this.fontInput = InputState.new({ placeholder: "Type to search fonts" });
    this.fontInput.on("change", (_e, cx) => { this.filter = this.fontInput.value(); cx.notify(); });
    this.renameInput = InputState.new();
    this.renameInput.on("focus", (_e, cx) => { this.renameFocused = true; cx.notify(); });
    this.renameInput.on("blur", (_e, cx) => { this.renameFocused = false; cx.notify(); });
    this.renameInput.on("change", (_e, cx) => { if (this.machineEdit?.action === "rename") this.machineEdit.name = this.renameInput.value(); cx.notify(); });
    this.renameInput.on("submit", (_e, cx) => {
      const edit = this.machineEdit;
      if (edit?.action === "rename") this.machineAction(edit.machine, "rename", cx, edit.name);
    });
    this.person = {};
    this.raw = null;
    this.previews = Object.create(null);
    this.previewsOf = "";
    this.layoutTitles = Object.create(null);
    this.machineList = null;
    this.machineLoading = false;
    this.machineError = null;
    this.machineBusy = {};
    this.machineResults = {};
    this.machineEdit = null;
    this.machineNotice = null;
    this.wslDistros = [];
    this.wslListError = null;
    this.handle = cx.focus_handle();
    this.handle.focus();
    if (this.section === "usage") this.showUsage(cx); // after: it takes the keyboard
    // props { section: "accounts", login: { tool, id } } (the usage card's Reconnect): that sign-in too.
    const login = props()?.login;
    if (this.section === "accounts") this.showAccounts(cx, login?.tool && login?.id ? { tool: login.tool, id: login.id, n: ++this.loginAsk } : undefined);
    if (this.section === "skills") this.showSkills(cx);
    cx.spawn(async (cx) => {
      await this.load();
      if (this.section === "machines") await this.loadMachines();
      cx.notify();
    });
    // After "Check now": follow the look (the answer comes from the app), then
    // "Up to date" for a moment.
    cx.timer.every(300, (cx) => {
      if (!this.asked) return;
      if (updates().checking) this.asked = Date.now();
      else if (Date.now() - this.asked >= 3000) this.asked = null;
      cx.notify();
    });
    cx.timer.every(3000, (cx) => {
      if (this.section !== "machines") return;
      cx.spawn(async (cx) => {
        await this.loadMachines();
        cx.notify();
      });
    });
    // keys.json / `atrous do my-settings.section:usage`: show a section.
    cx.spawn(async (cx) => {
      for (;;) {
        const c = String(await nextCommand());
        if (c === "refresh") {
          // Refreshes the usage numbers (shows that section first).
          if (!this.only && this.section !== "usage") this.go("usage", cx);
          this.usageRefresh = (this.usageRefresh ?? 0) + 1;
          this.showUsage(cx);
          continue;
        }
        if (c.startsWith("opencode:") && !this.only) {
          // opencode:on|off: the Privacy section's "OpenCode status in Atrous" switch.
          this.go("privacy", cx);
          this.setOpencode(c.slice(9) === "on", cx);
          continue;
        }
        if (c.startsWith("login:") && !this.only) {
          // login:<tool>:<id>: the Accounts section, then that account's login window.
          const [, tool, id] = c.split(":");
          this.go("accounts", cx);
          this.showAccounts(cx, { tool, id, n: ++this.loginAsk });
          continue;
        }
        const id = c.startsWith("section:") ? c.slice(8) : SECTIONS.some((s) => s.id === c) ? c : null;
        if (id && SECTIONS.some((s) => s.id === id) && !this.only) this.go(id, cx);
      }
    });
  }

  // Shows a section (the nav's click, or a command).
  go(id, cx) {
    this.section = id;
    this.picking = null;
    this.machineEdit = null;
    if (id === "usage") this.showUsage(cx);
    else this.handle.focus();
    if (id === "accounts") this.showAccounts(cx);
    if (id === "skills") this.showSkills(cx);
    if (id === "machines") cx.spawn(async (cx) => { await this.loadMachines(); cx.notify(); });
    if (id === "privacy") cx.spawn(async (cx) => { this.opencode = await opencodeStatus("status"); cx.notify(); });
    cx.notify();
  }

  // The OpenCode switch: puts the plugin in or takes it out at once, then says where it is.
  setOpencode(on, cx) {
    setShared("agents.opencodeStatus", on);
    this.opencodeBusy = true;
    cx.notify();
    cx.spawn(async (cx) => {
      const r = await opencodeStatus(on ? "install" : "remove");
      this.opencode = { ...(await opencodeStatus("status")), error: r?.ok === false ? r.why : null };
      this.opencodeBusy = false;
      cx.notify();
    });
  }

  opencodeNote() {
    const o = this.opencode;
    if (this.opencodeBusy || !o) return null;
    if (o.error) return o.error;
    if (o.installed) return `Plugin in ${o.target.replace(/\\/g, "/").replace(slash(home()), "~")}`;
    if (o.foreign) return "Another atrous-status.js is in OpenCode's plugins folder: left alone.";
    if (shared("agents.opencodeStatus") !== false && !o.opencode) return "OpenCode isn't set up on this computer: Atrous adds the plugin once it is.";
    return null;
  }

  // The usage page is a retained view (usage.js): made once, then it keeps its state while
  // other sections show. A new focus token gives it the keyboard (R refreshes).
  showUsage(cx) {
    const p = { mode: this.only ? "standalone" : "embedded", overlay: props()?.overlay, width: this.only ? undefined : USAGE_WIDTH, focus: ++this.usageFocus, refresh: this.usageRefresh };
    if (!this.usage) this.usage = cx.new(UsagePage, p);
    else this.usage.set_props(p);
  }

  // The accounts page (accounts.js), retained like the usage page. `login`: { tool, id, n } asks it
  // to open that account's login window (a new n each time).
  showAccounts(cx, login) {
    const p = { login: login ?? this.accountsLogin ?? null };
    this.accountsLogin = p.login;
    if (!this.accounts) this.accounts = cx.new(AccountsPage, p);
    else this.accounts.set_props(p);
  }

  // The skills page (skills.js), retained too; a new focus token puts the keyboard in its search box.
  showSkills(cx) {
    const p = { focus: ++this.skillsFocus };
    if (!this.skills) this.skills = cx.new(SkillsPage, p);
    else this.skills.set_props(p);
  }

  file() {
    return `${appHome()}/settings.json`;
  }

  // Each layout file may name itself and a picture of itself.
  loadPreviews(names, cx) {
    const key = names.join("\n");
    this.previewsOf = key;
    cx.spawn(async (cx) => {
      const previews = Object.create(null);
      const titles = Object.create(null);
      for (const name of names) {
        try {
          const { title, preview } = JSON.parse((await readTextFile(`${appHome()}/layouts/${name}.json`)) ?? "{}");
          if (typeof preview === "string" && preview) previews[name] = preview;
          if (typeof title === "string" && title.trim()) titles[name] = title.trim();
        } catch {}
      }
      if (this.previewsOf !== key) return;
      this.previews = previews;
      this.layoutTitles = titles;
      cx.notify();
    });
  }

  // `broken`: settings.json doesn't parse (mid-edit), or isn't an object, so
  // nothing may be written over it.
  async load() {
    this.raw = await readTextFile(this.file());
    try {
      const person = this.raw ? JSON.parse(this.raw) : {};
      this.broken = !person || typeof person !== "object" || Array.isArray(person);
      this.person = this.broken ? {} : person;
    } catch {
      this.person = {};
      this.broken = true;
    }
  }

  // Changes settings.json the way an agent would: read, change, write back
  // only if nobody changed it meanwhile (else read again and redo). Says so
  // when it couldn't.
  change(edit, cx) {
    cx.spawn(async (cx) => {
      const failed = await this.save(edit);
      if (failed) notify({ ...failed, level: "error" });
      cx.notify();
    });
  }

  // The toast saying why `edit` wasn't written, or null once it is.
  async save(edit) {
    let error;
    for (let attempt = 0; attempt < 3; attempt++) {
      let next;
      try {
        await this.load();
        if (this.broken) return { title: "settings.json has errors: fix it first" };
        next = JSON.parse(JSON.stringify(this.person));
        edit(next);
      } catch (e) {
        return { title: "Cannot read settings.json", body: String(e?.message ?? e) };
      }
      try {
        await writeTextFile(this.file(), JSON.stringify(next, null, 2) + "\n", this.raw);
        this.person = next;
        return null;
      } catch (e) {
        error = e;
      }
    }
    return { title: "Not saved to settings.json", body: String(error?.message ?? error) };
  }

  close() {
    closeOverlay(props().overlay);
  }

  // Pieces ---------------------------------------------------------------

  heading(t, text, count) {
    return h_flex().items_center().gap(6).px(2).pb(8).text_size(13).font_semibold().text_color(t.foreground)
      .child(text)
      .when(count !== undefined, (el) => el.child(div().text_color(t.muted).font_medium().child(String(count))));
  }

  caption(t, text) {
    return div().px(2).pt(8).text_size(12).line_height("17px").text_color(t.muted).child(text);
  }

  rows(t, rows) {
    return v_flex().w_full().children(rows.map((row, i) => i ? row.border_t(1).border_color(t.border) : row));
  }

  card(t, rows) {
    return this.rows(t, rows).rounded(11).border_1().border_color(t.border).bg(t.surface);
  }

  group(t, title, rows, caption) {
    return v_flex().w_full()
      .child(this.heading(t, title))
      .child(this.card(t, rows))
      .when(Boolean(caption), (el) => el.child(this.caption(t, caption)));
  }

  // One setting: what it is on the left, the control on the right.
  row(t, title, about, control) {
    return h_flex()
      .w_full()
      .min_h(52)
      .px(16)
      .py(12)
      .gap(12)
      .items_center()
      .flex_wrap()
      .child(
        v_flex()
          .flex_grow(1)
          .flex_basis(130)
          .min_w(0)
          .gap(3)
          .child(div().text_size(13.5).text_color(t.foreground).child(title))
          .when(Boolean(about), (el) => el.child(div().text_size(12).line_height("17px").text_color(t.muted).child(about))),
      )
      .child(div().flex_none().max_w_full().child(control));
  }

  button(t, id, label, onClick) {
    return div()
      .id(id)
      .px(12)
      .py(5)
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .cursor_pointer()
      .text_size(13)
      .text_color(t.foreground)
      .hover((s) => s.bg(t.hover))
      .on_click(onClick)
      .child(label);
  }

  // − value +
  stepper(t, id, value, onMinus, onPlus) {
    const b = (k, label, f) =>
      div()
        .id(`${id}-${k}`)
        .w(28)
        .h(28)
        .flex()
        .items_center()
        .justify_center()
        .cursor_pointer()
        .text_size(15)
        .text_color(t.muted)
        .hover((s) => s.bg(t.hover).text_color(t.foreground))
        .on_click(f)
        .child(label);
    return h_flex()
      .items_center()
      .rounded(7)
      .border_1()
      .border_color(t.border)
      .bg(t.raised)
      .overflow_hidden()
      .child(b("minus", "\u2212", onMinus))
      .child(div().w(54).text_size(13).text_color(t.foreground).flex().justify_center().child(value))
      .child(b("plus", "+", onPlus));
  }

  toggle(t, id, on, onClick) {
    return div()
      .id(id)
      .w(36)
      .h(20)
      .rounded(10)
      .p(2)
      .cursor_pointer()
      .bg(on ? t.accent : t.hover)
      .flex()
      .when(on, (el) => el.justify_end())
      .on_click(onClick)
      .child(div().w(16).h(16).rounded(8).bg(on ? t.accent_foreground : t.muted));
  }

  // Look -----------------------------------------------------------------

  // A small drawing of each layout, in the theme's colors (as the welcome draws them).
  preview(t, name) {
    const row = () => div().flex().flex_row();
    const col = () => div().flex().flex_col();
    const term = (bg = t.background, edge = t.border) => div().flex_1().rounded(2).bg(bg).border_1().border_color(edge);
    const line = (w, c = t.dim) => div().h(3).w(w).flex_none().rounded(2).bg(c);
    const lines = (n, c) => col().gap(4).p(5).children([...Array(n)].map((_, i) => line(i % 2 ? 22 : 32, c)));
    const frame = (el) => el.size_full().rounded(6).overflow_hidden().border_1().border_color(t.border).bg(t.surface);
    if (name === "main")
      return frame(row()).bg(t.chrome)
        .child(col().w(36).child(lines(4)))
        .child(col().flex_1().min_w(0).pr(5).pb(6)
          .child(row().h(14).items_end().gap(4).pl(8)
            .child(div().w(24).h(10).rounded_t(3).bg(t.background))
            .child(line(14).self_center()))
          .child(row().flex_1().rounded(3).overflow_hidden().bg(t.background)
            .child(col().flex_1().border_r(1).border_color(t.border).child(lines(2)))
            .child(col().flex_1().child(lines(2)))));
    if (name === "terminals") {
      const card = () => col().flex_1().rounded(4).border_1().border_color("#2c2f34").bg("#17191c").child(row().h(7).px(3).items_center().border_b(1).border_color("#25282c").child(line(14, "#5d6168")));
      return frame(col())
        .bg("#131619")
        .p(4)
        .gap(4)
        .child(row().h(10).gap(3).p(1).rounded(4).bg("#1d1f22").child(div().w(30).rounded(3).bg("#34373c").border_1().border_color("#4a4d53")).child(div().w(30)))
        .child(row().flex_1().gap(4).child(card()).child(card()));
    }
    // A layout of the person's own: a plain frame.
    return frame(col()).child(row().h(11).border_b(1).border_color(t.border)).child(row().flex_1().p(4).child(term()));
  }

  pickerTile(t, selected) {
    return v_flex().gap(4).p(3).rounded(8).border_2()
      .border_color(selected ? t.accent : "#00000000")
      .cursor_pointer()
      .hover((s) => s.bg(t.hover));
  }

  layoutTitle(name) {
    return this.layoutTitles?.[name] || (Object.hasOwn(LOOKS, name) ? LOOKS[name] : name);
  }

  layoutThumbnail(t, name, height) {
    const preview = this.previews[name];
    return div().w_full().h(height).overflow_hidden()
      .child(preview ? image(preview).w_full().h(height).rounded(6).border_1().border_color(t.border) : this.preview(t, name));
  }

  layoutTile(t, name, selected, title) {
    return this.pickerTile(t, selected)
      .id(`st-l-${name}`)
      .role("button")
      .accessibility_label(selected ? `${title}, in use` : title)
      .tooltip(title)
      .on_click((_e, cx) => {
        run("layout.switch", { name });
        cx.notify();
      });
  }

  layoutPicker(t, cx) {
    const current = shared("layout") ?? "main";
    // Shipped looks in the welcome's order, then the person's own; new files show up by themselves.
    const shipped = Object.keys(LOOKS);
    const rank = (n) => (shipped.includes(n) ? shipped.indexOf(n) : shipped.length);
    // Classic (the stock layout Fedra replaces) stays out of the list unless it's in use.
    const names = [...layouts()].filter((n) => !HIDDEN_LOOKS.has(n) || n === current).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
    const details = names.includes(current) ? names : [...names, current];
    if (details.join("\n") !== this.previewsOf) this.loadPreviews(details, cx);
    const others = names.filter((name) => name !== current);
    const title = layout()?.title?.trim() || this.layoutTitle(current);
    const options = this.layoutOptionRows(t);
    const active = h_flex().w_full().px(16).py(14).gap(16).items_center().flex_wrap()
      .child(this.layoutTile(t, current, true, title).w(162).max_w_full().child(this.layoutThumbnail(t, current, 86)))
      .child(v_flex().flex_grow(1).flex_basis(125).min_w(0).gap(5)
        .child(h_flex().items_center().flex_wrap().gap(8)
          .child(div().text_size(15).font_semibold().text_color(t.foreground).child(title))
          .child(div().px(7).py(2).rounded(6).bg(t.hover).text_size(11).font_medium().text_color(t.accent).child("In use")))
        .when(!options, (el) => el.child(div().text_size(12).text_color(t.muted).child("This layout has no options."))));
    return v_flex().w_full().gap(26)
      .child(this.group(t, "Layout", options ? [active, options] : [active]))
      .when(others.length > 0, (el) => el.child(v_flex().w_full()
        .child(this.heading(t, "Other layouts", others.length))
        .child(h_flex().w_full().flex_wrap().gap(6)
          .children(others.map((name) => {
            const title = this.layoutTitle(name);
            return this.layoutTile(t, name, false, title)
              .w(98)
              .max_w_full()
              .child(this.layoutThumbnail(t, name, 50))
              .child(div().w_full().truncate().text_size(12).text_color(t.muted).child(title));
          })))));
  }

  layoutOptionRows(t) {
    const shown = layout();
    const unavailable = unavailableLayoutOptions();
    const entries = Object.entries(shown?.options ?? {}).filter(([, option]) => option.kind === "switch" || option.kind === "choice");
    if (!entries.length) return null;

    const name = shared("layout");
    const title = shown.title?.trim() || this.layoutTitle(name);
    const active = layoutOptions();
    const change = (key, edit, cx) => this.change((p) => {
      const layouts = p.layouts;
      const previous = layouts && Object.hasOwn(layouts, name) ? layouts[name] : undefined;
      const ensureMap = (object, path) => {
        if (object !== undefined && (!object || typeof object !== "object" || Array.isArray(object)))
          throw new Error(`${path} must be an object`);
      };
      ensureMap(layouts, "layouts");
      ensureMap(previous, `layouts.${name}`);
      const saved = previous && Object.hasOwn(previous, key) ? previous[key] : undefined;
      p.layouts = { ...layouts, [name]: { ...previous, [key]: edit(saved) } };
    }, cx);

    return v_flex()
      .w_full()
      .child(h_flex().px(16).pt(10).gap(8).flex_wrap().items_center()
        .child(div().text_size(12).font_medium().text_color(t.muted).child(`${title} options`))
        .child(div().text_size(12).text_color(t.muted).child("Only affects this layout.")))
      .child(this.rows(t, entries.map(([key, option]) => {
        const id = `st-opt-${key}`;
        const value = Object.hasOwn(active, key) ? active[key] : option.default;
        const availability = Object.hasOwn(unavailable, key) ? unavailable[key] : null;
        const blocked = availability?.blocked ?? {};
        const missing = [...new Set(Object.values(blocked).flat())].join(", ");
        const description = [option.description, missing && `Requires mod: ${missing}.`].filter(Boolean).join(" ");
        const isSwitch = option.kind === "switch";
        const choose = (value, cx) => change(key, () => isSwitch ? value === "on" : value, cx);
        if (isSwitch && !availability) {
          const control = this.toggle(t, id, value, (_e, cx) => change(key, (saved) => !(typeof saved === "boolean" ? saved : option.default), cx));
          return this.row(t, option.label, description, control);
        }
        const choices = isSwitch ? [{ value: "off", label: "Off" }, { value: "on", label: "On" }] : option.choices;
        const control = this.layoutOptionPicker(t, id, choices, availability ? availability.active : value, choose, blocked);
        return this.row(t, option.label, description, control);
      })));
  }

  layoutOptionPicker(t, id, choices, selected, choose, blocked) {
    return h_flex()
      .max_w(256)
      .flex_wrap()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        choices.map(({ value, label }, index) => {
          const enabled = !Object.hasOwn(blocked, value);
          return div()
            .id(`${id}-${index}`)
            .max_w(240)
            .truncate()
            .tooltip(label)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .when(selected === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(selected !== value, (el) => el.text_color(enabled ? t.muted : t.dim))
            .when(enabled, (el) => el.cursor_pointer()
              .when(selected !== value, (el) => el.hover((s) => s.text_color(t.foreground)))
              .on_click((_e, cx) => choose(value, cx)))
            .child(label);
        }),
      );
  }

  segmented(t, id, options, current, select) {
    return h_flex()
      .p(2)
      .gap(2)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      .children(
        options.map(([value, label]) =>
          div()
            .id(`${id}-${label}`)
            .px(12)
            .py(4)
            .rounded(6)
            .text_size(13)
            .cursor_pointer()
            .when(current === value, (el) => el.bg(t.raised).text_color(t.foreground).border_1().border_color(t.border))
            .when(current !== value, (el) => el.text_color(t.muted).hover((s) => s.text_color(t.foreground)))
            .on_click((_e, cx) => select(value, cx))
            .child(label),
        ),
      );
  }

  appearancePicker(t) {
    return this.segmented(t, "st-ap", APPEARANCES, this.person.appearance ?? null, (value, cx) =>
      this.change((p) => {
        if (value === null) delete p.appearance;
        else p.appearance = value;
      }, cx),
    );
  }

  themePicker(t, light) {
    const s = settings();
    const current = light ? s.theme_light : s.theme_dark;
    return h_flex()
      .max_w_full()
      .flex_wrap()
      .gap(6)
      .children(
        // A theme named like a layout (themes/fedra.json) is that layout's own.
        themes()
          .filter((x) => Boolean(x.light) === light && (x.name === shared("layout") || !layouts().includes(x.name)))
          .map(({ name, colors: c }) => {
          const on = name === current;
          const label = name.replace(/[-_]+/g, " ").replace(/(^|\s)\p{L}/gu, (initial) => initial.toUpperCase());
          const dot = (color) => div().w(6).h(6).rounded(3).bg(color);
          return this.pickerTile(t, on)
            .id(`st-t-${name}`)
            .role("button")
            .accessibility_label(label)
            .aria_selected(on)
            .tooltip(label)
            .w(90)
            .on_click((_e, cx) => {
              run("app.theme", { name });
              cx.notify();
            })
            .child(
              v_flex()
                .h(30)
                .w_full()
                .p(5)
                .justify_end()
                .gap(3)
                .rounded(6)
                .border_1()
                .border_color(t.border)
                .bg(c.background)
                .child(div().h(3).w(36).rounded(2).bg(c.terminal_foreground))
                .child(h_flex().gap(4).child(dot(c.accent)).child(dot(c.ansi1)).child(dot(c.ansi2)).child(dot(c.ansi3)).child(dot(c.ansi5))),
            )
            .child(
              div().w_full().truncate().text_center().text_size(11).text_color(on ? t.foreground : t.muted).child(label),
            );
        }),
      );
  }

  // The font in use, written in itself; a click opens the list.
  fontButton(t, which, family, def) {
    const open = this.picking === which;
    const trigger = div()
      .id(`st-f-${which}`)
      .w(200)
      .max_w_full()
      .px(12)
      .py(6)
      .rounded(7)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .bg(t.raised)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click((_e, cx) => {
        this.picking = open ? null : which;
        this.filter = "";
        this.fontInput.set_value("");
        if (this.picking) this.fontInput.focus();
        else this.handle.focus();
        cx.notify();
      })
      .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(family));
    return Popup.new(`st-fp-${which}`, trigger)
      .when(open, (el) => el.content(this.fontList(t, which, def)));
  }

  fontList(t, which, def) {
    const q = this.filter.toLowerCase();
    const matches = fonts().filter((f) => f.toLowerCase().includes(q)).slice(0, 200);
    const choose = (name, cx) => {
      this.change((p) => {
        if (name === null) delete p[which];
        else p[which] = name;
      }, cx);
      this.picking = null;
      this.handle.focus();
      cx.notify();
    };
    const item = (id, label, family, onClick) =>
      div()
        .id(id)
        .px(10)
        .py(5)
        .rounded(6)
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click(onClick)
        .child(div().font_family(family).text_size(13.5).text_color(t.foreground).child(label));
    return v_flex()
      .id(`st-font-list-${which}`)
      .w(360)
      .on_mouse_down_out((_e, cx) => {
        this.picking = null;
        this.handle.focus();
        cx.notify();
      })
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.background)
      // Let the child's native scroll run before stopping the page's wheel event.
      .on_scroll_wheel((_e, cx) => cx.stop_propagation())
      .child(
        div()
          .px(12)
          .py(8)
          .border_b(1)
          .border_color(t.border)
          .text_size(13)
          .child(Input.new(this.fontInput).h(28).text_color(t.foreground)),
      )
      .child(
        div()
          .id(`st-fl-${which}`)
          .h(200)
          .p(4)
          .overflow_y_scrollbar()
          .when(!q, (el) => el.child(item(`st-fd-${which}`, `Default (${def})`, def, (_e, cx) => choose(null, cx))))
          .children(matches.map((f, i) => item(`st-fi-${which}-${i}`, f, f, (_e, cx) => choose(f, cx)))),
      );
  }

  look(t, cx) {
    const s = settings();
    const p = this.person;
    // Numbers come back from the host as 32-bit floats: 1.1 reads as 1.100000023841858.
    const same = (a, b) => (typeof a === "number" && typeof b === "number" ? Math.abs(a - b) < 1e-4 : a === b);
    const own = (key, composed, def) => !same(p[key] ?? def, composed);
    const size = (key, value, d, cx) => this.change((q) => (q[key] = Math.max(8, Math.min(32, (q[key] ?? value) + d))), cx);
    const step = (key, value, d, lo, hi, cx) => this.change((q) => (q[key] = Math.round(Math.max(lo, Math.min(hi, (q[key] ?? value) + d)) * 100) / 100), cx);
    const fontRow = (which, sizeKey, title, family, def, sizeNow) =>
      this.row(
        t,
        title,
        own(which, family, def) ? "This layout sets its own; yours shows in the others." : null,
        h_flex()
          .max_w_full()
          .flex_wrap()
          .gap(8)
          .items_center()
          .child(this.fontButton(t, which, family, def))
          // The panels' text follows zoom: they size their rows to it.
          .when(Boolean(sizeKey), (el) => el.child(this.stepper(t, `st-${sizeKey}`, `${Math.round(sizeNow)}`, (_e, cx) => size(sizeKey, sizeNow, -1, cx), (_e, cx) => size(sizeKey, sizeNow, 1, cx)))),
      );
    const typography = [
      this.row(
        t,
        "Zoom",
        "Everything: terminals, panels, text.",
        h_flex()
          .gap(8)
          .items_center()
          .child(this.stepper(t, "st-zoom", `${Math.round(s.zoom * 100)}%`, () => run("app.zoom_out"), () => run("app.zoom_in")))
          .child(this.button(t, "st-zoom-reset", "Reset", () => run("app.zoom_reset"))),
      ),
      fontRow("font", "font_size", "Terminal font", s.font_family, DEFAULT_FONT, s.font_size),
      this.row(
        t,
        "Terminal font weight",
        own("font_weight", s.font_weight, 500) ? "This layout sets its own; yours shows in the others." : `Bold text is ${s.font_weight_bold ?? 700} (font_weight_bold in settings.json).`,
        this.stepper(t, "st-font_weight", `${s.font_weight}`, (_e, cx) => step("font_weight", s.font_weight, -100, 100, 900, cx), (_e, cx) => step("font_weight", s.font_weight, 100, 100, 900, cx)),
      ),
      ...[
        ["terminal_line_height", "Terminal line height", 0.8, 2, 0.1],
        ["terminal_cell_width", "Terminal cell width", 0.8, 2, 0.05],
        ["terminal_scroll_speed", "Terminal scroll speed", 0.1, 5, 0.1],
      ].map(([key, title, min, max, step]) => {
        const by = (d) => (_e, cx) => this.change((q) => (q[key] = Math.max(min, Math.min(max, Math.round(Math.round(((q[key] ?? s[key]) + d) / step) * step * 100) / 100))), cx);
        return this.row(
          t, title,
          own(key, s[key], 1) ? "This layout sets its own; yours shows in the others." : null,
          this.stepper(t, `st-${key}`, `${Math.round(s[key] * 100)}%`, by(-step), by(step)),
        );
      }),
      fontRow("ui_font", null, "Interface font", s.ui_font_family, DEFAULT_UI_FONT),
    ];
    return v_flex()
      .w_full()
      .gap(26)
      .child(this.layoutPicker(t, cx))
      .child(this.group(t, "Theme", [
        this.row(t, "Appearance", "Light or dark, or as your system is now.", this.appearancePicker(t)),
        this.row(t, "Dark", null, this.themePicker(t, false)),
        this.row(t, "Light", null, this.themePicker(t, true)),
      ], "For the layout you're in: each layout keeps its own light and dark theme."))
      .child(this.group(t, "Size and fonts", typography));
  }

  keyboard(t) {
    const choices = [
      ["auto", "Automatic (Alt on US keyboards)"],
      ["on", "Alt"],
      ["off", "Types characters"],
      ["left", "Left Option is Alt"],
      ["right", "Right Option is Alt"],
    ];
    const rows = choices.map(([value, label], i) => {
      const on = (this.person.option_as_alt ?? "auto") === value;
      return h_flex()
        .id(`st-option-${value}`)
        .gap(10)
        .min_h(52)
        .px(16)
        .py(12)
        .items_center()
        .when(i === 0, (el) => el.rounded_t(10))
        .when(i === choices.length - 1, (el) => el.rounded_b(10))
        .cursor_pointer()
        .hover((s) => s.bg(t.hover))
        .on_click((_e, cx) => this.change((p) => { p.option_as_alt = value; }, cx))
        .child(div().text_color(on ? t.accent : t.muted).child(on ? "◉" : "○"))
        .child(div().text_size(13.5).text_color(t.foreground).child(label));
    });
    return this.group(t, "Option key", rows, "Use Option for terminal shortcuts or to type accents and special characters.");
  }

  // Machines -------------------------------------------------------------

  async loadMachines() {
    if (this.machineLoading) return;
    this.machineLoading = true;
    if (window()?.platform === "windows") {
      try {
        const w = await exec("wsl.exe", ["--list", "--quiet"]);
        if (w.code !== 0) throw new Error(w.stderr || w.stdout || `wsl.exe exited with ${w.code}`);
        this.wslListError = null;
        this.wslDistros = w.stdout
          .split(/\r?\n/)
          .map((s) => s.replace(/\0/g, "").trim())
          .filter((s, i, all) => s && !["docker-desktop", "docker-desktop-data"].includes(s.toLowerCase()) && all.findIndex((d) => d.toLowerCase() === s.toLowerCase()) === i);
      } catch (e) { this.wslListError = `Couldn't list WSL distros: ${String(e)}`; }
    }
    try {
      const r = await core(["machine", "ls", "--json"]);
      if (r.code !== 0) throw new Error(r.stderr || r.stdout || "Couldn't read machines.");
      const list = JSON.parse(r.stdout).machines;
      if (!Array.isArray(list)) throw new Error("Couldn't read machines.");
      this.machineList = list.filter((m) => !m.temporary);
      this.machineError = null;
    } catch (e) {
      this.machineError = String(e);
    } finally {
      this.machineLoading = false;
    }
  }

  machineAction(machine, action, cx, name) {
    if (this.machineBusy[machine]) return;
    if (action === "rename" && (!name?.trim() || name.trim() === machine)) return;
    this.machineBusy[machine] = action;
    delete this.machineResults[machine];
    this.machineEdit = null;
    this.handle.focus();
    cx.notify();
    cx.spawn(async (cx) => {
      try {
        const args = ["machine", action, machine];
        if (action === "rename") args.push(name.trim());
        const r = await core(args);
        let payload = null;
        try { payload = JSON.parse(r.stdout || r.stderr); } catch {}
        if (r.code !== 0) throw new Error(payload?.error?.message || (r.stderr || r.stdout || "It didn't work.").trim());
        const message = action === "update"
          ? `Updated ${machine}${payload?.version ? ` to atrous-core ${payload.version}` : ""}; its terminals kept running.`
          : action === "rename" ? `Renamed ${machine} to ${name.trim()}.` : `Removed ${machine}; its terminals keep running there.`;
        if (action === "update") this.machineResults[machine] = { message, ok: true };
        else this.machineNotice = message;
      } catch (e) {
        this.machineResults[machine] = { message: String(e), ok: false };
      } finally {
        delete this.machineBusy[machine];
      }
      await this.loadMachines();
      cx.notify();
    });
  }

  olderCore(remote, local) {
    const parse = (v) => /^(\d+)\.(\d+)\.(\d+)(?:-([^+]+))?(?:\+.*)?$/.exec(v ?? "");
    const a = parse(remote), b = parse(local);
    if (!a || !b) return false;
    for (let i = 1; i <= 3; i++) {
      if (+a[i] !== +b[i]) return +a[i] < +b[i];
    }
    if (!a[4] || !b[4]) return Boolean(a[4] && !b[4]);
    const x = a[4].split("."), y = b[4].split(".");
    for (let i = 0; i < Math.max(x.length, y.length); i++) {
      if (x[i] === y[i]) continue;
      if (x[i] === undefined || y[i] === undefined) return x[i] === undefined;
      const xn = /^\d+$/.test(x[i]), yn = /^\d+$/.test(y[i]);
      return xn && yn ? +x[i] < +y[i] : xn !== yn ? xn : x[i] < y[i];
    }
    return false;
  }

  machineRow(t, m, localVersion) {
    const busy = this.machineBusy[m.name];
    const edit = this.machineEdit?.machine === m.name ? this.machineEdit : null;
    const state = String(m.state ?? "unknown").replace(/[_-]/g, " ");
    const color = ["connected", "online"].includes(m.state) ? t.ansi2 : ["connecting", "reconnecting"].includes(m.state) ? t.working : t.blocked;
    const result = this.machineResults[m.name];
    const controls = h_flex().max_w_full().flex_wrap().gap(6).items_center();
    if (busy) controls.child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12).text_color(t.muted).child(busy === "update" ? "Updating…" : busy === "rename" ? "Renaming…" : "Removing…"));
    else {
      if (this.olderCore(m.version, localVersion)) controls.child(this.button(t, `st-m-update-${m.name}`, "Update", (_e, cx) => this.machineAction(m.name, "update", cx)));
      for (const [action, label] of [["rename", "Rename"], ["rm", "Remove"]]) {
        controls.child(this.button(t, `st-m-${action}-${m.name}`, label, (_e, cx) => {
          this.machineEdit = { machine: m.name, action, name: m.name };
          if (action === "rename") {
            this.renameInput.set_value(m.name);
            this.renameInput.set_selected_range({ start: 0, end: encodeURIComponent(m.name).replace(/%[0-9A-F]{2}/g, "_").length });
            this.renameFocused = true;
            this.renameInput.focus();
          }
          cx.notify();
        }));
      }
    }
    const row = v_flex().w_full().min_h(52).px(16).py(12).gap(8)
      .child(h_flex().gap(10).items_center().flex_wrap()
        .child(div().w(7).h(7).flex_none().rounded(4).bg(color))
        .child(v_flex().flex_grow(1).flex_basis(130).min_w(0).gap(3)
          .child(div().text_size(13.5).text_color(t.foreground).child(m.name))
          .child(div().text_size(12).line_height("17px").text_color(t.muted).child(`${m.target ?? ""} · ${state} · ${m.version ? `atrous-core ${m.version}` : "core version unknown"}`)))
        .when(m.keeps_running_after_logout === false, el => el.child(div().id(`st-m-logout-${m.name}`)
          .text_color(t.blocked).cursor_pointer().tooltip("Agents stop when you disconnect. Click for the fix.")
          .on_click(() => run("mod.open", { name: "machine-add" })).child("⚠")))
        .child(controls.flex_none()));
    if (m.state === "needs_login") {
      const command = `atc machine login ${m.name}`;
      row.child(v_flex().gap(5)
        .child(div().text_size(12.5).text_color(t.blocked).child("needs a login: run"))
        .child(h_flex().gap(8).items_center()
          .child(div().flex_1().min_w(0).text_size(12.5).text_color(t.foreground).child(command))
          .child(this.button(t, `st-m-login-copy-${m.name}`, this.copiedLogin === command ? "Copied" : "Copy", (_e, cx) => {
            cx.write_to_clipboard(command);
            this.copiedLogin = command;
            cx.notify();
          }))));
    }
    if (busy === "update") row.child(div().text_size(12.5).text_color(t.dim).child("Copying this computer's atrous-core. Its terminals keep running."));
    if (edit && !busy) {
      const cancel = this.button(t, `st-m-cancel-${m.name}`, "Cancel", (_e, cx) => { this.machineEdit = null; this.handle.focus(); cx.notify(); });
      if (edit.action === "rm") row.child(v_flex().gap(8)
        .child(div().text_size(12.5).text_color(t.muted).child(`Remove ${m.name}? Its terminals keep running there.`))
        .child(h_flex().gap(6).child(cancel).child(this.button(t, `st-m-confirm-${m.name}`, "Remove machine", (_e, cx) => this.machineAction(m.name, "rm", cx)))));
      else row.child(v_flex().gap(6)
        .child(div().text_size(12).text_color(t.dim).child("New name (addresses using the old name stop working)"))
        .child(h_flex().gap(6).items_center()
          .child(Input.new(this.renameInput).flex_1().min_w(0).h(32).px(10).rounded(7).border_1().border_color(this.renameFocused ? t.accent : t.input).bg(t.background).text_size(13).text_color(t.foreground))
          .child(cancel).child(this.button(t, `st-m-save-${m.name}`, "Save", (_e, cx) => this.machineAction(m.name, "rename", cx, edit.name)))));
    }
    if (result) row.child(div().text_size(12.5).text_color(result.ok ? t.ansi2 : t.blocked).child(result.message));
    return row;
  }

  selectWsl(value, cx) {
    const now = this.person.wsl ?? null;
    this.picking = null;
    this.handle.focus();
    if (now === value) {
      cx.notify();
      return;
    }
    // Saved at once: the next start applies it, and Setup installs atrous-core there or offers a retry.
    this.change((p) => {
      if (value === null) delete p.wsl;
      else p.wsl = value;
    }, cx);
  }

  wslButton(t) {
    const open = this.picking === "wsl";
    const label = this.person.wsl ? `${this.person.wsl} (WSL)` : "Windows";
    const trigger = h_flex()
      .id("st-wsl-button")
      .min_w(140)
      .px(12)
      .py(5)
      .gap(8)
      .items_center()
      .justify_between()
      .rounded(7)
      .border_1()
      .border_color(open ? t.accent : t.border)
      .bg(t.raised)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .child(div().text_size(13).text_color(t.foreground).child(label))
      .child(svg("mods/workspace-chrome/chevron-down.svg").size(12).text_color(t.muted));
    trigger.on_click((_e, cx) => {
      this.picking = open ? null : "wsl";
      if (open) this.handle.focus();
      cx.notify();
    });
    return Popup.new("st-wsl-popover", trigger)
      .when(open, (el) => el.content(this.wslList(t)));
  }

  wslList(t) {
    const now = this.person.wsl ?? null;
    const distros = [...this.wslDistros];
    if (now && !distros.includes(now)) distros.unshift(now);
    const choices = [[null, "Windows"], ...distros.map((d) => [d, `${d} (WSL)`])];
    return v_flex()
      .id("st-wsl-list")
      .min_w(140)
      .mt(4)
      .p(4)
      .rounded(8)
      .border_1()
      .border_color(t.border)
      .bg(t.popover)
      .shadow_md()
      .children(
        choices.map(([value, label]) => {
          const on = now === value;
          return h_flex()
            .id(`st-wsl-${value ?? "windows"}`)
            .px(10)
            .py(6)
            .gap(12)
            .items_center()
            .justify_between()
            .rounded(6)
            .cursor_pointer()
            .hover((s) => s.bg(t.hover))
            .on_click((_e, cx) => this.selectWsl(value, cx))
            .child(div().text_size(13).text_color(on ? t.foreground : t.muted).child(label))
            .when(on, (el) => el.child(svg("mods/workspace-chrome/check.svg").size(12).text_color(t.accent)));
        }),
      );
  }

  machines(t) {
    const version = updates().core.version;
    const activeWsl = settings()?.wsl ?? null;
    const selectedWsl = this.person.wsl ?? null;
    const hasWsl = window()?.platform === "windows" && (this.wslDistros.length > 0 || Boolean(selectedWsl) || Boolean(activeWsl));
    const connected = Boolean(version);
    const pendingRestart = hasWsl && selectedWsl !== activeWsl;
    const localAbout = `${activeWsl ? `WSL (${activeWsl}) · ` : ""}${connected || !hasWsl ? "Connected · " : ""}${version ? `atrous-core ${version}` : "core version unknown"}${pendingRestart ? ` · Restart to switch to ${selectedWsl ?? "Windows"}` : ""}`;
    const restartBtn = div()
      .id("st-wsl-restart")
      .px(12)
      .py(5)
      .rounded(7)
      .cursor_pointer()
      .bg(t.accent)
      .text_color(t.accent_foreground)
      .text_size(13)
      .font_semibold()
      .hover((s) => s.opacity(0.9))
      .on_click(() => run("app.restart"))
      .child("Restart");
    const statusDot = div().w(7).h(7).rounded(4).bg(t.ansi2);
    const localControl = hasWsl
      ? h_flex()
          .gap(8)
          .items_center()
          .child(this.wslButton(t))
          .when(pendingRestart, (el) => el.child(restartBtn))
          .when(connected, (el) => el.child(statusDot))
      : statusDot;
    const rows = [
      this.row(t, "This computer", localAbout, localControl).id("st-local-machine"),
      ...(hasWsl && this.wslListError ? [this.row(t, "WSL", this.wslListError, div())] : []),
      ...(this.machineList ?? []).map((m) => this.machineRow(t, m, version)),
    ];
    const footer = v_flex().w_full().min_h(52).px(16).py(12).gap(8).justify_center()
      .when(this.machineList === null && !this.machineError, (el) => el.child(h_flex().gap(8).items_center().child(svg("mods/workspace-chrome/spinner.svg").size(12).text_color(t.working).spin(900)).child(div().text_size(12).text_color(t.muted).child("Reading machines…"))))
      .when(this.machineList?.length === 0, (el) => el.child(div().text_size(12).text_color(t.muted).child("No other machines yet.")))
      .when(Boolean(this.machineError), (el) => el.child(div().text_size(12).text_color(t.blocked).child(this.machineError)))
      .when(Boolean(this.machineNotice), (el) => el.child(div().text_size(12).text_color(t.ansi2).child(this.machineNotice)))
      .child(h_flex().child(this.button(t, "st-m-add", "Add a machine", () => run("mod.open", { name: "machine-add" }))));
    return this.group(t, "Machines", [...rows, footer], "Your computers, reached over ssh. Their terminals keep running when you disconnect.");
  }

  // Alerts ---------------------------------------------------------------

  alerts(t) {
    const sounds = this.person.sounds ?? {};
    const on = sounds.enabled !== false;
    const file = (f) => (f ? f.split(/[\\/]/).pop() : "Atrous's sound");
    return v_flex().w_full().gap(26)
      .child(this.group(t, "Sounds", [
        this.row(
            t,
            "Play sounds",
            "When an agent needs you, and when one finishes while you're not looking.",
            this.toggle(t, "st-sounds", on, (_e, cx) => this.change((p) => (p.sounds = { ...(p.sounds ?? {}), enabled: !on }), cx)),
        ),
        this.row(t, "An agent needs you", file(sounds.blocked), this.button(t, "st-play-blocked", "Play", () => playSound("blocked"))),
        this.row(t, "An agent finished", file(sounds.done), this.button(t, "st-play-done", "Play", () => playSound("done"))),
      ], "Want your own sounds? Ask your agent to set sounds.done and sounds.blocked in settings.json to an MP3."))
      .child(this.group(t, "Notifications", [
        this.row(
          t,
          "Show notifications",
          "In Atrous's corner, or as your system's notifications.",
          this.segmented(t, "st-notifications", [
            ["in_app", "In-app"], ["system", "System"],
          ], this.person.notifications ?? "in_app", (value, cx) => this.change((p) => {
            if (value === "in_app") delete p.notifications;
            else p.notifications = value;
          }, cx)),
        ),
        this.row(
          t,
          "Send a test notification",
          window()?.platform === "macos"
            ? "macOS may ask for permission the first time."
            : "See how a notification shows outside Atrous.",
          this.button(t, "st-test-notification", "Send", () => run("app.test_notification")),
        ),
      ]));
  }

  // Updates --------------------------------------------------------------

  updates(t) {
    const u = updates();
    const a = u.app;
    const c = u.core;
    const checks = !u.off_because && u.checks !== false;
    const at = (secs) => {
      const d = new Date(secs * 1000);
      return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
    };
    const asked = this.asked && Date.now() - this.asked < 3000;
    const current = !a.ready && !a.available && !c.ready;
    const result = u.checking ? null : u.checked
      ? `${current ? `${asked ? "✓ " : ""}Up to date. ` : ""}Checked at ${at(u.checked)}.`
      : u.check_failed
        ? "No successful check. Check your connection and try again."
        : u.mode === "off" ? "Automatic checks are off." : "Checks for updates every hour.";
    const check = u.checking
      ? div().px(12).py(5).text_size(13).text_color(t.dim).child("Checking…")
      : this.button(t, "st-check-updates", "Check now", (_e, cx) => {
          this.asked = Date.now();
          run("app.check_updates");
          cx.notify();
        });
    const primary = (id, label, f) =>
      div().id(id).px(12).py(5).rounded(7).cursor_pointer().bg(t.accent).text_color(t.accent_foreground).text_size(13).font_semibold().hover((s) => s.opacity(0.9)).on_click(f).child(label);
    const disabled = "Updates are turned off by ATROUS_NO_UPDATE.";
    const ready = !u.off_because && a.updates && a.ready;
    const staged = !ready ? null : u.mode === "auto"
      ? `${ready} is ready. It installs when you quit or restart.`
      : `${ready} is ready. Restart to install it.`;
    let app;
    if (u.off_because) {
      app = [disabled, null];
    } else if (!a.updates) {
      app = ["A build from source: it updates with git, not here.", null];
    } else if (a.downloading) {
      app = [a.available ? `Downloading ${a.available}…` : "Downloading…", null];
    } else if (a.available || a.error) {
      app = [
        a.error ? `Download failed. ${a.error}` : `${a.available} is available.`,
        a.available ? primary("st-app-download", a.error ? "Try again" : "Download", () => run("app.download_update")) : null,
      ];
    } else {
      app = [null, null];
    }

    const descriptions = {
      auto: "Checks hourly and installs downloaded updates when you quit or restart.",
      notify: "Checks hourly. You choose when to download and restart.",
      off: "Checks only when you choose Check now.",
    };
    return v_flex().w_full().gap(26)
      .when(checks, (el) => el.child(this.group(t, "Update mode", [
        this.row(t, "App updates", descriptions[u.mode], this.segmented(t, "st-updates", [
          ["auto", "Automatic"], ["notify", "Notify only"], ["off", "Off"],
        ], u.mode, (value, cx) => this.change((p) => {
          if (value === "auto") delete p.updates;
          else p.updates = value;
        }, cx))),
        this.row(t, "Check for updates", result, check),
      ])))
      // One app, one update: atrous-core comes inside Atrous and updates with it.
      .child(this.group(t, "Atrous", [
        this.row(t, `Atrous ${a.version}`, [app[0], staged].filter(Boolean).join(" "), h_flex().max_w_full().flex_wrap().gap(8)
          .child(this.button(t, "st-whats-new", "What's new", () => { closeOverlay(props()?.overlay); run("app.whats_new"); }))
          .when(Boolean(app[1]), (el) => el.child(app[1]))
          .when(Boolean(ready), (el) => el.child(primary("st-app-update", "Restart to update", () => run("app.update"))))),
      ], "Its core, which runs your terminals, comes inside and updates with it: your terminals keep running through updates. Releases come from GitHub (zecod/atrous)."))
      .when(Boolean(c.error), (el) => el.child(div().px(2).text_size(12.5).line_height("18px").text_color(t.blocked).child(`The core didn't restart into this version: ${c.error}. Your terminals are still running; quit and reopen Atrous to try again.`)));
  }


  // Privacy --------------------------------------------------------------

  // Atrous has no telemetry (no usage reports, no switch for them), so this page only says
  // what does reach the network.
  privacy(t) {
    const note = this.opencodeNote();
    return v_flex()
      .w_full()
      .gap(26)
      .child(this.group(t, "Usage data", [
        this.row(t, "No usage data", "Atrous sends no usage reports. Nothing from your terminals, files, folders or projects leaves your computer.", div()),
        this.row(t, "Update checks", "Atrous looks for new releases on GitHub (zecod/atrous). The check sends nothing about you.", div()),
        this.row(t, "Feedback", "Send feedback opens a new GitHub issue for you to read and send yourself.", div()),
      ]))
      .child(v_flex().w_full()
        .child(this.group(t, "Agents", [
          // Read by my-spaces and flow-canvas (shared "agents.autoTrust"): they press the agent's own
          // "trust" answer (trust.js); Claude Code's and Codex's configs are never edited by Atrous.
          this.row(t, "Trust project folders automatically",
            "When Claude Code or Codex asks whether to trust the folder you started it in, Atrous answers yes for you. Only turn this on if you trust every project you open: a repository's own settings and hooks can run code on your computer.",
            this.toggle(t, "st-auto-trust", shared("agents.autoTrust") === true, (_e, cx) => { setShared("agents.autoTrust", shared("agents.autoTrust") !== true); cx.notify(); })),
          this.row(t, "OpenCode status in Atrous",
            "Claude Code and Codex tell Atrous when they're working, done or waiting for you; OpenCode needs a small plugin for it. Atrous puts atrous-status.js in OpenCode's plugins folder (~/.config/opencode/plugins). It only acts in Atrous's terminals and sends nothing anywhere. Off: Atrous takes it out and guesses OpenCode's state from its screen.",
            this.toggle(t, "st-opencode-status", shared("agents.opencodeStatus") !== false, (_e, cx) => this.setOpencode(shared("agents.opencodeStatus") === false, cx))),
        ]))
        .when(Boolean(note), (el) => el.child(div().px(2).pt(8).text_size(12).line_height("17px").text_color(this.opencode?.error ? t.blocked : t.muted).child(note))));
  }

  // ----------------------------------------------------------------------

  render(cx) {
    const t = theme();
    if (this.only) {
      return div().id("settings").track_focus(this.handle).size_full().bg(t.popover)
        .on_key_down((e, cx) => {
          if (e.key !== "escape") return;
          cx.stop_propagation();
          this.close();
        })
        .child(this.usage);
    }
    const u = updates();
    // A dot by Updates when there's something to do (not while an automatic download runs).
    const waiting = Boolean(u.app.ready || (u.app.available && !(u.mode === "auto" && u.app.downloading)));
    const viewport = globalThis.window.viewport_size();
    const zoom = settings().zoom;
    const compact = viewport.width / zoom < 700;
    const nav = v_flex()
      .min_h_full()
      .p(10)
      .gap(2)
      .child(div().px(10).pt(6).pb(12).text_size(16).font_semibold().text_color(t.foreground).child("Settings"))
      .children(
        SECTIONS.map((s) => {
          const on = s.id === this.section;
          return h_flex()
            .id(`st-s-${s.id}`)
            .gap(10)
            .px(10)
            .py(7)
            .items_center()
            .rounded(7)
            .cursor_pointer()
            .bg(on ? t.raised : "#00000000")
            .hover((st) => st.bg(t.hover))
            .on_click((_e, cx) => this.go(s.id, cx))
            .child(svg(I(s.icon)).size(15).text_color(on ? t.accent : t.dim))
            .child(div().flex_1().text_size(13.5).text_color(on ? t.foreground : t.muted).child(s.title))
            .when(s.id === "updates" && waiting, (el) => el.child(div().w(7).h(7).rounded(4).bg(t.accent)));
        }),
      );
    return h_flex()
      .id("settings")
      .track_focus(this.handle)
      .when(Boolean(this.picking), (el) => el.on_action("overlay.close", (_e, cx) => {
        this.picking = null;
        this.handle.focus();
        cx.stop_propagation();
        cx.notify();
      }))
      .w_full()
      .h(Math.max(1, Math.min(660, viewport.height * 0.85 / zoom - 2)))
      .min_h(0)
      .items_start()
      .on_key_down((e, cx) => {
        const k = e.key;
        if (this.machineEdit) {
          if (k === "escape") this.machineEdit = null;
          else return;
          this.handle.focus();
          cx.stop_propagation();
          cx.notify();
          return;
        }
        if (k === "escape") {
          if (this.picking) this.picking = null;
          else return this.close();
          this.handle.focus();
        } else return;
        cx.stop_propagation();
        cx.notify();
      })
      .child(div()
        .id("st-nav")
        .flex_none()
        .w(compact ? 148 : 190)
        .h_full()
        .min_h(0)
        .border_r(1)
        .border_color(t.border)
        .overflow_y_scrollbar()
        .child(nav.child(div().flex_1()).child(
          this.button(t, "st-feedback", "Send feedback", () => { closeOverlay(props()?.overlay); run("app.feedback"); }).whitespace_nowrap(),
        )))
      .child(
        // Skills lays out its own two scrolling panes in the whole area.
        this.section === "skills" && this.skills ? div().flex_1().min_w(0).h_full().child(this.skills) :
        // A bar that always shows: the pages are taller than the dialog and
        // people should see that they scroll.
        div()
          .relative()
          .flex_1()
          .min_w(0)
          .h_full()
          .child(
            div()
              .id("st-body")
              .size_full()
              .overflow_y_scroll()
              // Padding inside, not on the scroll area: there it counts as
              // content and a page that fits still shows a bar.
              .child(
                div()
                  .px(compact ? 14 : 28)
                  .py(compact ? 16 : 22)
                  .child(
                    this.section === "usage" && this.usage
                      ? this.usage
                      : this.section === "accounts" && this.accounts
                      ? this.accounts
                      : this.section === "look"
                      ? this.look(t, cx)
                      : this.section === "keyboard"
                        ? this.keyboard(t)
                      : this.section === "machines"
                        ? this.machines(t)
                      : this.section === "alerts"
                        ? this.alerts(t)
                        : this.section === "privacy"
                          ? this.privacy(t)
                          : this.updates(t),
                  ),
              ),
          )
          .child(Scrollbar.vertical("st-body").mode("always").absolute().inset_0()),
      );
  }
}
