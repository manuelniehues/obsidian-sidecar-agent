// Sidecar Agent – dialogs (new session, rename, confirm)
import { Component, MarkdownRenderer, Modal, Notice, Setting, setIcon } from "obsidian";
import path from "path";
import { AGENTS } from "./util";
import { presetLabel, presetFromForm } from "./presets";
import { claudeVariants, splitVariant } from "./models";
import { t } from "./i18n";

/** "What's new" after an update: the changelog sections since the last version the user saw. */
export class WhatsNewModal extends Modal {
  constructor(plugin, sections) {
    super(plugin.app);
    this.plugin = plugin;
    this.sections = sections;
    this.comp = new Component();
  }

  onOpen() {
    const p = this.plugin;
    this.titleEl.setText(t("whatsNew.title", { version: p.manifest.version }));
    const el = this.contentEl;
    el.addClass("sidecar-agent-whatsnew");
    this.comp.load();
    for (const s of this.sections) {
      if (this.sections.length > 1) el.createEl("h4", { text: s.version });
      const body = el.createDiv({ cls: "sa-whatsnew-body" });
      MarkdownRenderer.render(this.app, s.body, body, "", this.comp);
    }
    const bar = new Setting(el);
    bar.settingEl.addClass("sa-whatsnew-bar");
    bar.addButton((b) =>
      b.setButtonText(t("whatsNew.release")).onClick(() => window.open(`https://github.com/manuelniehues/obsidian-sidecar-agent/releases/tag/${p.manifest.version}`)),
    );
    bar.addToggle((tg) =>
      tg
        .setTooltip(t("whatsNew.toggle"))
        .setValue(p.settings.showWhatsNew !== false)
        .onChange(async (v) => {
          p.settings.showWhatsNew = v;
          await p.saveSettings();
        }),
    );
    bar.setName(t("whatsNew.toggle"));
    bar.addButton((b) => b.setButtonText(t("whatsNew.ok")).setCta().onClick(() => this.close()));
  }

  onClose() {
    this.comp.unload();
    this.contentEl.empty();
  }
}

export const EFFORTS = ["", "low", "medium", "high", "xhigh", "max"];

/**
 * Dialog for a new session, or for resuming with different options.
 * opts: { agent, model, effort, name, initialPrompt, title, lockAgent, hideName, hidePrompt, submitText, onSubmit(state),
 *   withNote, presetForm (edits a standard task), onSavePreset(state), allowNewestFlash }
 */
export class NewSessionModal extends Modal {
  constructor(plugin, opts = {}) {
    super(plugin.app);
    this.plugin = plugin;
    this.opts = opts;
    const s = plugin.settings;
    this.v = {
      agent: opts.agent || s.defaultAgent || "claude",
      model: opts.model ?? "",
      effort: opts.effort ?? "",
      name: opts.name || "",
      initialPrompt: opts.initialPrompt || "",
      withNote: !!opts.withNote,
      skipPermissions: !!opts.skipPermissions,
      statusBar: !!opts.statusBar,
      background: !!opts.background,
      icon: opts.icon || "",
    };
  }

  onOpen() {
    this.titleEl.setText(this.opts.title || t("modal.newTitle"));
    this.contentEl.addClass("sidecar-agent-modal");
    this.render();
  }

  async render() {
    const el = this.contentEl;
    el.empty();
    const v = this.v;
    if (!this.opts.lockAgent) {
      new Setting(el).setName(t("modal.agent")).addDropdown((d) => {
        d.addOption("claude", AGENTS.claude.label).addOption("agy", AGENTS.agy.label).setValue(v.agent);
        d.onChange((x) => {
          v.agent = x;
          v.model = "";
          this.render();
        });
      });
    }
    const models = await this.plugin.modelOptions(v.agent);
    const agyDefault = this.plugin.resolveAgyDefaultModel();
    const defLabel = v.agent === "agy" && agyDefault ? `${t("common.default")} (${agyDefault})` : t("common.default");
    new Setting(el)
      .setName(t("modal.model"))
      .setDesc(v.agent === "claude" ? t("modal.modelDescClaude") : t("modal.modelDescAgy"))
      .addDropdown((d) => {
        d.addOption("", defLabel);
        if (v.agent === "agy" && this.opts.allowNewestFlash) d.addOption("newest-flash", t("set.agyModelFlash"));
        if (v.agent === "claude") {
          // Model and effort together, re-rendered so the effort field shows the choice
          const variants = claudeVariants(models, this.plugin.claudeVersions());
          for (const x of variants) d.addOption(x.value, x.label);
          const curVal = v.model && v.effort ? `${v.model}|${v.effort}` : v.model;
          if (curVal && !variants.some((x) => x.value === curVal)) d.addOption(curVal, [this.plugin.modelLabel(v.model), v.effort].filter(Boolean).join(" · "));
          d.setValue(curVal).onChange((x) => {
            const r = splitVariant(x);
            v.model = r.model;
            if (r.effort !== undefined) v.effort = r.effort;
            this.render();
          });
        } else {
          for (const [id, label] of models) d.addOption(id, label);
          if (v.model && !models.some(([id]) => id === v.model)) d.addOption(v.model, v.model);
          d.setValue(v.model).onChange((x) => (v.model = x));
        }
      });
    new Setting(el).setName(t("modal.effort")).addDropdown((d) => {
      for (const id of EFFORTS) d.addOption(id, id || t("common.default"));
      d.setValue(v.effort).onChange((x) => (v.effort = x));
    });
    if (!this.opts.hideName) {
      new Setting(el)
        .setName(t("modal.name"))
        .setDesc(t("modal.nameDesc"))
        .addText((tx) =>
          tx
            .setValue(v.name)
            .setPlaceholder(t("modal.namePlaceholder"))
            .onChange((x) => (v.name = x.trim())),
        );
    }
    if (!this.opts.hidePrompt) {
      const s = new Setting(el).setName(t("modal.firstMessage")).setDesc(t("modal.firstMessageDesc"));
      s.settingEl.addClass("sa-prompt-setting");
      s.addTextArea((ta) => {
        ta.setValue(v.initialPrompt)
          .setPlaceholder(t("modal.firstMessagePlaceholder"))
          .onChange((x) => (v.initialPrompt = x));
        ta.inputEl.rows = 5;
      });
      // A standard task remembers the choice: the note is the one open when it starts
      const note = this.plugin.app.workspace.getActiveFile();
      if (note || this.opts.presetForm) {
        new Setting(el)
          .setName(t("modal.withNote"))
          .setDesc(this.opts.presetForm ? t("preset.withNoteDesc") : note.path)
          .addToggle((tg) => tg.setValue(v.withNote).onChange((x) => (v.withNote = x)));
      }
    }
    if (!this.opts.lockAgent) {
      new Setting(el)
        .setName(t("modal.skipPermissions"))
        .setDesc(t("modal.skipPermissionsDesc"))
        .addToggle((tg) => tg.setValue(v.skipPermissions).onChange((x) => (v.skipPermissions = x)));
    }
    if (this.opts.presetForm) {
      new Setting(el)
        .setName(t("preset.background"))
        .setDesc(t("preset.backgroundDesc"))
        .addToggle((tg) => tg.setValue(v.background).onChange((x) => (v.background = x)));
      new Setting(el)
        .setName(t("preset.statusBar"))
        .setDesc(t("preset.statusBarDesc"))
        .addToggle((tg) =>
          tg.setValue(v.statusBar).onChange((x) => {
            v.statusBar = x;
            this.render();
          }),
        );
      if (v.statusBar) {
        const iconSetting = new Setting(el).setName(t("preset.icon")).setDesc(t("preset.iconDesc"));
        const preview = iconSetting.controlEl.createSpan({ cls: "sa-icon-preview" });
        const show = () => setIcon(preview, v.icon || AGENTS[v.agent]?.icon || "play");
        iconSetting.addText((tx) =>
          tx
            .setPlaceholder(AGENTS[v.agent]?.icon || "play")
            .setValue(v.icon)
            .onChange((x) => {
              v.icon = x.trim();
              show();
            }),
        );
        show();
      }
    }
    const buttons = new Setting(el);
    if (this.opts.onSavePreset) {
      buttons.addButton((b) =>
        b.setButtonText(t("preset.save")).onClick(() => {
          if (!presetLabel(v)) return new Notice(t("preset.needName"));
          this.close();
          this.opts.onSavePreset({ ...v });
        }),
      );
    }
    buttons
      .addButton((b) => b.setButtonText(t("common.cancel")).onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(this.opts.submitText || t("modal.start"))
          .setCta()
          .onClick(() => {
            if (this.opts.presetForm && !presetLabel(v)) return new Notice(t("preset.needName"));
            const out = { ...v };
            if (v.withNote && !this.opts.presetForm) {
              const f = this.plugin.app.workspace.getActiveFile();
              if (f) out.notePath = f.path;
            }
            this.close();
            this.opts.onSubmit?.(out);
          }),
      );
  }

  onClose() {
    this.contentEl.empty();
  }
}

/** Standard tasks: reorder, edit, delete, add. */
export class PresetsModal extends Modal {
  constructor(plugin) {
    super(plugin.app);
    this.plugin = plugin;
  }

  onOpen() {
    this.titleEl.setText(t("preset.manageTitle"));
    this.contentEl.addClass("sidecar-agent-modal");
    this.render();
  }

  async change() {
    await this.plugin.saveSettings();
    this.plugin.presetButtons?.refresh();
    this.render();
  }

  render() {
    const el = this.contentEl;
    el.empty();
    const list = this.plugin.settings.presets;
    if (!list.length) el.createDiv({ cls: "sa-empty-hint", text: t("preset.empty") });
    list.forEach((p, i) => {
      const model = p.model === "newest-flash" ? t("set.agyModelFlash") : p.model || t("common.default");
      const move = (d) => {
        list.splice(i + d, 0, ...list.splice(i, 1));
        this.change();
      };
      new Setting(el)
        .setName(presetLabel(p))
        .setDesc([AGENTS[p.agent]?.label || p.agent, model, p.statusBar && t("preset.inStatusBar"), p.skipPermissions && t("preset.noPrompts")].filter(Boolean).join(" · "))
        .addExtraButton((b) => b.setIcon("arrow-up").setTooltip(t("preset.up")).setDisabled(i === 0).onClick(() => move(-1)))
        .addExtraButton((b) => b.setIcon("arrow-down").setTooltip(t("preset.down")).setDisabled(i === list.length - 1).onClick(() => move(1)))
        .addExtraButton((b) => b.setIcon("pencil").setTooltip(t("preset.edit")).onClick(() => this.edit(i)))
        .addExtraButton((b) =>
          b.setIcon("trash").setTooltip(t("preset.delete")).onClick(() => {
            list.splice(i, 1);
            this.change();
          }),
        );
    });
    new Setting(el).addButton((b) => b.setButtonText(t("preset.new")).setCta().onClick(() => this.edit(-1)));
  }

  /** index -1 adds a new task. */
  edit(index) {
    const list = this.plugin.settings.presets;
    new NewSessionModal(this.plugin, {
      ...(list[index] || {}),
      title: t(index < 0 ? "preset.new" : "preset.edit"),
      submitText: t("common.save"),
      presetForm: true,
      allowNewestFlash: true,
      onSubmit: (v) => {
        const p = presetFromForm(v);
        if (index < 0) list.push(p);
        else list[index] = p;
        this.change();
      },
    }).open();
  }

  onClose() {
    this.contentEl.empty();
  }
}

export class TextModal extends Modal {
  constructor(app, { title, value = "", placeholder = "", desc = "", onSubmit }) {
    super(app);
    this.o = { title, value, placeholder, desc, onSubmit };
  }
  onOpen() {
    this.titleEl.setText(this.o.title);
    this.contentEl.addClass("sidecar-agent-modal");
    let val = this.o.value;
    const s = new Setting(this.contentEl).setDesc(this.o.desc).addText((tx) => {
      tx.setValue(val)
        .setPlaceholder(this.o.placeholder)
        .onChange((x) => (val = x));
      tx.inputEl.addClass("sa-full-width");
      tx.inputEl.addEventListener("keydown", (ev) => {
        if (ev.key === "Enter") {
          ev.preventDefault();
          this.close();
          this.o.onSubmit(val.trim());
        }
      });
      window.setTimeout(() => {
        tx.inputEl.focus();
        tx.inputEl.select();
      }, 10);
    });
    s.controlEl.addClass("sa-grow");
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(t("common.cancel")).onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(t("common.save"))
          .setCta()
          .onClick(() => {
            this.close();
            this.o.onSubmit(val.trim());
          }),
      );
  }
  onClose() {
    this.contentEl.empty();
  }
}

export class ConfirmModal extends Modal {
  constructor(app, { title, text, ok, cancel }) {
    super(app);
    this.o = { title, text, ok: ok || "OK", cancel: cancel || t("common.cancel") };
    this.result = new Promise((r) => (this.resolve = r));
  }
  onOpen() {
    this.titleEl.setText(this.o.title);
    this.contentEl.createEl("p", { text: this.o.text });
    new Setting(this.contentEl)
      .addButton((b) => b.setButtonText(this.o.cancel).onClick(() => this.close()))
      .addButton((b) =>
        b
          .setButtonText(this.o.ok)
          .setWarning()
          .onClick(() => {
            this.answer = true;
            this.close();
          }),
      );
  }
  onClose() {
    this.resolve(!!this.answer);
    this.contentEl.empty();
  }
}

/** "Show changes": what the current or last task changed, one folded entry per file. */
export class ChangesModal extends Modal {
  constructor(plugin, session) {
    super(plugin.app);
    this.plugin = plugin;
    this.s = session;
  }

  async onOpen() {
    this.titleEl.setText(t("changes.title"));
    this.modalEl.addClass("sidecar-agent-changes-modal");
    const el = this.contentEl;
    el.addClass("sidecar-agent-changes");
    const wait = el.createDiv({ cls: "sa-diff-note", text: t("changes.loading") });
    const list = await this.plugin.turnDiffs(this.s);
    if (this.isGone) return;
    wait.remove();
    if (!list.length) el.createDiv({ cls: "sa-diff-note", text: t("changes.empty") });
    for (const x of list) this.renderFile(el, x, list.length === 1);
    // Only while text is selected: hand it to the session as an excerpt
    const btn = el.createEl("button", { cls: "sa-diff-send", text: t("changes.send") });
    btn.hide();
    btn.addEventListener("mousedown", (ev) => ev.preventDefault()); // keep the selection
    btn.onclick = () => {
      const sel = this.selectedText();
      if (!sel) return;
      this.close();
      this.plugin.sendSelection(sel.text, sel.path);
    };
    this.onSelect = () => btn.toggle(!!this.selectedText());
    el.ownerDocument.addEventListener("selectionchange", this.onSelect);
  }

  renderFile(el, x, open) {
    const d = x.diff;
    const box = el.createEl("details", { cls: "sa-diff-file" });
    const head = box.createEl("summary");
    head.createSpan({ cls: "sa-diff-name", text: path.basename(x.abs), attr: { "aria-label": x.rel || x.abs } });
    const bits = [x.kind === "create" ? t("files.created") : "", x.kind === "delete" ? t("files.deleted") : "", x.sure ? "" : t("files.maybe")].filter(Boolean);
    if (bits.length) head.createSpan({ cls: "sa-diff-meta", text: bits.join(", ") });
    if (!d.none) head.createSpan({ cls: "sa-diff-count", text: [d.added && `+${d.added}`, d.removed && `−${d.removed}`].filter(Boolean).join(" ") });
    const body = box.createDiv({ cls: "sa-diff-body" });
    body.dataset.path = x.rel || x.abs;
    // Rows are drawn when the file is unfolded
    const draw = () => {
      if (body.childElementCount) return;
      if (d.none || !d.rows.length) return void body.createDiv({ cls: "sa-diff-note", text: t(d.none ? "changes.unknown" : "changes.same") });
      const MAX = 600;
      for (const r of d.rows.slice(0, MAX)) {
        const row = body.createDiv({ cls: `sa-diff-row is-${r.op}` });
        if (r.op === "gap") row.setText("⋯");
        else if (r.op === "change") for (const g of r.segs) row.createSpan({ cls: g.op === "same" ? "" : `sa-diff-${g.op}`, text: g.text });
        else row.setText(r.text || " ");
      }
      if (d.rows.length > MAX) body.createDiv({ cls: "sa-diff-note", text: t("files.more", { n: d.rows.length - MAX }) });
    };
    box.addEventListener("toggle", () => box.open && draw());
    if (open) {
      box.open = true;
      draw();
    }
  }

  /** Selected text inside one file, without the words that were removed from a changed line. */
  // (Obsidian's Modal already has the fields "selection" and "doc")
  selectedText() {
    const sel = this.contentEl.ownerDocument.getSelection();
    if (!sel || sel.isCollapsed || !sel.rangeCount) return null;
    const range = sel.getRangeAt(0);
    const node = range.commonAncestorContainer;
    const body = (node.nodeType === 1 ? node : node.parentElement)?.closest(".sa-diff-body");
    if (!body || !this.contentEl.contains(body)) return null;
    const frag = range.cloneContents();
    for (const e of Array.from(frag.querySelectorAll("span.sa-diff-del, .is-gap"))) e.remove();
    const rows = Array.from(frag.querySelectorAll(".sa-diff-row"));
    const text = (rows.length ? rows.map((r) => r.textContent).join("\n") : frag.textContent).trim();
    return text ? { text, path: body.dataset.path } : null;
  }

  onClose() {
    this.isGone = true;
    if (this.onSelect) this.contentEl.ownerDocument.removeEventListener("selectionchange", this.onSelect);
    this.contentEl.empty();
  }
}
