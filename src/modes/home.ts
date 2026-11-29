// lightcode --home: one window over every session the hub runs (ASSISTANT.md, The home UI). It is
// its own light interface, not the app: a terminal, a renderer and the home screen, with no project
// opened and no plugins loaded. The shown session fills the window. Leaving stops the model's timer
// and detaches; the hub and its sessions go on.
import { Renderer, TRoot, Terminal, frames, mount } from "@lightstart/light/native/tui";
import { HomeModel, HomeOptions } from "../home/model.ts";
import { HomeScreen, HomeInput, VtPane } from "../home/screen.ts";
import { Store } from "../services/store.ts";

export const matches = (argv: readonly string[]): boolean => argv.includes("--home");

const paneSize = (cols: number, rows: number): number[] => [Math.max(1, cols), Math.max(1, rows)];

const firstShowable = (model: HomeModel): string => {
  for (const g of model.groups.peek()) for (const r of g.rows) if (r.started) return r.key;
  return "";
};

export const main = async (_argv: readonly string[]): Promise<number> => {
  const term = new Terminal();
  term.readSize();
  const [paneCols, paneRows] = paneSize(term.cols, term.rows);
  const pane = new VtPane(paneCols, paneRows, { write: (text: string) => term.write(text) });
  const options = new HomeOptions();
  options.storeRoot = Store.defaultRoot();
  options.executable = process.execPath;
  options.sink = pane;
  options.cols = paneCols;
  options.rows = paneRows;
  const model = new HomeModel(options);
  const screen = new HomeScreen(model, pane, term.cols, term.rows);
  const root = new TRoot();
  const renderer = new Renderer(term, root);
  let quit: () => void = () => {};
  const done = new Promise<void>((resolve) => {
    quit = (): void => {
      model.message.value = "The sessions keep running.";
      resolve();
    };
  });
  screen.onQuit = quit;
  mount(screen, root);
  const input = new HomeInput(model, pane, quit);
  renderer.inputFilter = (chunk: Uint8Array): Uint8Array | null => input.filter(chunk);
  term.onResize(() => {
    term.readSize();
    screen.resized(term.cols, term.rows);
    frames.request();
  });
  renderer.start();
  term.title("lightcode home");
  await model.start();
  const first = firstShowable(model);
  if (first.length > 0) await model.show(first);
  await done;
  model.stop();
  renderer.stop();
  process.stdout.write("Home closed. The sessions keep running.\n");
  return 0;
};
