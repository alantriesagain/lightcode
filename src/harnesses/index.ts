// The harnesses lightcode knows, by name.
import { assistant } from "./assistant.ts";
import { coding } from "./coding.ts";
import { Harness } from "@lightstart/harness/harnesses/harness.ts";
import { jobs } from "./jobs.ts";

const HARNESSES: Harness[] = [coding, assistant, jobs];

/** The harness named `name`, null when there is none. */
export const harnessNamed = (name: string): Harness | null => {
  for (const h of HARNESSES) if (h.name === name) return h;
  return null;
};

/** Every harness's name, in order. */
export const harnessNames = (): string[] => HARNESSES.map((h) => h.name);
