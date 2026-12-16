// ffi: @lightstart/plugins/native/ffi.json
// The Devices tab of the orchestrator column: this machine and the registry's devices, the found
// candidates, and the keys that add, type, pair, test, scan, rename, set a role on, trust and remove
// one. Fake ssh, adb and fastboot scripts record their arguments and print fixed answers; the store's
// devices.json is read after each change. The records carry a device.run event, so the detail shows
// the device's grants and journal.
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { KeyEvent, MouseEvent, hitTest } from "@lightstart/light/native/tui";
import { done, eq, ok } from "@lightstart/test/assert.ts";
import { Headless } from "@lightstart/test/headless.ts";
import { realPath } from "@lightstart/lib/fs.ts";
import { parseJson, recordOf, str } from "@lightstart/lib/json.ts";
import { SessionRecordMeta } from "@lightstart/harness/conversation/journal-types.ts";
import { Records } from "@lightstart/harness/services/records.ts";
import { OverviewHost } from "../src/views/overview-tabs.ts";
import { closeLightcode, openLightcode } from "./support/app.ts";

const wait = (ms: number): Promise<void> =>
  new Promise((resolve) => {
    setTimeout(() => resolve(), ms);
  });

const script = (dir: string, name: string, body: string): void => {
  writeFileSync(join(dir, name), "#!/bin/sh\n" + body + "\n");
  chmodSync(join(dir, name), 0o755);
};

const readRegistry = (store: string): Record<string, unknown> | null => recordOf(parseJson(readFileSync(join(store, "devices.json"), "utf8")));
const devicesIn = (store: string): Record<string, unknown>[] => {
  const r = readRegistry(store);
  const out: Record<string, unknown>[] = [];
  if (r === null) return out;
  const list = r["devices"];
  if (!Array.isArray(list)) return out;
  for (const v of list as unknown[]) {
    const d = recordOf(v);
    if (d !== null) out.push(d);
  }
  return out;
};
const findDevice = (store: string, id: string): Record<string, unknown> | null => {
  for (const d of devicesIn(store)) if (str(d["id"]) === id) return d;
  return null;
};

const main = async (): Promise<void> => {
  const base = realPath(mkdtempSync(join(tmpdir(), "lightcode-devices-tab-")));
  const home = join(base, "home");
  const store = join(base, "store");
  const recordsRoot = join(base, "records");
  const bin = join(base, "bin");
  const log = join(base, "calls.log");
  const folder = join(base, "project");
  mkdirSync(join(home, ".ssh"), { recursive: true });
  mkdirSync(store);
  mkdirSync(bin);
  mkdirSync(folder);
  writeFileSync(join(home, ".ssh", "config"), "Host buildbox\n  HostName 10.0.0.5\n");
  const env = { HOME: home, LIGHTCODE_HOME: store, PATH: bin + ":" + (process.env["PATH"] ?? ""), DEVICE_LOG: log };
  process.env["HOME"] = home;
  process.env["LIGHTCODE_HOME"] = store;
  process.env["PATH"] = env.PATH;
  process.env["DEVICE_LOG"] = log;
  script(bin, "ssh", 'echo "ssh $*" >> "$DEVICE_LOG"\ncase "$*" in *uname*) printf "Linux x86_64\\nMyOS 1.0\\n" ;; *"adb devices -l"*) adb devices -l ;; *"fastboot devices"*) echo "fbserial fastboot" ;; *) echo ssh-ran ;; esac');
  script(bin, "adb", 'echo "adb $*" >> "$DEVICE_LOG"\ncase "$*" in *"devices -l"*) printf "List of devices attached\\n\\n" ;; *"mdns services"*) printf "adb-1 _adb-tls-connect._tcp. 192.168.1.9:37234\\n" ;; *pair*) echo "paired $*" ;; *connect*) echo "connected $*" ;; *" shell "*) echo adb-ran ;; *) echo adb-ok ;; esac');
  script(bin, "fastboot", 'echo "fastboot $*" >> "$DEVICE_LOG"\nexit 0');
  const registry: unknown = {
    devices: [
      { id: "mac", name: "MacBook", kind: "ssh", address: "mac", via: "", role: "build machine", trusted: false },
      { id: "redmi", name: "Redmi", kind: "android", address: "serial123", via: "", role: "test phone", trusted: false },
    ],
    grants: [{ device: "mac", scope: "project", project: "git-abc", until: 0 }],
  };
  writeFileSync(join(store, "devices.json"), JSON.stringify(registry, null, 2) + "\n");

  const now = Date.now();
  const records = new Records(recordsRoot);
  const meta = new SessionRecordMeta();
  meta.id = "dev1";
  meta.agent = "claude";
  meta.project = "git-abc";
  meta.folder = folder;
  meta.folders.push(folder);
  meta.state = "idle";
  meta.startedMs = now - 120000;
  meta.updatedMs = now - 60000;
  records.writeStore(meta);
  records.event("claude", "dev1", "device.run", now - 60000, { device: "mac", command: "echo hi", code: 0, ms: 10, allowed: "once" });

  const w = await openLightcode({ folder, assistant: true, recordsRoot, hubRoot: store, plugins: { assistant: { enabled: true } } });
  const column = w.host.screen.column("overview");
  const host = column !== null ? column.tabHost : null;
  ok("the assistant has an Overview column", host instanceof OverviewHost);
  if (!(host instanceof OverviewHost)) {
    closeLightcode(w);
    done();
    return;
  }
  const paint = (): string => {
    const headless = new Headless(w.shell, 220, 50);
    w.shell.resize(220);
    const text = w.shell.screenText(headless.paint(), ["overview"]);
    headless.unmount();
    return text;
  };
  const key = (name: string, text: string): boolean => w.shell.handleKey(new KeyEvent(name, text, false, false, false));
  const type = (text: string): void => {
    for (const ch of text) key("char", ch);
  };
  const until = async (needle: string): Promise<string> => {
    const stop = Date.now() + 20000;
    let out = paint();
    while (Date.now() < stop && !out.includes(needle)) {
      await wait(200);
      out = paint();
    }
    return out;
  };
  const untilFile = async (fn: () => boolean): Promise<boolean> => {
    const stop = Date.now() + 20000;
    while (Date.now() < stop && !fn()) await wait(100);
    return fn();
  };
  /** A press on the detail's trust switch row, the way a user clicks it. */
  const pressTrust = (): boolean => {
    const headless = new Headless(w.shell, 220, 50);
    w.shell.resize(220);
    const screen = headless.paint();
    const x0 = w.shell.xOf("overview");
    const width = w.shell.widthOf("overview");
    let pressed = false;
    for (let y = 0; y < screen.h; y++) {
      const row = screen.rowText(y, x0, x0 + width);
      let at = row.indexOf("━━● trusted");
      if (at < 0) at = row.indexOf("○── trusted");
      if (at < 0) continue;
      const col = x0 + at;
      const target = hitTest(headless.root, col, y);
      if (target !== null) {
        target.dispatch(new MouseEvent("mousedown", col, y, 0, false, false, false));
        target.dispatch(new MouseEvent("mouseup", col, y, 0, false, false, false));
        pressed = true;
      }
      break;
    }
    headless.paint();
    headless.unmount();
    return pressed;
  };

  w.host.screen.focus("overview");
  for (let i = 0; i < 6; i++) key("tab", "");
  eq("six tabs reach Devices", String(host.activeIndex()), "6");
  const listed = await until("This machine");
  ok("the list names this machine and the registry's devices", listed.includes("MacBook") && listed.includes("Redmi") && listed.includes("This machine"));
  ok("the registry's ssh and android kinds show", listed.includes("ssh") && listed.includes("android"));
  ok("the found section has the ssh config host and the mdns phone", listed.includes("Found") && listed.includes("buildbox") && listed.includes("192.168.1.9:37234"));
  ok("found rows say how they were found", listed.includes("ssh config") && listed.includes("adb mdns"));
  ok("an online device is marked", listed.includes("\u25cf"));
  ok("the key hints fit the column's width: the first line whole", listed.includes(" Devices \u00b7 a add \u00b7 + type \u00b7 p pair \u00b7 t test \u00b7 s scan"));
  ok("the key hints fit the column's width: the second line whole", listed.includes(" n rename \u00b7 r role \u00b7 x trust \u00b7 d remove"));

  key("down", "");
  const detail = await until("echo hi");
  ok("the detail names the device", detail.includes("MacBook") && detail.includes("build machine"));
  ok("the detail shows its project grant", detail.includes("git-abc"));
  ok("the detail shows the device.run journal event", detail.includes("device.run") && detail.includes("echo hi") && detail.includes("exit 0") && detail.includes("once"));
  ok("the detail shows the grant and the journal session", detail.includes("grants") && detail.includes("journal") && detail.includes("dev1"));

  key("down", "");
  key("down", "");
  key("char", "a");
  const naming = await until("Name for buildbox");
  ok("a on a Found row asks for a name defaulting to discovery's", naming.includes("Name for buildbox"));
  key("enter", "");
  ok("adding the found row writes devices.json", await untilFile(() => findDevice(store, "buildbox") !== null));
  const added = findDevice(store, "buildbox");
  eq("the added device keeps its kind and address", added !== null ? [str(added["kind"]), str(added["address"])].join(" ") : "", "ssh buildbox");

  key("char", "+");
  const kinds = await until("Add a device, kind");
  ok("+ opens a kind picker with the known kinds", kinds.includes("ssh") && kinds.includes("android") && kinds.includes("Type another value"));
  key("char", "2");
  await until("Address (ip:port)");
  type("10.0.0.9:5555");
  key("enter", "");
  await until("Name for 10.0.0.9:5555");
  type("Tablet");
  key("enter", "");
  ok("+ adds a typed device", await untilFile(() => findDevice(store, "10.0.0.9:5555") !== null));
  const typed = findDevice(store, "10.0.0.9:5555");
  eq("the typed device keeps its name and kind", typed !== null ? [str(typed["name"]), str(typed["kind"])].join(" ") : "", "Tablet android");

  key("char", "p");
  await until("pairing ip:port");
  type("192.168.1.50:40000");
  key("enter", "");
  await until("Six-digit code");
  type("123456");
  key("enter", "");
  await until("Connect ip:port");
  type("192.168.1.50:5555");
  key("enter", "");
  ok("pairing adds the phone at the connect address", await untilFile(() => findDevice(store, "192.168.1.50:5555") !== null));
  const calls = readFileSync(log, "utf8");
  ok("adb pairs with the pairing address and code", calls.includes("adb pair 192.168.1.50:40000 123456"));
  ok("adb connects with the connect address", calls.includes("adb connect 192.168.1.50:5555"));

  key("up", "");
  key("up", "");
  key("char", "t");
  const tested = await until("test     ");
  ok("t tests now and shows the result in the detail", tested.includes("test     online") && tested.includes("Linux x86_64"));

  key("down", "");
  key("down", "");
  key("char", "s");
  const scanned = await until("fbserial");
  ok("s scans and puts the phones in Found with their via", scanned.includes("fbserial") && scanned.includes("via buildbox") && scanned.includes("fastboot"));

  key("char", "n");
  await until("Rename buildbox");
  for (let i = 0; i < 10; i++) key("backspace", "");
  type("Box2");
  key("enter", "");
  ok("n renames the device", await untilFile(() => (findDevice(store, "buildbox")?.["name"] ?? "") === "Box2"));

  key("char", "r");
  const rolePick = await until("Role for Box2");
  ok("r opens a role picker with the roles in use", rolePick.includes("build machine") && rolePick.includes("test phone") && rolePick.includes("Type another value"));
  key("char", "3");
  await until("Role for Box2: ");
  type("builder");
  key("enter", "");
  ok("r sets the role", await untilFile(() => (findDevice(store, "buildbox")?.["role"] ?? "") === "builder"));

  key("char", "x");
  const trusting = await until("Let agents use Box2 without asking");
  ok("x confirms before trusting", trusting.includes("Let agents use Box2 without asking? y/n"));
  type("y");
  key("enter", "");
  ok("x makes the device trusted", await untilFile(() => findDevice(store, "buildbox")?.["trusted"] === true));
  ok("the detail draws the switch on", (await until("━━● trusted")).includes("━━● trusted"));

  key("char", "x");
  ok("x on a trusted device takes trust away at once", await untilFile(() => findDevice(store, "buildbox")?.["trusted"] === false));
  const freed = await until("○── trusted");
  ok("the detail draws the switch off, with no confirmation", freed.includes("○── trusted") && !freed.includes("Stop letting agents use Box2"));

  ok("a press on the switch row asks before trusting", pressTrust() && (await until("Let agents use Box2 without asking")).includes("Let agents use Box2 without asking? y/n"));
  type("y");
  key("enter", "");
  ok("and a y trusts it", await untilFile(() => findDevice(store, "buildbox")?.["trusted"] === true));
  await until("━━● trusted");

  ok("a press on the switch row takes trust away at once", pressTrust() && (await untilFile(() => findDevice(store, "buildbox")?.["trusted"] === false)));
  await until("○── trusted");

  key("char", "d");
  const removing = await until("Remove Box2");
  ok("d confirms before removing", removing.includes("Remove Box2? y/n"));
  type("y");
  key("enter", "");
  ok("d removes the device", await untilFile(() => findDevice(store, "buildbox") === null));
  const after = readRegistry(store);
  const grants = after !== null && Array.isArray(after["grants"]) ? (after["grants"] as unknown[]) : [];
  let leftover = 0;
  for (const v of grants) {
    const g = recordOf(v);
    if (g !== null && str(g["device"]) === "buildbox") leftover++;
  }
  eq("d removes the device's grants with it", String(leftover), "0");

  closeLightcode(w);
  rmSync(base, { recursive: true, force: true });
  done();
};

main().catch((e: unknown) => {
  console.error(e);
  process.exit(1);
});
