// How notifications look. Anything can post one with notify({ title, body,
// level, icon, action }); replace this mod to restyle them all. Click to
// run its action (e.g. go to the agent) and dismiss it; ✕ only dismisses.
// Drawn like Fedra: a tile in the level's color (the program's icon when it has one),
// the title, and the body below it.

import { View, div, image, svg } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { props, closeOverlay, run, theme } from "atrous";

const I = (name) => `mods/toast/${name}.svg`;
// The theme color and glyph of each level: needs you (red), working (amber), done, info.
const LEVEL = {
  error: ["blocked", "alert"],
  warning: ["working", "alert"],
  success: ["done", "check"],
  info: ["accent", "info"],
};

export default class Toast extends View {
  render(cx) {
    const t = theme();
    const p = props() ?? {};
    const [colorName, glyph] = LEVEL[p.level] ?? LEVEL.info;
    const color = t[colorName] ?? t.accent;
    const tile = p.icon
      ? h_flex().size(30).flex_none().items_center().justify_center().rounded(8).bg(t.raised).border_1().border_color(t.border)
        .child(image(p.icon).w(18).h(18))
      : h_flex().size(30).flex_none().items_center().justify_center().rounded(8).bg(color + "26")
        .child(svg(I(glyph)).size(16).text_color(color));
    // A machine that needs a login: the command to run, with a copy button.
    const login = /^([a-z0-9][a-z0-9_.-]{0,31}) needs login; run atc machine login \1$/.exec(p.body ?? "");
    const command = login ? `atc machine login ${login[1]}` : null;
    // A toast that fits its height shows the whole message; otherwise its first line.
    const text = (value) => p.fitHeight
      ? div().child(value)
      : div().truncate().child(typeof value === "string" ? value.split("\n", 1)[0] : value);
    return h_flex()
      .id("toast")
      .when(p.fitHeight, (el) => el.w_full().min_h(70).flex_none().py(12))
      .when(!p.fitHeight, (el) => el.size_full())
      .pl(14)
      .pr(10)
      .gap(12)
      .items_center()
      .bg(t.popover)
      .cursor_pointer()
      .hover((s) => s.bg(t.hover))
      .on_click(() => {
        if (p.action?.name) run(p.action.name, p.action.args ?? {});
        closeOverlay(p.overlay);
      })
      .child(tile)
      .child(
        v_flex()
          .flex_1()
          .min_w(0)
          .gap(2)
          .child(text(login ? `${login[1]} needs a login: run` : p.title ?? "").font_semibold().text_size(13).text_color(t.foreground))
          .when(!login && Boolean(p.body), (el) => el.child(text(p.body).text_size(12).text_color(t.muted)))
          .when(Boolean(login), (el) => el.child(h_flex().gap(8).items_center()
            .child(div().flex_1().min_w(0).truncate().tooltip(command).text_size(12).text_color(t.muted).child(command))
            .child(div().id("toast-login-copy").flex_none().px(6).py(3).rounded(4).bg(t.raised)
              .text_size(12).text_color(t.foreground).cursor_pointer().hover(s => s.bg(t.hover))
              .on_click((_e, cx) => { cx.stop_propagation(); cx.write_to_clipboard(command); this.copied = true; cx.notify(); })
              .child(this.copied ? "Copied" : "Copy")))),
      )
      .child(
        div()
          .id("toast-close")
          .size(22)
          .flex_none()
          .flex()
          .items_center()
          .justify_center()
          .rounded(6)
          .text_color(t.dim)
          .hover((s) => s.bg(t.raised).text_color(t.foreground))
          .tooltip("Dismiss")
          .on_click((_e, cx) => {
            cx.stop_propagation();
            closeOverlay(p.overlay);
          })
          .child(svg(I("x")).size(12)),
      );
  }
}
