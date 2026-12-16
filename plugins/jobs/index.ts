// The jobs harness's views and tools over a job search's folder (PLAN-harness-kit.md, "The jobs
// harness"): the Needs you column (today.md's newest summary, the questions that blocked a form),
// the Pipeline column (every posting past new and skip, by stage, with the counts), an application's
// page in the code column, and tools for the agent to read the pipeline and set a posting's status.
// The core reads the folder (api.jobs: tracker.json is far too big for a plugin); the views redraw
// when a file there changes.

const T = lightcode.theme;

/** The stages a posting moves through, in the order the pipeline lists them, with their color. */
const STAGES: { status: string; title: string; fg: string }[] = [
  { status: "offer", title: "Offer", fg: T.ok },
  { status: "interview", title: "Interview", fg: T.ok },
  { status: "screen", title: "Screen", fg: T.link },
  { status: "applied", title: "Applied", fg: "" },
  { status: "applied-unconfirmed", title: "Applied, unconfirmed", fg: T.warn },
  { status: "shortlist", title: "Shortlist", fg: T.link },
  { status: "rejected", title: "Rejected", fg: T.dim },
];

/** One row of a list: a heading, or a line with what a press opens. */
interface Line {
  runs: lightcode.Run[];
  /** A pipeline row's posting id, a today row's section, "" for none. */
  open: string;
  heading: boolean;
}

lightcode.plugin({
  id: "jobs",
  activate(api) {
    const u = lightcode.util;

    /** The job search's folder: the session's folder, or its jobs/ when the tracker is there. */
    const folder = (): string => {
      const root = api.folders.list()[0] ?? "";
      if (root.length === 0) return "";
      if (api.fs.stat(root + "/tracker.json") !== null) return root;
      if (api.fs.stat(root + "/jobs/tracker.json") !== null) return root + "/jobs";
      return root;
    };

    let pipeline: lightcode.JobRow[] = [];
    let counts: Record<string, number> = {};
    let total = 0;
    let questions: { job: string; questions: string[] }[] = [];
    let today: { title: string; sections: { heading: string; items: string[] }[] } = { title: "", sections: [] };

    const read = (): void => {
      const f = folder();
      if (f.length === 0) return;
      const s = api.jobs.summary(f);
      counts = s.counts;
      total = s.total;
      pipeline = api.jobs.pipeline(f);
      questions = api.jobs.questions(f);
      today = api.jobs.today(f);
    };

    /** The pipeline's lines at `width`: each stage's heading and its postings, newest first. */
    const pipelineLines = (width: number): Line[] => {
      const out: Line[] = [];
      for (const stage of STAGES) {
        const rows = pipeline.filter((r) => r.status === stage.status);
        if (rows.length === 0) continue;
        out.push({ runs: [{ text: " " + stage.title + " ", fg: stage.fg, bold: true }, { text: String(rows.length), fg: T.dim }], open: "", heading: true });
        for (const r of rows) {
          const what = r.company + " · " + r.title;
          const where = [r.place, r.pay].filter((x) => x.length > 0).join(" · ");
          const left = "   " + u.clip(what, Math.max(8, width - 4));
          const room = width - u.width(left) - 2;
          const runs: lightcode.Run[] = [{ text: left, fg: stage.status === "rejected" ? T.dim : "" }];
          if (where.length > 0 && room > 8) runs.push({ text: "  " + u.clip(where, room), fg: T.dim });
          out.push({ runs, open: r.id, heading: false });
        }
      }
      // A status the stages do not name still shows, at the end.
      const named = new Set(STAGES.map((s) => s.status));
      const other = pipeline.filter((r) => !named.has(r.status));
      if (other.length > 0) {
        out.push({ runs: [{ text: " Other ", fg: T.dim, bold: true }, { text: String(other.length), fg: T.dim }], open: "", heading: true });
        for (const r of other) out.push({ runs: [{ text: "   " + u.clip(r.company + " · " + r.title + " (" + r.status + ")", Math.max(8, width - 4)), fg: "" }], open: r.id, heading: false });
      }
      return out;
    };

    /** What waits for the user at `width`: today.md's newest summary, then the questions, each item wrapped. */
    const todayLines = (width: number): Line[] => {
      const out: Line[] = [];
      for (const s of today.sections) {
        out.push({ runs: [{ text: " " + u.clip(s.heading, Math.max(4, width - 1)), fg: T.link, bold: true }], open: s.heading, heading: true });
        for (const item of s.items) {
          const wrapped = u.wrap(item.replace(/\*\*/g, ""), Math.max(8, width - 4));
          wrapped.forEach((text, i) => out.push({ runs: [{ text: (i === 0 ? " • " : "   ") + text, fg: "" }], open: s.heading, heading: false }));
        }
      }
      return out;
    };

    const questionLines = (width: number): Line[] => {
      const out: Line[] = [];
      for (const q of questions) {
        out.push({ runs: [{ text: " " + u.clip(q.job, Math.max(4, width - 1)), fg: T.link, bold: true }], open: q.job, heading: true });
        for (const text of q.questions) {
          const wrapped = u.wrap(text, Math.max(8, width - 4));
          wrapped.forEach((line, i) => out.push({ runs: [{ text: (i === 0 ? " ? " : "   ") + line, fg: "" }], open: q.job, heading: false }));
        }
      }
      return out;
    };

    /** A posting's page in the code column: its facts, then its application's notes. */
    const openPosting = (id: string): void => {
      const r = pipeline.find((p) => p.id === id);
      if (r === undefined) return;
      const facts = [
        "# " + r.title + " · " + r.company,
        "",
        "- Stage: " + r.status + (r.statusNote.length > 0 ? " (" + r.statusNote + ")" : ""),
        r.place.length > 0 ? "- Place: " + r.place : "",
        r.pay.length > 0 ? "- Pay: " + r.pay : "",
        r.seen.length > 0 ? "- Seen: " + r.seen.slice(0, 10) : "",
        r.interview.length > 0 ? "- Interview: " + r.interview : "",
        r.rejectedAt.length > 0 ? "- Rejected: " + r.rejectedAt.slice(0, 10) : "",
        r.note.length > 0 ? "- Note: " + r.note : "",
        r.url.length > 0 ? "- Posting: " + r.url : "",
        r.applyUrl.length > 0 ? "- Apply: " + r.applyUrl : "",
      ].filter((l, i) => i < 2 || l.length > 0);
      let text = facts.join("\n");
      const app = r.folder.length > 0 ? api.jobs.application(folder(), r.folder) : null;
      if (app !== null) {
        text += "\n\n## Application (applications/" + app.name + ")\n\n" + (app.files.length > 0 ? "Files: " + app.files.join(", ") + "\n\n" : "");
        if (app.notes.length > 0) text += app.notes.replace(/^# .*\n/, "");
      }
      api.code.markdown(r.company + " · " + r.title, text);
      api.actions.focus("code");
    };

    let pipelineCache: Line[] = [];
    let pipelineWidth = -1;
    const pipelineAt = (width: number): Line[] => {
      if (width !== pipelineWidth) {
        pipelineCache = pipelineLines(width);
        pipelineWidth = width;
      }
      return pipelineCache;
    };

    api.ui.column({ id: "now", title: "Needs you", order: 0.5 });
    api.ui.column({ id: "pipeline", title: "Pipeline", order: 1 });

    const todayPanel = api.ui.panel({
      id: "jobs-today",
      title: "Today",
      column: "now",
      order: 0,
      width: (cols) => Math.max(32, Math.min(48, Math.floor(cols / 5))),
      count: () => todayLines(lastTodayWidth).length,
      rows: (from, n, width) => {
        lastTodayWidth = width;
        return todayLines(width).slice(from, from + n).map((l) => ({ runs: l.runs }));
      },
      info: () => [{ text: " " + (today.title.length > 0 ? u.clip(today.title.replace(/^Job search:\s*/, ""), 50) : "no today.md"), fg: T.dim }],
    });
    let lastTodayWidth = 40;

    const questionsPanel = api.ui.panel({
      id: "jobs-questions",
      title: "Questions",
      column: "now",
      order: 1,
      width: (cols) => Math.max(32, Math.min(48, Math.floor(cols / 5))),
      count: () => questionLines(lastQuestionsWidth).length,
      rows: (from, n, width) => {
        lastQuestionsWidth = width;
        return questionLines(width).slice(from, from + n).map((l) => ({ runs: l.runs }));
      },
      info: () => [{ text: " " + String(questions.length) + (questions.length === 1 ? " job waits on an answer" : " jobs wait on answers"), fg: T.dim }],
      badge: () => (questions.length > 0 ? [{ text: String(questions.length), fg: T.warn }] : []),
    });
    let lastQuestionsWidth = 40;

    let lastPipelineWidth = 50;
    const pipelinePanel = api.ui.panel({
      id: "jobs-pipeline",
      title: "Pipeline",
      column: "pipeline",
      order: 0,
      width: (cols) => Math.max(40, Math.min(60, Math.floor(cols / 4))),
      count: () => pipelineAt(lastPipelineWidth).length,
      rows: (from, n, width) => {
        lastPipelineWidth = width;
        return pipelineAt(width).slice(from, from + n).map((l) => ({ runs: l.runs }));
      },
      info: () => {
        const parts: string[] = [];
        for (const stage of STAGES) if ((counts[stage.status] ?? 0) > 0) parts.push(stage.title.toLowerCase() + " " + String(counts[stage.status]));
        const seen = " " + String(total) + " seen, " + String(counts["new"] ?? 0) + " new";
        return [{ text: seen + (parts.length > 0 ? " · " + parts.join(" · ") : ""), fg: T.dim }];
      },
      badge: () => [{ text: String(pipeline.length), fg: T.dim }],
      press: (row) => {
        const l = pipelineAt(lastPipelineWidth)[row];
        if (l !== undefined && l.open.length > 0) openPosting(l.open);
      },
    });

    const refresh = (): void => {
      read();
      pipelineWidth = -1;
      todayPanel.refresh();
      questionsPanel.refresh();
      pipelinePanel.refresh();
    };

    // The files the agent changes: the views redraw when one does.
    const watched = (): void => {
      const f = folder();
      if (f.length === 0) return;
      for (const name of ["tracker.json", "questions.json", "today.md", "applications"]) api.fs.watch(f + "/" + name, refresh);
    };

    api.commands.add({ name: "/jobs", usage: "", help: "read the job search's folder again", run: () => {
      refresh();
      api.tell("jobs: " + String(pipeline.length) + " in the pipeline, " + String(questions.length) + " waiting on answers");
    } });

    api.tools.add({
      name: "JobsPipeline",
      description: "The job search's pipeline: every posting past new and skip, by stage, with its id, company, title, place and pay, and the counts by status.",
      input: { type: "object", properties: {} },
      category: "read",
      call: () => {
        read();
        const lines: string[] = [];
        lines.push("Counts: " + Object.keys(counts).map((k) => k + " " + String(counts[k])).join(", "));
        for (const stage of STAGES) {
          const rows = pipeline.filter((r) => r.status === stage.status);
          if (rows.length === 0) continue;
          lines.push("", stage.title + ":");
          for (const r of rows) lines.push("- " + r.id + " " + r.company + " · " + r.title + (r.place.length > 0 ? " · " + r.place : "") + (r.statusNote.length > 0 ? " (" + r.statusNote + ")" : ""));
        }
        return lines.join("\n");
      },
    });

    api.tools.add({
      name: "JobStatus",
      description: "Set a posting's status in tracker.json (new, skip, shortlist, applied, applied-unconfirmed, screen, interview, offer, rejected), with an optional note on why.",
      input: {
        type: "object",
        properties: {
          id: { type: "string", description: "The posting's id in tracker.json" },
          status: { type: "string" },
          note: { type: "string" },
        },
        required: ["id", "status"],
      },
      category: "edit",
      call: (args) => {
        const id = u.str(args.id);
        const status = u.str(args.status);
        const ok = api.jobs.setStatus(folder(), id, status, u.str(args.note));
        if (!ok) throw new Error("could not set " + id + " to " + status + " (no such posting, an untrusted folder, or tracker.json could not be written)");
        refresh();
        return id + " is " + status;
      },
    });

    read();
    watched();
  },
});

export {};
