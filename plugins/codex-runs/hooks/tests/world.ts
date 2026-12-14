import type { On, ProcessRunResult, RenderPropsOf } from "claude-code";
import type { Engine } from "claude-code/testing";
import { mock, test as kitTest } from "claude-code/testing";

import { PANE_ID, PLUGIN_NAME } from "../register.js";

export const SESSION_ID = "4b1f6c2e-0d1a-4c55-9a77-3e2f1a0b9c11";
export const OTHER_ID = "8c2d7e3f-1e2b-4d66-8b88-4f3a2b1c0d22";
export const HOME = "/var/me";
export const STATE_HOME = "/var/me/.local/state";
export const RECORDS = `${STATE_HOME}/ai-harness/agent-sessions/cx-runs`;
/** 2026-10-25 14:30:00 UTC: when each test's session starts. */
export const START_MS = Date.UTC(2026, 9, 25, 14, 30, 0);
export const SESSION = { surface: "terminal", isInteractive: true, cwd: "/work/myproject" } as const;
export const COMMAND = {
  command: "codex-runs",
  args: "",
  origin: { kind: "composer" },
  presentation: { isFullscreen: false, columns: 120 },
} as const;

/** One hooks-module load per test can pass the kit's 5 s default on a loaded host. */
export const HOOKS_TIMEOUT_MS = 20_000;
export const test = ((name: string, options: unknown, body?: unknown) =>
  body === undefined
    ? (kitTest as (...args: unknown[]) => unknown)(name, { timeoutMs: HOOKS_TIMEOUT_MS }, options)
    : (kitTest as (...args: unknown[]) => unknown)(
        name,
        { timeoutMs: HOOKS_TIMEOUT_MS, ...(options as object) },
        body,
      )) as unknown as typeof kitTest;

export const result = (exitCode: number, stdout: string, stderr = ""): ProcessRunResult => ({
  exitCode,
  stdout,
  stderr,
  isStdoutTruncated: false,
  isStderrTruncated: false,
});

type RunRecord = { readonly run_id: string } & { readonly [key: string]: unknown };

export interface WorldOptions {
  /** Run records in the records directory when the session starts, written before it began. */
  records?: readonly RunRecord[];
  /** Run ids whose wrapper still holds its start token when the session starts. */
  alive?: readonly string[];
  /** Other files on the host when the session starts, by path. */
  files?: Readonly<{ [path: string]: string }>;
  /** False: the records directory does not exist. */
  recordsDir?: boolean;
  /**
   * How `cx runs ls` answers: `producer` runs the fake producer over the records directory,
   * `absent` is cx not on PATH; a function answers the argv itself.
   */
  cx?: "producer" | "absent" | ((argv: readonly string[]) => ProcessRunResult);
  env?: Readonly<{ [name: string]: string }>;
  platform?: string;
  /** What `$.prompt.fill` answers: whether the box took the text. */
  fillTaken?: boolean;
}

const recordPath = (runId: string, dir = RECORDS) => `${dir}/${runId}.json`;

export function world(on: On, options: WorldOptions = {}) {
  const clock = mock.clock(on, { now: START_MS });
  const files = new Map<string, { text: string; mtimeMs: number }>();
  const dirs = new Set<string>(options.recordsDir === false ? [] : [RECORDS]);
  /** Run ids whose wrapper or supervisor still holds its start token. */
  const alive = new Set<string>(options.alive ?? []);
  const runs: string[] = [];
  const toasts: string[] = [];
  const statuses: (string | undefined)[] = [];
  const opened: string[] = [];
  const closed: string[] = [];
  const fills: { text: string; mode: string }[] = [];
  const submits: string[] = [];
  const reads: string[] = [];

  for (const record of options.records ?? []) {
    files.set(recordPath(record.run_id), { text: JSON.stringify(record), mtimeMs: START_MS - 1_000 });
  }
  for (const [path, body] of Object.entries(options.files ?? {})) {
    files.set(path, { text: body, mtimeMs: START_MS - 1_000 });
  }
  /** cx writes `record` now: its record file, the clock's time as its mtime. */
  const put = (record: RunRecord) =>
    files.set(recordPath(record.run_id), { text: JSON.stringify(record), mtimeMs: clock.now() });
  const write = (path: string, body: string) => files.set(path, { text: body, mtimeMs: clock.now() });

  const verdictOf = (record: { [key: string]: unknown }) => {
    if (record.state === "running") return alive.has(String(record.run_id)) ? "running" : "lost";
    if (record.state === "killed") return "killed";
    return record.exit_status === 0 ? "exited" : "failed";
  };
  /** What the real `cx runs ls --session <id> --json` prints for the records on this host. */
  const producer = (argv: readonly string[]): ProcessRunResult => {
    const session = argv[argv.indexOf("--session") + 1];
    const listed = [...files.entries()]
      .filter(([path]) => path.startsWith(`${RECORDS}/`) && path.endsWith(".json"))
      .map(([, file]) => JSON.parse(file.text))
      .filter((record) => record.claude_session_id === session)
      .map((record) => ({ ...record, verdict: verdictOf(record) }));
    return result(0, JSON.stringify({ schema: "cx-runs/v1", records_dir: RECORDS, written_at: "", runs: listed }));
  };

  on("session.start", (_engine, e) => ({ cwd: e.cwd }));
  on("session.end", (_engine, e) => e);
  on("session.id", () => ({ value: SESSION_ID }));
  on("session.info", () => ({ value: { platform: options.platform ?? "linux" } as never }));
  on("command.register", (_engine, e) => ({ value: { command: e.name } }));
  mock.env(on, options.env ?? { HOME, XDG_STATE_HOME: STATE_HOME });
  on("fs.list", (_engine, e) => {
    if (!dirs.has(e.path)) return { deny: `ENOENT: ${e.path}` };
    const entries = [...files.entries()]
      .filter(([path]) => path.startsWith(`${e.path}/`) && !path.slice(e.path.length + 1).includes("/"))
      .map(([path, file]) => ({
        name: path.slice(e.path.length + 1),
        kind: "file" as const,
        size: file.text.length,
        mtimeMs: file.mtimeMs,
        isLink: false,
      }));
    return { value: entries };
  });
  on("fs.stat", (_engine, e) => {
    const file = files.get(e.path);
    return file === undefined
      ? { deny: `ENOENT: ${e.path}` }
      : { value: { kind: "file", size: file.text.length, mtimeMs: file.mtimeMs, isLink: false } as never };
  });
  on("fs.read", (_engine, e) => {
    reads.push(e.path);
    const file = files.get(e.path);
    if (file === undefined) return { deny: `ENOENT: ${e.path}` };
    const start = e.offset ?? 0;
    return { value: file.text.slice(start, e.length === undefined ? undefined : start + e.length) };
  });
  on("process.run", (_engine, e) => {
    runs.push(e.argv.join(" "));
    const cx = options.cx ?? "producer";
    if (cx === "absent") return { deny: `spawn ${e.argv[0]} ENOENT` };
    return { value: cx === "producer" ? producer(e.argv) : cx(e.argv) };
  });
  on("ui.toast", (_engine, e) => {
    toasts.push(e.text);
    return { value: undefined };
  });
  on("ui.status", (_engine, e) => {
    statuses.push(e.text);
    return { value: undefined };
  });
  on("ui.open", (_engine, e) => {
    opened.push(e.id);
    return { value: { isPlaced: true } as never };
  });
  on("ui.close", (_engine, e) => {
    closed.push(e.id);
    return { value: undefined };
  });
  on("prompt.fill", (_engine, e) => {
    fills.push({ text: e.text, mode: e.mode });
    return { isFilled: options.fillTaken !== false };
  });
  on("prompt.submit", (_engine, e) => {
    submits.push(e.text);
    return { text: e.text };
  });
  on("ui.render", { component: "AbovePrompt" }, () => ({
    type: "Box",
    props: { key: "engine-band" },
    children: [],
  }));

  return { clock, files, dirs, alive, runs, toasts, statuses, opened, closed, fills, submits, reads, put, write };
}

export async function started($: Engine, on: On, options: WorldOptions = {}, surface = "terminal") {
  const w = world(on, options);
  await $.session.start({ ...SESSION, surface } as never);
  await w.clock.settle();
  return w;
}

export const BAND_PROPS: RenderPropsOf["AbovePrompt"] = {
  hasSurvey: false,
  isCollapsed: false,
  isWorking: false,
  maxRows: 10,
  bodyColumns: 120,
  scroll: { offset: 0, bodyRows: 9 },
  view: {},
};

export const PANE_PROPS: RenderPropsOf["Pane"] = {
  title: "cx runs",
  isFocused: true,
  bodyColumns: 120,
  placement: "dock",
  scroll: { offset: 0, bodyRows: 28 },
  view: {},
};

export const VIEWPORT = { columns: 120, rows: 30, isFullscreen: false } as const;

export const pane = ($: Engine) =>
  $.ui.mount({
    plugin: PLUGIN_NAME,
    surface: "terminal",
    component: "Pane",
    props: PANE_PROPS,
    requestId: PANE_ID,
    viewport: VIEWPORT,
  });

export const band = ($: Engine) =>
  $.ui.mount({
    plugin: PLUGIN_NAME,
    surface: "terminal",
    component: "AbovePrompt",
    props: BAND_PROPS,
    viewport: VIEWPORT,
  });

/** Inline prepend plugin that calls `$.ui.close`, so tests exercise the mod's `ui.close` hook. */
export const hostClosePlugin = {
  name: "host-close",
  tier: "builtin" as const,
  register(on: On) {
    on("command.run", { command: "__host-close" }, async ($, e) => {
      await $.ui.close({ id: e.args });
      return {};
    });
  },
};

export const closeFromHost = ($: Engine, id: string) => $.command.run({ ...COMMAND, command: "__host-close", args: id });
