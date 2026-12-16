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
    /** The project's open tasks (the shared task store), and what they were last time, to redraw on a change. */
    let tasks: lightcode.RecordTask[] = [];
    let tasksSeen = "";
    const OPEN = ["todo", "doing", "blocked", "review"];

    /** The session's project, whose tasks Needs you shows ("" before the records know it). */
    const project = (): string => {
      const root = api.folders.list()[0] ?? "";
      if (root.length === 0) return "";
      const p = api.records.projectOf(root);
      return p !== null ? p.id : "";
    };

    const readTasks = (): boolean => {
      const id = project();
      const all = id.length > 0 ? api.records.tasks({ project: id }) : [];
      tasks = all.filter((t) => OPEN.includes(t.state));
      const seen = tasks.map((t) => t.id + ":" + String(t.rev)).join(",");
      const changed = seen !== tasksSeen;
      tasksSeen = seen;
      return changed;
    };

    const read = (): void => {
      const f = folder();
      if (f.length === 0) return;
      const s = api.jobs.summary(f);
      counts = s.counts;
      total = s.total;
      pipeline = api.jobs.pipeline(f);
      questions = api.jobs.questions(f);
      today = api.jobs.today(f);
      readTasks();
    };

    /** The pipeline at `width` as light's Table: a posting a row, by stage (then newest first), its stage colored. */
    const pipelineLines = (width: number): Line[] => {
      const order = STAGES.map((st) => st.status);
      const rank = (status: string): number => (order.includes(status) ? order.indexOf(status) : order.length);
      const sorted = pipeline.slice().sort((a, b) => rank(a.status) - rank(b.status));
      const titleOf = (status: string): string => STAGES.find((st) => st.status === status)?.title ?? status;
      const fgOf = (status: string): string => STAGES.find((st) => st.status === status)?.fg ?? T.dim;
      const table = api.ui.table(
        [
          { title: "Stage", width: 12, min: 6 },
          { title: "Company", width: 0.3, min: 8 },
          { title: "Role", width: 0, min: 10 },
          { title: "Place", width: 0.2, min: 6 },
        ],
        sorted.map((r) => ({ id: r.id, cells: [titleOf(r.status), r.company, r.title, r.place], fg: r.status === "rejected" ? T.dim : "", bold: false, dim: r.status === "rejected" })),
        width,
      );
      return table.rows.map((row, i) => {
        const runs = typeof row === "string" ? [{ text: row }] : row.runs;
        const id = table.ids[i] ?? "";
        // The stage's cell in its stage's color.
        const r = pipeline.find((p) => p.id === id);
        if (r !== undefined && runs.length > 0 && r.status !== "rejected") runs[0] = { ...runs[0], fg: fgOf(r.status) };
        return { runs, open: id, heading: id.length === 0 };
      });
    };

    /**
     * What waits for the user at `width`: the project's open tasks, dated ones as light's Agenda
     * (overdue first), then the undated; with no task yet, today.md's newest summary instead.
     */
    const taskLines = (width: number): Line[] => {
      if (tasks.length === 0) {
        const head: Line = { runs: [{ text: " No tasks yet; today.md says:", fg: T.dim }], open: "", heading: true };
        return [head].concat(todayLines(width));
      }
      const out: Line[] = [];
      const dated = tasks.filter((t) => t.due > 0);
      if (dated.length > 0) {
        const agenda = api.ui.agenda(dated.map((t) => ({ id: t.id, title: t.title, due: t.due, hasTime: t.hasTime, detail: t.kind, done: false })), width);
        agenda.rows.forEach((row, i) => out.push({ runs: typeof row === "string" ? [{ text: row }] : row.runs, open: agenda.ids[i] ?? "", heading: (agenda.ids[i] ?? "").length === 0 }));
      }
      const undated = tasks.filter((t) => t.due <= 0);
      if (undated.length > 0) {
        out.push({ runs: [{ text: " No date", fg: T.link, bold: true }], open: "", heading: true });
        for (const t of undated) {
          const runs: lightcode.Run[] = [{ text: "   " + u.clip(t.title, Math.max(8, width - 4 - (t.kind.length > 0 ? t.kind.length + 2 : 0))), fg: t.state === "blocked" ? T.warn : "" }];
          if (t.kind.length > 0) runs.push({ text: "  " + t.kind, fg: T.dim });
          out.push({ runs, open: t.id, heading: false });
        }
      }
      return out;
    };

    /** A task's page in the code column. */
    const openTask = (id: string): void => {
      const t = tasks.find((x) => x.id === id);
      if (t === undefined) return;
      const due = t.due > 0 ? new Date(t.due) : null;
      const when = due === null ? "" : due.toISOString().slice(0, 10) + (t.hasTime ? " " + due.toTimeString().slice(0, 5) : "");
      const lines = [
        "# " + t.title,
        "",
        "- State: " + t.state,
        t.kind.length > 0 ? "- Kind: " + t.kind : "",
        when.length > 0 ? "- Due: " + when : "",
        t.link.length > 0 ? "- Link: " + t.link : "",
        t.source.length > 0 ? "- From: " + t.source : "",
        "- Task: " + t.id + " (rev " + String(t.rev) + ")",
      ].filter((l, i) => i < 2 || l.length > 0);
      api.code.markdown(t.title, lines.join("\n") + (t.note.length > 0 ? "\n\n" + t.note : ""));
      api.actions.focus("code");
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

    let lastTasksWidth = 40;
    let tasksCache: Line[] = [];
    let tasksCacheWidth = -1;
    const tasksAt = (width: number): Line[] => {
      if (width !== tasksCacheWidth) {
        tasksCache = taskLines(width);
        tasksCacheWidth = width;
      }
      return tasksCache;
    };
    const todayPanel = api.ui.panel({
      id: "jobs-tasks",
      title: "Tasks",
      column: "now",
      order: 0,
      width: (cols) => Math.max(32, Math.min(48, Math.floor(cols / 5))),
      count: () => tasksAt(lastTasksWidth).length,
      rows: (from, n, width) => {
        lastTasksWidth = width;
        return tasksAt(width).slice(from, from + n).map((l) => ({ runs: l.runs }));
      },
      info: () => [{ text: " " + (tasks.length > 0 ? String(tasks.length) + (tasks.length === 1 ? " open task" : " open tasks") : today.title.length > 0 ? u.clip(today.title.replace(/^Job search:\s*/, ""), 50) : "no tasks"), fg: T.dim }],
      badge: () => (tasks.length > 0 ? [{ text: String(tasks.length), fg: T.warn }] : []),
      press: (row) => {
        const l = tasksAt(lastTasksWidth)[row];
        if (l !== undefined && !l.heading && l.open.length > 0) openTask(l.open);
      },
    });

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
      tasksCacheWidth = -1;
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
    // The hub writes the tasks; a look every few seconds redraws Needs you when they change.
    api.every(3000, () => {
      if (!readTasks()) return;
      tasksCacheWidth = -1;
      todayPanel.refresh();
    });
  },
});

export {};
