// The fleet queue: what your agents have filed for a decision, and a box to send a new request.
// Opens as a dialog (cmd-i, or "Fleet" in the palette). Everything goes through the `fleet` CLI,
// so this panel holds no state of its own: the queue lives in ~/.fleet/queue.
//
// Keys in the list: j/k or arrows move · a approve · e edit · t talk · d defer · r reject ·
// o open link · g go to the agent · n new request · v text/rendered · shift-r refresh · esc close.
// The item shows as selectable text by default: click in it, select, cmd-c. Esc hands the keys back to the list.
// While writing: cmd-enter sends, esc goes back to the list.

import { View, div } from "gpui-kit";
import { v_flex, h_flex, InputState, Input, TextareaState, Textarea, TextView, ScrollHandle, EditorState, Editor } from "gpui-base";
import { exec, home, theme, props, closeOverlay, run, terminals, watchFolder, readTextFile } from "herdr";

const MAX_DETAIL = 150_000;
const PRIORITY = { 1: "ansi1", 2: "ansi3", 3: "ansi4", 4: "ansi2", 5: "dim" };

// Defer targets, on this machine's clock.
function deferChoices(now) {
  const d = new Date(now);
  const at = (addDays, hour) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + addDays, hour).getTime();
  return [
    { key: "1", label: "1 hour", until: now + 3600_000 },
    { key: "2", label: "today 18:00", until: at(0, 18) },
    { key: "3", label: "tomorrow 09:00", until: at(1, 9) },
  ];
}

export default class Fleet extends View {
  init(_props, cx) {
    this.bin = `${home()}/.local/bin/fleet`;
    this.queueDir = `${home()}/.fleet/queue`;
    this.items = [];
    this.replied = 0;
    this.workers = "";
    this.digest = "";
    this.at = 0;
    this.selected = null;
    this.detail = "";
    this.loads = 0;
    this.mode = "list"; // list | send | talk | edit | reject | defer
    this.status = "";
    this.failed = false;
    this.loaded = false;

    this.handle = cx.focus_handle();
    this.listScroll = ScrollHandle.new();

    this.send = InputState.new({ placeholder: "Send a request to a new worker: /code-review high <PR url>, or plain words" });
    this.send.on("focus", (_e, cx) => { this.mode = "send"; cx.notify(); });
    this.send.on("blur", (_e, cx) => { if (this.mode === "send") this.mode = "list"; cx.notify(); });
    this.send.on("submit", (_e, cx) => this.dispatch(cx));

    this.note = InputState.new({ placeholder: "Why? Saved as a preference for the agents. Enter rejects, Esc cancels." });
    this.note.on("submit", (_e, cx) => this.reject(cx));

    this.area = TextareaState.new({ rows: 7 });
    // The textarea keeps its own keys, so cmd-enter never reaches the panel's key handler.
    // It reports the key as a submit event instead: `secondary` is cmd. Plain Enter stays a new line.
    this.area.on("submit", (e, cx) => { if (e?.secondary) this.submit(cx); });

    // The item as text that can be selected and copied. `v` flips to rendered Markdown, which cannot.
    this.rendered = this.stored("fleet.view") === "rendered";
    this.reader = EditorState.new({ language: "markdown", readonly: true, soft_wrap: true, line_numbers: false, folding: false });
    this.reader.on("focus", (_e, cx) => { if (this.mode === "list") this.mode = "read"; cx.notify(); });
    this.reader.on("blur", (_e, cx) => { if (this.mode === "read") this.mode = "list"; cx.notify(); });

    this.handle.focus();
    cx.timer.after(400, () => { if (this.mode === "list") this.handle.focus(); });
    cx.timer.every(30_000, (cx) => this.refresh(cx));
    cx.spawn(async (cx) => {
      for (;;) {
        await watchFolder(this.queueDir);
        await this.load();
        cx.notify();
      }
    });
    this.refresh(cx);
  }

  // ── Data ──────────────────────────────────────────────────────────────

  async fleet(args) {
    const r = await exec(this.bin, args, { timeout: 120_000 });
    if (r.code !== 0) throw new Error((r.stderr || r.stdout).trim().split("\n").pop() || `fleet ${args[0]} failed`);
    return r.stdout;
  }

  async load() {
    const turn = ++this.loads;
    try {
      const [open, replied, workers] = await Promise.all([
        this.fleet(["list", "--json"]),
        this.fleet(["list", "--json", "--status", "replied"]),
        this.fleet(["workers"]),
      ]);
      if (turn !== this.loads) return;
      this.items = JSON.parse(open);
      this.replied = JSON.parse(replied).length;
      this.workers = workers.trim();
      // The chief's four-line digest of the last sweep.
      this.digest = ((await readTextFile(`${home()}/.fleet/digest.md`).catch(() => null)) ?? "").trim();
      const kept = this.items.findIndex((i) => i.id === this.selected);
      this.at = Math.max(0, kept >= 0 ? kept : Math.min(this.at, this.items.length - 1));
      this.loaded = true;
      await this.show(this.items[this.at]?.id ?? null);
    } catch (err) {
      this.say(String(err.message ?? err), true);
    }
  }

  stored(key) {
    try { return localStorage.getItem(key); } catch { return null; }
  }

  toggleView() {
    this.rendered = !this.rendered;
    try { localStorage.setItem("fleet.view", this.rendered ? "rendered" : "text"); } catch { /* the choice just does not stick */ }
    this.back();
  }

  setDetail(text) {
    if (text === this.detail) return;
    this.detail = text;
    this.reader.set_value(text);
  }

  async show(id) {
    if (id !== this.selected) this.setDetail("");
    this.selected = id;
    if (!id) return;
    try {
      const text = await this.fleet(["show", id]);
      if (this.selected !== id) return;
      this.setDetail(text.length > MAX_DETAIL ? `${text.slice(0, MAX_DETAIL)}\n\n… cut. Full item: fleet show ${id}` : text);
    } catch (err) {
      this.say(String(err.message ?? err), true);
    }
  }

  refresh(cx) {
    cx.spawn(async (cx) => {
      await this.load();
      cx.notify();
    });
  }

  say(text, failed = false) {
    this.status = text;
    this.failed = failed;
  }

  item() {
    return this.items[this.at] ?? null;
  }

  // ── Actions ───────────────────────────────────────────────────────────

  // Runs one fleet command for the selected item, then reloads the queue.
  act(cx, args, done) {
    this.back();
    cx.spawn(async (cx) => {
      try {
        await this.fleet(args);
        this.say(done);
      } catch (err) {
        this.say(String(err.message ?? err), true);
      }
      await this.load();
      cx.notify();
    });
    cx.notify();
  }

  back() {
    this.mode = "list";
    this.handle.focus();
  }

  move(by, cx) {
    if (!this.items.length) return;
    this.at = (this.at + by + this.items.length) % this.items.length;
    this.listScroll.scroll_to_item(this.at);
    const id = this.items[this.at].id;
    cx.spawn(async (cx) => {
      await this.show(id);
      cx.notify();
    });
    cx.notify();
  }

  pick(index, cx) {
    this.at = index;
    this.back();
    this.move(0, cx);
  }

  approve(cx) {
    const i = this.item();
    if (i) this.act(cx, ["decide", i.id, "approve", "--execute"], `approved, sent to ${i.lead}: ${i.title}`);
  }

  write(mode, value, cx) {
    if (!this.item()) return;
    this.mode = mode;
    this.area.set_value(value);
    cx.timer.after(30, () => this.area.focus());
    cx.notify();
  }

  submit(cx) {
    // Only while writing: a second submit for the same key must not land as an edit.
    if (this.mode !== "talk" && this.mode !== "edit") return;
    const i = this.item();
    const text = this.area.value().trim();
    if (!i || !text) return this.say("nothing written", true);
    if (this.mode === "talk") return this.act(cx, ["reply", i.id, text], `sent to ${i.lead}: ${text.split("\n")[0]}`);
    if (text === (i.edited_action ?? i.proposed_action).trim()) {
      this.say("edit cancelled (no change)");
      this.back();
      return cx.notify();
    }
    this.act(cx, ["decide", i.id, "edit", "--edited-action", text, "--execute"], `edited and approved: ${i.title}`);
  }

  askWhy(cx) {
    if (!this.item()) return;
    this.mode = "reject";
    this.note.set_value("");
    cx.timer.after(30, () => this.note.focus());
    cx.notify();
  }

  reject(cx) {
    const i = this.item();
    const why = this.note.value().trim();
    if (!i || !why) return;
    this.act(cx, ["decide", i.id, "reject", "--note", why], `rejected: ${i.title}`);
  }

  defer(choice, cx) {
    const i = this.item();
    if (!i) return;
    this.act(cx, ["decide", i.id, "defer", "--until", new Date(choice.until).toISOString()], `deferred to ${choice.label}: ${i.title}`);
  }

  open(cx) {
    const url = this.item()?.evidence.find((e) => e.type === "link")?.ref;
    if (!url) {
      this.say("no link on this item", true);
      return cx.notify();
    }
    cx.spawn(async (cx) => {
      await exec("open", [url]);
      this.say(`opened ${url}`);
      cx.notify();
    });
  }

  // Shows the agent that filed the item, to read what it did or answer it by hand.
  goToAgent(cx) {
    const i = this.item();
    if (!i) return;
    const t = terminals().find((x) => x.name === i.lead && x.state === "live");
    if (!t) {
      this.say(`${i.lead} is not running`, true);
      return cx.notify();
    }
    closeOverlay(props().overlay);
    run("agent.focus", { terminal: t.address });
  }

  dispatch(cx) {
    const line = this.send.value().trim();
    if (!line) return;
    this.send.set_value("");
    this.back();
    this.say("sending…");
    cx.spawn(async (cx) => {
      try {
        this.say((await this.fleet(["dispatch", line])).trim());
      } catch (err) {
        this.say(String(err.message ?? err), true);
      }
      await this.load();
      cx.notify();
    });
    cx.notify();
  }

  key(e, cx) {
    const k = e.key;
    const mod = e.modifiers ?? {};
    if (this.mode !== "list") {
      if (k === "escape") this.back();
      else if (k === "enter" && (mod.platform || mod.control) && (this.mode === "talk" || this.mode === "edit")) this.submit(cx);
      else if (this.mode === "defer" && deferChoices(Date.now()).some((c) => c.key === k)) this.defer(deferChoices(Date.now()).find((c) => c.key === k), cx);
      else return;
      cx.stop_propagation();
      return cx.notify();
    }
    if (mod.platform || mod.control || mod.alt) return;
    if (k === "escape") return closeOverlay(props().overlay);
    if (k === "j" || k === "down") this.move(1, cx);
    else if (k === "k" || k === "up") this.move(-1, cx);
    else if (k === "r" && mod.shift) this.refresh(cx);
    else if (k === "a") this.approve(cx);
    else if (k === "e") this.write("edit", this.item()?.edited_action ?? this.item()?.proposed_action ?? "", cx);
    else if (k === "t") this.write("talk", "", cx);
    else if (k === "r") this.askWhy(cx);
    else if (k === "d") { if (this.item()) this.mode = "defer"; }
    else if (k === "o") this.open(cx);
    else if (k === "g") this.goToAgent(cx);
    else if (k === "v") this.toggleView();
    else if (k === "n" || k === "/") cx.timer.after(30, () => this.send.focus());
    else return;
    cx.stop_propagation();
    cx.notify();
  }

  // ── Drawing ───────────────────────────────────────────────────────────

  button(t, id, label, hint, action, primary = false) {
    return h_flex().id(id).h(28).px(10).gap(6).items_center().rounded(7).flex_none()
      .border_1().border_color(primary ? t.solid : t.input).bg(primary ? t.solid : t.raised)
      .text_color(primary ? t.solid_foreground : t.foreground).text_size(12).font_medium().cursor_pointer()
      .hover((s) => s.opacity(0.85))
      .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
      .on_click((_e, cx) => action(cx))
      .child(label)
      .when(Boolean(hint), (el) => el.child(div().text_size(11).text_color(primary ? t.solid_foreground : t.dim).child(hint)));
  }

  row(t, item, index) {
    const on = index === this.at;
    return v_flex().id(`fq-${item.id}`).px(10).py(7).gap(2).rounded(7).cursor_pointer()
      .when(on, (el) => el.bg(t.selected))
      .hover((s) => s.bg(on ? t.selected : t.hover))
      .on_click((_e, cx) => this.pick(index, cx))
      .child(h_flex().gap(8).items_center()
        .child(div().flex_none().text_size(11).font_semibold().text_color(t[PRIORITY[item.priority]] ?? t.dim).child(`P${item.priority}`))
        .child(div().flex_1().min_w(0).truncate().text_color(t.foreground).when(on, (el) => el.font_semibold()).child(item.title)))
      .child(div().pl(26).text_size(11).text_color(t.dim).truncate()
        .child(`${item.lead}/${item.kind} · ${item.created.slice(5, 16).replace("T", " ")}${item.thread?.length ? ` · ${item.thread.length} in thread` : ""}`));
  }

  list(t) {
    if (!this.items.length) {
      return v_flex().w(340).flex_none().p(14).gap(6).text_color(t.dim)
        .child(div().text_color(t.muted).child(this.loaded ? "Queue clear." : "Loading…"))
        .when(this.replied > 0, (el) => el.child(div().text_size(12).child(`${this.replied} with agents: you replied, the agent has not answered yet.`)));
    }
    return v_flex().id("fq-list").w(340).h_full().flex_none().min_h(0).gap(2).overflow_y_scroll().track_scroll(this.listScroll)
      .children(this.items.map((item, index) => this.row(t, item, index)));
  }

  composer(t) {
    const i = this.item();
    if (this.mode === "talk" || this.mode === "edit") {
      const talk = this.mode === "talk";
      return v_flex().gap(8)
        .child(div().text_size(12).text_color(t.muted).child(talk
          ? `To ${i.lead}. Refer to findings by number, e.g. "post B1 and N1, drop N3". Naming an outward step approves that step only.`
          : "Edit the proposed action. Sending approves the edited version and saves the change as a preference."))
        .child(Textarea.new(this.area).w_full().p(8).rounded(8).border_1().border_color(t.accent).bg(t.background).text_size(13).text_color(t.foreground))
        .child(h_flex().gap(8).justify_end()
          .child(this.button(t, "fq-cancel", "Cancel", "esc", (cx) => { this.back(); cx.notify(); }))
          .child(this.button(t, "fq-submit", talk ? "Send" : "Approve edited", "⌘↵", (cx) => this.submit(cx), true)));
    }
    if (this.mode === "reject") {
      return h_flex().gap(8).items_center()
        .child(Input.new(this.note).flex_1().h(32).px(10).rounded(8).border_1().border_color(t.accent).bg(t.background).text_size(13).text_color(t.foreground))
        .child(this.button(t, "fq-cancel", "Cancel", "esc", (cx) => { this.back(); cx.notify(); }))
        .child(this.button(t, "fq-reject-go", "Reject", "↵", (cx) => this.reject(cx), true));
    }
    if (this.mode === "defer") {
      return h_flex().gap(8).items_center()
        .child(div().text_size(12).text_color(t.muted).child("Defer until"))
        .children(deferChoices(Date.now()).map((c) => this.button(t, `fq-defer-${c.key}`, c.label, c.key, (cx) => this.defer(c, cx))))
        .child(this.button(t, "fq-cancel", "Cancel", "esc", (cx) => { this.back(); cx.notify(); }));
    }
    return h_flex().gap(8).items_center().flex_wrap()
      .child(this.button(t, "fq-approve", "Approve", "a", (cx) => this.approve(cx), true))
      .child(this.button(t, "fq-edit", "Edit", "e", (cx) => this.write("edit", i.edited_action ?? i.proposed_action, cx)))
      .child(this.button(t, "fq-talk", "Talk", "t", (cx) => this.write("talk", "", cx)))
      .child(this.button(t, "fq-defer", "Defer", "d", (cx) => { this.mode = "defer"; cx.notify(); }))
      .child(this.button(t, "fq-reject", "Reject", "r", (cx) => this.askWhy(cx)))
      .child(div().flex_1())
      .when(i.evidence.some((e) => e.type === "link"), (el) => el.child(this.button(t, "fq-open", "Open link", "o", (cx) => this.open(cx))))
      .child(this.button(t, "fq-go", `Go to ${i.lead}`, "g", (cx) => this.goToAgent(cx)));
  }

  detailPane(t) {
    const i = this.item();
    if (!i) return v_flex().flex_1().min_w(0);
    return v_flex().flex_1().h_full().min_w(0).min_h(0).gap(10)
      .child(this.rendered
        ? v_flex().id(`fq-detail-${i.id}`).flex_1().min_h(0).px(16).py(12).rounded(9).border_1().border_color(t.border).bg(t.background)
          .overflow_y_scrollbar().text_color(t.foreground)
          .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(this.detail ? TextView.markdown(`fq-md-${i.id}`, this.detail) : div().text_color(t.dim).child("Loading…"))
        : v_flex().id("fq-reader").flex_1().min_h(0).rounded(9).border_1().border_color(this.mode === "read" ? t.accent : t.border).bg(t.background)
          .overflow_hidden().on_mouse_down("left", (_e, cx) => cx.stop_propagation())
          .child(Editor.new(this.reader).size_full()))
      .child(this.composer(t));
  }

  render() {
    const t = theme();
    const counts = `${this.items.length} open${this.replied ? ` · ${this.replied} with agents` : ""}`;
    return v_flex().id("fleet").track_focus(this.handle).on_key_down((e, cx) => this.key(e, cx))
      .size_full().min_h(0).p(16).gap(12).bg(t.popover).text_size(13).text_color(t.foreground)
      .child(h_flex().gap(10).items_center()
        .child(div().text_size(15).font_semibold().child("Fleet"))
        .child(div().text_size(12).text_color(t.muted).child(counts))
        .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.dim).child(this.workers && this.workers !== "no workers" ? `workers: ${this.workers}` : ""))
        .child(this.button(t, "fq-refresh", "Refresh", "⇧R", (cx) => this.refresh(cx)))
        .child(div().id("fq-esc").px(6).py(2).rounded(5).text_size(11).text_color(t.dim).cursor_pointer()
          .hover((s) => s.bg(t.hover).text_color(t.foreground)).on_click(() => closeOverlay(props().overlay)).child("Esc")))
      .when(Boolean(this.digest), (el) => el.child(v_flex().flex_none().gap(1).text_size(11.5).text_color(t.muted)
        .children(this.digest.split("\n").slice(0, 6).map((line) => div().truncate().child(line)))))
      .child(h_flex().h(34).flex_none().px(10).gap(8).items_center().rounded(9).border_1()
        .border_color(this.mode === "send" ? t.accent : t.input).bg(t.background)
        .on_mouse_down("left", (_e, cx) => cx.stop_propagation())
        .child(div().flex_none().text_size(12).font_semibold().text_color(t.dim).child("send ›"))
        .child(Input.new(this.send).flex_1().h_full().text_size(13).text_color(t.foreground)))
      .child(h_flex().flex_1().min_h(0).gap(14).items_stretch()
        .child(this.list(t))
        .child(this.detailPane(t)))
      .child(h_flex().gap(10).items_center().text_size(11.5)
        .child(div().flex_1().min_w(0).truncate().text_color(this.failed ? t.blocked : t.muted).child(this.status ? `» ${this.status}` : ""))
        .child(div().flex_none().text_color(t.dim).child(`j/k move · n new request · g go to agent · v ${this.rendered ? "selectable text" : "rendered view"} · esc close`)));
  }
}
