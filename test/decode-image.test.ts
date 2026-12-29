// ffi: @lightstart/tui-image/native/ffi.json
// The --decode-image run mode: a thin mode over runDecoder. The test spawns itself in the mode
// (under node with the tui-image stand-in preloaded, natively with the FFI decoder) and checks
// the PNG header, the known pixels and the missing file's error.
import { spawn } from "node:child_process";
import { join } from "node:path";
import { main, matches } from "../src/modes/decode-image.ts";
import { done, eq, eqn, ok } from "@lightstart/test/assert.ts";

class RunResult {
  code: number;
  out: Uint8Array;
  err: string;

  constructor(code: number, out: Uint8Array, err: string) {
    this.code = code;
    this.out = out;
    this.err = err;
  }
}

const joinBytes = (chunks: Uint8Array[]): Uint8Array => {
  let total = 0;
  for (const c of chunks) total += c.length;
  const out = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
};

const run = (command: string[], timeoutMs = 5000): Promise<RunResult> =>
  new Promise((resolve) => {
    const child = spawn(command[0], command.slice(1), { stdio: ["ignore", "pipe", "pipe"] });
    const out: Uint8Array[] = [];
    const err: Uint8Array[] = [];
    let settled = false;
    const finish = (result: RunResult): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const timer = setTimeout(() => {
      try {
        child.kill("SIGKILL");
      } catch {
        // Already gone.
      }
      finish(new RunResult(1, new Uint8Array(0), "timed out"));
    }, timeoutMs);
    timer.unref();
    child.stdout!.on("data", (c: Buffer) => out.push(c));
    child.stderr!.on("data", (c: Buffer) => err.push(c));
    child.on("error", (e: Error) => finish(new RunResult(127, new Uint8Array(0), e.message)));
    child.on("close", (code: number | null) => finish(new RunResult(code === null ? 1 : code, joinBytes(out), joinBytes(err).length > 0 ? new TextDecoder().decode(joinBytes(err)).trim() : "")));
  });

const selfArgs = (extra: string[]): string[] => {
  const script = process.argv[1] ?? "";
  const isScript = script.endsWith(".js") || script.endsWith(".ts") || script.endsWith(".mjs");
  const base = isScript ? [process.execPath, "--import", join(process.cwd(), "light", "packages", "tui-image", "native", "tui-image-node.mjs"), script] : [process.execPath];
  return base.concat(extra);
};

const headerOf = (out: Uint8Array): string => {
  for (let i = 0; i < out.length; i++) if (out[i] === 10) return new TextDecoder().decode(out.subarray(0, i));
  return "";
};

const pixelsOf = (out: Uint8Array): Uint8Array => {
  for (let i = 0; i < out.length; i++) if (out[i] === 10) return out.subarray(i + 1);
  return new Uint8Array(0);
};

const mainTest = async (): Promise<void> => {
  const decodeAt = process.argv.indexOf("--decode-image");
  if (decodeAt >= 0) {
    const path = process.argv[decodeAt + 1] ?? "";
    const maxW = process.argv[decodeAt + 2] ?? "0";
    const maxH = process.argv[decodeAt + 3] ?? "0";
    void main(["--decode-image", path, maxW, maxH]);
    process.exit(0);
  }
  eq("the mode matches --decode-image", String(matches(["--decode-image"])), "true");
  const fixture = join(process.cwd(), "light", "packages", "tui-image", "test", "fixtures", "paint.png");
  const got = await run(selfArgs(["--decode-image", fixture, "8", "8"]));
  eqn("the decode mode exits 0", got.code, 0);
  eq("it writes the PNG's header", headerOf(got.out), "2 4 2 4");
  const pixels = pixelsOf(got.out);
  eqn("and the RGBA bytes", pixels.length, 2 * 4 * 4);
  eq("the first pixel is red", [pixels[0], pixels[1], pixels[2], pixels[3]].join(","), "255,0,0,255");
  const missing = await run(selfArgs(["--decode-image", join(process.cwd(), "light", "packages", "tui-image", "test", "fixtures", "missing.png"), "8", "8"]));
  eqn("a missing file exits 1", missing.code, 1);
  eq("and says not found", missing.err, "not found");
  ok("no stray output on success", got.err.length === 0);
  done();
};

mainTest().catch((err: unknown) => {
  console.log("FAIL " + (err instanceof Error ? err.message : String(err)));
  process.exit(1);
});
