// This start's Host, in the kit (kit/controllers/host.ts), over the start's controllers.
import "./folder.ts";
import "./kernel.ts";
import "./keymap.ts";
import "./screen.ts";
import "./session.ts";
import "./approval.ts";
import { HostHolder } from "@lightstart/harness/controllers/host.ts";

export default new HostHolder();
