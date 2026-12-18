// One start's JS plugins: the runtime over the start's host, the built-in, user and project plugins
// it loads, their defaults and their start, and the project's plugin folder. Made fresh each start
// by the plugins controller (controllers/plugins.ts) and reached through it.
import { Host } from "@lightstart/harness/host/host.ts";
import { ChatWidget } from "@lightstart/harness/views/chat-widget.ts";
import { ToolsWidget } from "@lightstart/harness/views/tools-widget.ts";
import { CodeWidget } from "./views/code-widget.ts";
import { PRELUDE } from "./runtime/prelude.ts";
import { API_ANSWERS } from "./runtime/namespaces.ts";
import { PLUGIN_GUIDE, PLUGIN_TYPES, RECORDS_GUIDE } from "./runtime/docs.ts";
import { PluginDocs } from "@lightstart/harness/runtime/guides.ts";
import { LightcodeBuild } from "./build.ts";
import { ProjectBrief } from "@lightstart/harness/host/session.ts";
import { JsRuntime } from "@lightstart/harness/runtime/runtime.ts";
import { Plugin } from "@lightstart/kernel/plugin.ts";
import type { StateFile } from "@lightstart/kernel/settings.ts";
import { mergeColumns, mergePlugins } from "@lightstart/harness/services/project-folder.ts";
import { Command } from "@lightstart/kernel/commands.ts";
import { PluginDefault, Store } from "@lightstart/harness/services/store.ts";
import { Container, containersSettingOf } from "@lightstart/harness/services/container.ts";
import type { Approval } from "@lightstart/harness/host/approval.ts";

export class Plugins {
  readonly host: Host;
  /** The chat column's widget, mounted by the chat plugin. */
  readonly chat: ChatWidget;
  /** The code column's widget, mounted by the code plugin. */
  readonly code: CodeWidget;
  /** The tools column's Tools tab, mounted by the tools plugin. */
  readonly tools: ToolsWidget;
  /** The JS plugins: built-in, the user's, the project's. */
  readonly js: JsRuntime;
  /** Set by the shell's owner to take the columns' widths; answers what it could not use. */
  configureSizes: ((columns: unknown) => string) | null = null;
  private prepared = false;
  private closed = false;

  constructor(host: Host) {
    this.host = host;
    this.chat = new ChatWidget();
    this.code = new CodeWidget();
    this.tools = new ToolsWidget();
    this.js = new JsRuntime(host, PRELUDE);
    this.js.answers = API_ANSWERS;
    this.js.docs = new PluginDocs(PLUGIN_GUIDE, PLUGIN_TYPES, RECORDS_GUIDE);
    this.js.build = new LightcodeBuild();
    this.js.code = this.code;
    this.js.chat = this.chat;
    this.js.tools = this.tools;
  }

  /** The JS plugins in the kernel, not started. */
  private prepare(): void {
    if (this.prepared) return;
    this.prepared = true;
    this.js.load();
  }

  /** Each plugin's section as a new config.json gets it, the JS plugins' included. */
  defaults(): PluginDefault[] {
    this.prepare();
    return this.host.kernel.plugins.map((p) => new PluginDefault(p.id, p.defaults()));
  }

  /** Start: `plugins` is config.json's "plugins" (null for none), `state` what plugins keep, `extra` compiled plugins added after the JS ones. The keymap /keymap kept comes before the one the host was given (config.json's), before any plugin reads it. */
  start(plugins: unknown, state: StateFile, extra: Plugin[]): void {
    const k = this.host.kernel;
    this.host.session.userPlugins = plugins;
    k.settings.load(mergePlugins(plugins, this.host.projectFolder.config().plugins));
    this.noteProjectBrief();
    k.settings.useStateFile(state);
    const kept = k.settings.state("keymap");
    if (typeof kept === "string" && kept.length > 0) this.host.keys.keymap.value = kept;
    const mode = k.settings.state("approval");
    if (typeof mode === "string") {
      if (mode === "plan") {
        const before = k.settings.state("approvalBeforePlan");
        this.host.approval.set(typeof before === "string" && before !== "plan" ? before : "ask");
      } else this.host.approval.set(mode);
    } else {
      const store = this.host.session.store;
      const containers = new Container(containersSettingOf(store), store !== null ? store.root : Store.defaultRoot());
      if (containers.listed(this.host.session.agentId.peek(), this.host.workspace.folder)) this.host.approval.approval.value = containers.setting.approval as Approval;
    }
    this.prepare();
    for (const p of extra) k.use(p);
    k.start();
    for (const p of k.problems) this.host.note("plugin " + p);
    k.commands.add(new Command("/reload", "", "evaluate every JS plugin again (the agent restarts and resumes the session)", "plugins", (_arg: string) => this.js.reload()));
  }

  /** The /trust command, per start (the kernel is new each start); the lightcode controller adds it after /log. */
  registerCommands(): void {
    const commands = this.host.kernel.commands;
    commands.add(new Command("/trust", "", "trust this folder: the agent works here and its own project folder (.lightcode: plugins, prompt, config) runs, now and on every launch", "plugins", (_arg: string) => this.trustHere()));
  }

  /** The /trust action and onboarding's trust answer: trust the folder from now on, saying so ("" without a store). */
  trustHere(): void {
    const note = this.trust();
    if (note.length > 0) this.host.screen.tell(note);
  }

  /** The project's own plugins folder among the plugin folders, watched; `sync` loads its files now. */
  useProjectPlugins(sync: boolean): void {
    const dir = this.host.projectFolder.pluginsDir();
    if (!this.js.dirs.includes(dir)) this.js.dirs.push(dir);
    this.js.watchFolders();
    if (sync) this.js.syncFolder(dir);
  }

  /** Note what the project folder gives the agent now; plugins hear harnessChanged when any of it changed. */
  noteProjectBrief(): void {
    const h = this.host.projectFolder;
    this.host.session.useProjectBrief(new ProjectBrief(this.host.session.permissions().rulesJson(), h.userPrompt(), h.prompt(), this.host.session.trusted.peek()));
  }

  /** The columns' widths: the user's config with the project's over it; answers what could not be used. */
  private useColumns(): string {
    const note = this.configureSizes !== null ? this.configureSizes(mergeColumns(this.host.session.userColumns, this.host.projectFolder.config().columns)) : "";
    this.host.screen.layout.value = this.host.screen.layout.peek() + 1;
    return note;
  }

  /** The project's config read again over the user's: a plugin whose section or on/off changed starts again, the columns follow; answers a notice ("" for none). */
  applyProjectConfig(): string {
    const k = this.host.kernel;
    const cfg = this.host.projectFolder.config();
    const ids: string[] = [];
    for (const d of this.js.defs) if (!ids.includes(d.id)) ids.push(d.id);
    const offBefore = k.settings.switchedOff();
    const sectionsBefore: string[] = ids.map((id) => JSON.stringify(k.settings.section(id)));
    k.settings.load(mergePlugins(this.host.session.userPlugins, cfg.plugins));
    for (let i = 0; i < ids.length; i++) {
      const id = ids[i];
      if (offBefore.has(id) !== k.settings.isOff(id) || sectionsBefore[i] !== JSON.stringify(k.settings.section(id))) this.js.reloadPlugin(id);
    }
    const note = this.useColumns();
    const permissions = this.host.session.permissions();
    this.noteProjectBrief();
    return [cfg.notice, permissions.notice, note].filter((t) => t.length > 0).join("; ");
  }

  /** Put the folder's project folder in use without keeping the trust (`--trust`): its plugins, config and prompt. Answers what to tell ("" for nothing). */
  useProjectFolderNow(): string {
    this.host.session.setTrusted(true);
    this.useProjectPlugins(true);
    this.watchProjectFolder();
    return this.applyProjectConfig();
  }

  /** Trust the folder from now on: the agent works here (one that starts at launch starts now), and its project folder is put in use: its plugins, its prompt, its config. Answers what to tell ("" without a store). */
  trust(): string {
    const h = this.host;
    const store = h.session.store;
    if (store === null) return "";
    store.trust(h.workspace.folder);
    const wasTrusted = h.session.trusted.peek();
    const note = this.useProjectFolderNow();
    if (!wasTrusted) h.conversation.prepare();
    return "trusted: " + h.conversation.agent.name() + " works here and the folder's project folder is in use" + (note.length > 0 ? " (" + note + ")" : "");
  }

  /** Follow the project folder: its plugins reload as they change, its config is applied, its prompt reaches the agent at the next start. */
  watchProjectFolder(): void {
    const h = this.host;
    h.projectFolder.onChange = (what: string) => {
      if (!h.projectFolder.trusted) return;
      if (what === "plugins") this.useProjectPlugins(true);
      else if (what === "config") {
        const note = this.applyProjectConfig();
        h.screen.tell(note.length > 0 ? note : "the project config applied");
      } else this.noteProjectBrief();
    };
    h.projectFolder.watch();
  }

  /** Stop what this start opened: the plugins' processes, their folders' watches, the MCP server. Once. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.js.killProcesses();
    this.js.stopWatching();
    this.js.mcp.close();
  }
}
