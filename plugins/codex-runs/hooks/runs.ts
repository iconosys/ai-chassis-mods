import {
  parseListing,
  parseRecord,
  RECORD_NAME,
  type Run,
  recordVerdict,
  type Verdict,
} from "./contract.js";
import type { BandModel, PaneModel, RowModel } from "./draw.js";

/** How often the clock is read; elapsed runtimes redraw at this unit. */
export const TICK_MS = 1_000;
/** How often the records directory is listed: while the pane is open, and otherwise. */
export const POLL_OPEN_MS = 2_000;
export const POLL_MS = 5_000;
/** How often `cx runs ls` is asked for liveness while a kept record says running. */
export const LIVENESS_MS = 30_000;
export const LISTING_TIMEOUT_MS = 20_000;
/** A terminal run stays in the band this long after it ended. */
export const RECENT_MS = 10 * 60_000;
/** The newest records read at start whatever their age, so a resumed session finds its runs. */
export const SAMPLE = 20;
export const TAIL_LINES = 200;
export const TAIL_BYTES = 256 * 1024;
export const LOST_TEXT = "wrapper and supervisor gone; no result written";
export const UNAVAILABLE = "cx run records unavailable";

export const listingArgv = (sessionId: string): string[] => ["cx", "runs", "ls", "--session", sessionId, "--json"];
export const stopCommand = (runId: string): string => `/codex runs stop ${runId}`;

export interface Entry {
  readonly name: string;
  readonly kind: string;
  readonly mtimeMs: number;
}

export interface Host {
  now(): Promise<number>;
  every(ms: number, fn: () => void): { cancel(): void };
  /** The directory's entries; rejects when it cannot be listed. */
  list(dir: string): Promise<readonly Entry[]>;
  /** The file's text, or the `length` bytes from `offset` when a range is given. */
  read(path: string, offset?: number, length?: number): Promise<string>;
  /** The file's size, or undefined when it cannot be stat'ed. */
  size(path: string): Promise<number | undefined>;
  run(argv: readonly string[], timeoutMs: number): Promise<{ exitCode: number; stdout: string; stderr: string }>;
  invalidate(): void;
  toast(text: string): void;
  status(text: string | undefined): void;
  openPane(): Promise<void>;
  closePane(): Promise<void>;
  /** Puts `text` in the prompt box, never submitted; whether the box took it. */
  fill(text: string): Promise<boolean>;
}

export interface Binding {
  readonly sessionId: string;
  /** The documented default records directory, for when `cx runs ls` cannot name one. */
  readonly fallbackDir: string | undefined;
  /** True where the surface raises no band (VS Code): the summary goes on the status line. */
  readonly statusLine: boolean;
}

interface Kept {
  readonly run: Run;
  /** An exit-0 run whose result_path is unset, absent or empty. */
  readonly missing: boolean;
}

interface Tail {
  readonly path?: string;
  readonly size?: number;
  readonly lines: readonly string[];
}

const timeOf = (value: string | null): number | undefined => {
  if (value === null) return undefined;
  const ms = Date.parse(value);
  return Number.isNaN(ms) ? undefined : ms;
};

export function duration(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${String(seconds % 60).padStart(2, "0")}s`;
  return `${Math.floor(minutes / 60)}h${String(minutes % 60).padStart(2, "0")}m`;
}

const clock = (value: string | null): string => {
  const ms = timeOf(value);
  return ms === undefined ? "?" : `${new Date(ms).toISOString().slice(11, 19)} UTC`;
};

const basename = (path: string | null): string =>
  path === null ? "?" : (path.replace(/[\\/]+$/, "").split(/[\\/]/).pop() ?? path);

const plain = (line: string): string => line.replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, " ");

const lastLine = (text: string): string => text.trim().split("\n").pop() ?? "";

const BAND_ORDER: readonly Verdict[] = ["running", "failed", "lost", "killed", "exited"];

export class Runs {
  private host: Host | undefined;
  private binding: Binding = { sessionId: "", fallbackDir: undefined, statusLine: false };
  private bornAt = 0;
  private now = 0;
  private timer: { cancel(): void } | undefined;
  private lastPoll = Number.NEGATIVE_INFINITY;
  private lastListing = Number.NEGATIVE_INFINITY;
  private busy = false;
  private dir: string | undefined;
  /** Why `cx runs ls` gave no directory, when the fallback is in use. */
  private dirProblem: string | undefined;
  private listProblem: string | undefined;
  private livenessProblem: string | undefined;
  private readonly seen = new Map<string, number>();
  private readonly kept = new Map<string, Kept>();
  private readonly liveness = new Map<string, Verdict>();
  private readonly unsessioned = new Set<string>();
  private sessioned = false;
  private readonly observedRunning = new Set<string>();
  private readonly settled = new Set<string>();
  private readonly lostSince = new Map<string, number>();
  private readonly expanded = new Set<string>();
  private readonly tails = new Map<string, Tail>();
  private paneOpen = false;
  private refreshing = false;
  private fillNotice: string | undefined;
  private drawnSignature = "";
  private shownStatus: string | undefined;

  async bind(host: Host, binding: Binding): Promise<void> {
    this.host = host;
    this.binding = binding;
    this.bornAt = await host.now();
    this.now = this.bornAt;
  }

  async start(): Promise<void> {
    const host = this.host;
    if (host === undefined) return;
    this.timer?.cancel();
    await this.listing();
    await this.poll(true);
    this.timer = host.every(TICK_MS, () => void this.tick());
  }

  stop(): void {
    this.timer?.cancel();
    this.timer = undefined;
    if (this.shownStatus !== undefined) this.host?.status(undefined);
    this.shownStatus = undefined;
  }

  private async tick(): Promise<void> {
    const host = this.host;
    if (host === undefined || this.busy) return;
    this.busy = true;
    try {
      this.now = await host.now();
      if (this.anyRunning() && this.now - this.lastListing >= LIVENESS_MS) await this.listing();
      if (this.now - this.lastPoll >= (this.paneOpen ? POLL_OPEN_MS : POLL_MS)) await this.poll(false);
      else this.refreshSurfaces();
    } finally {
      this.busy = false;
    }
  }

  private anyRunning(): boolean {
    return [...this.kept.values()].some((kept) => this.verdict(kept) === "running");
  }

  /**
   * `cx runs ls --session <id> --json`: the records directory, and the liveness verdict of
   * every run this session started. With no listing the fallback directory is used and a
   * `running` record stays unchecked, said so in the pane.
   */
  private async listing(): Promise<void> {
    const host = this.host;
    if (host === undefined) return;
    this.lastListing = await host.now();
    const argv = listingArgv(this.binding.sessionId);
    let problem: string;
    try {
      const result = await host.run(argv, LISTING_TIMEOUT_MS);
      if (result.exitCode !== 0) {
        const detail = lastLine(result.stderr);
        problem = `\`cx runs ls\` exited ${result.exitCode}${detail === "" ? "" : `: ${detail}`}`;
      } else {
        const listing = parseListing(result.stdout);
        if (typeof listing !== "string") {
          this.dir = listing.records_dir;
          this.dirProblem = undefined;
          this.livenessProblem = undefined;
          this.liveness.clear();
          for (const row of listing.runs) {
            this.liveness.set(row.run_id, row.verdict);
            if (!this.kept.has(row.run_id)) {
              await this.keep({ ...row, claude_session_id: this.binding.sessionId });
            }
          }
          return;
        }
        problem = listing;
      }
    } catch (error) {
      problem = `\`cx runs ls\` did not run: ${String(error)}`;
    }
    this.livenessProblem = problem;
    if (this.dir === undefined || this.dirProblem !== undefined) {
      this.dir = this.binding.fallbackDir;
      this.dirProblem = problem;
    }
  }

  /** Lists the records directory and reads each record whose mtime moved since this session began. */
  private async poll(first: boolean): Promise<void> {
    const host = this.host;
    if (host === undefined) return;
    this.now = await host.now();
    this.lastPoll = this.now;
    const dir = this.dir;
    const why = this.dirProblem === undefined ? "" : `${this.dirProblem}, and `;
    if (dir === undefined) {
      this.listProblem = `${why}no default records directory: neither HOME nor a state home is set`;
      this.refreshSurfaces();
      return;
    }
    let entries: readonly Entry[];
    try {
      entries = await host.list(dir);
    } catch (error) {
      this.listProblem = `${why}${dir} could not be listed: ${String(error)}`;
      this.refreshSurfaces();
      return;
    }
    this.listProblem = undefined;
    const records = entries.filter((entry) => entry.kind === "file" && RECORD_NAME.test(entry.name));
    const sample = first
      ? new Set([...records].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, SAMPLE).map((entry) => entry.name))
      : new Set<string>();
    for (const entry of records) {
      if (this.seen.get(entry.name) === entry.mtimeMs) continue;
      if (entry.mtimeMs < this.bornAt && !sample.has(entry.name)) continue;
      this.seen.set(entry.name, entry.mtimeMs);
      const run = parseRecord(await host.read(`${dir}/${entry.name}`).catch(() => ""));
      if (run === undefined) continue;
      if (run.claude_session_id === null) {
        this.unsessioned.add(run.run_id);
        continue;
      }
      this.sessioned = true;
      if (run.claude_session_id === this.binding.sessionId) await this.keep(run);
    }
    await this.refreshTails();
    this.refreshSurfaces();
  }

  private async keep(run: Run): Promise<void> {
    const host = this.host;
    if (host === undefined) return;
    const exited = recordVerdict(run) === "exited";
    const size = exited && run.result_path !== null ? await host.size(run.result_path) : undefined;
    this.kept.set(run.run_id, { run, missing: exited && !(size !== undefined && size > 0) });
  }

  private verdict(kept: Kept): Verdict {
    const run = kept.run;
    if (run.state !== "running") return recordVerdict(run);
    return this.liveness.get(run.run_id) ?? "running";
  }

  /** This session's runs, newest first. */
  private mine(): Kept[] {
    return [...this.kept.values()].sort(
      (a, b) =>
        String(b.run.started_at).localeCompare(String(a.run.started_at)) || b.run.run_id.localeCompare(a.run.run_id),
    );
  }

  /** One toast per run that reached a terminal verdict while this session watched it. */
  private raiseToasts(): void {
    const host = this.host;
    if (host === undefined) return;
    for (const kept of this.kept.values()) {
      const id = kept.run.run_id;
      const verdict = this.verdict(kept);
      if (verdict === "running") {
        this.observedRunning.add(id);
        continue;
      }
      if (verdict === "lost" && !this.lostSince.has(id)) this.lostSince.set(id, this.now);
      if (this.settled.has(id)) continue;
      this.settled.add(id);
      const ended = timeOf(kept.run.ended_at);
      const fresh = this.observedRunning.has(id) || (verdict !== "lost" && ended !== undefined && ended >= this.bornAt);
      if (!fresh) continue;
      const what = `cx ${kept.run.role} run ${id}`;
      const detail =
        verdict === "lost"
          ? ` lost: ${LOST_TEXT}`
          : verdict === "failed"
            ? ` failed (exit ${kept.run.exit_status ?? "?"})`
            : ` ${verdict}${kept.missing ? ", result missing" : ""}`;
      host.toast(`${what}${detail}`);
    }
  }

  private endOf(kept: Kept): number | undefined {
    return timeOf(kept.run.ended_at) ?? this.lostSince.get(kept.run.run_id);
  }

  private bandText(): string | undefined {
    const counts = new Map<Verdict, number>();
    for (const kept of this.kept.values()) {
      const verdict = this.verdict(kept);
      const end = this.endOf(kept);
      if (verdict !== "running" && (end === undefined || this.now - end > RECENT_MS)) continue;
      counts.set(verdict, (counts.get(verdict) ?? 0) + 1);
    }
    const parts = BAND_ORDER.filter((verdict) => counts.has(verdict)).map((verdict) => `${counts.get(verdict)} ${verdict}`);
    return parts.length === 0 ? undefined : `cx ${parts.join(" · ")}`;
  }

  band(): BandModel | undefined {
    const text = this.bandText();
    return text === undefined ? undefined : { text, onPress: () => void this.toggle() };
  }

  private row(kept: Kept): RowModel {
    const run = kept.run;
    const id = run.run_id;
    const verdict = this.verdict(kept);
    const started = timeOf(run.started_at);
    const ended = timeOf(run.ended_at);
    const runtime =
      verdict === "running"
        ? started === undefined ? "?" : duration(this.now - started)
        : verdict === "lost" || started === undefined || ended === undefined
          ? `started ${clock(run.started_at)}`
          : duration(ended - started);
    const model = [run.model ?? "default model", run.effort].filter(Boolean).join(" ");
    const state = verdict === "exited" && kept.missing ? "exited · result missing" : verdict;
    const lines = [`run ${id} in ${basename(run.cwd)}`];
    if (verdict === "lost") lines.push(LOST_TEXT);
    else if (verdict !== "running") {
      lines.push(`exit ${run.exit_status ?? "?"}, ended ${clock(run.ended_at)}${run.reason === null ? "" : `, ${run.reason}`}`);
    }
    if (run.result_path !== null) lines.push(`result: ${run.result_path}`);
    else if (verdict === "running" && run.raw_stream !== null) lines.push(`stream: ${run.raw_stream}`);
    const actions: RowModel["actions"][number][] = [];
    if (this.tailPath(kept) !== undefined) {
      actions.push({
        key: `output:${id}`,
        label: this.expanded.has(id) ? "hide output" : "output",
        onPress: () => void this.toggleOutput(id),
      });
    }
    if (run.result_path !== null) {
      const path = run.result_path;
      actions.push({ key: `path:${id}`, label: "path", onPress: () => void this.fill(path) });
    }
    if (verdict === "running") {
      actions.push({ key: `stop:${id}`, label: "stop", onPress: () => void this.fill(stopCommand(id)) });
    }
    const tail = this.expanded.has(id) ? this.tails.get(id) : undefined;
    return {
      key: id,
      head: `${run.role} · ${model} · ${state} · ${runtime}`,
      verdict,
      lines,
      actions,
      ...(tail === undefined ? {} : { output: tail.lines }),
    };
  }

  private notices(): string[] {
    const notices: string[] = [];
    if (this.listProblem !== undefined) notices.push(`${UNAVAILABLE}: ${this.listProblem}`);
    else if (this.livenessProblem !== undefined && this.anyRunning()) {
      notices.push(`liveness not checked, so a running run may be lost: ${this.livenessProblem}`);
    }
    if (this.fillNotice !== undefined) notices.push(this.fillNotice);
    return notices;
  }

  private empty(): string | undefined {
    if (this.kept.size > 0 || this.listProblem !== undefined) return undefined;
    if (this.unsessioned.size > 0 && !this.sessioned && this.livenessProblem !== undefined) {
      return `${this.unsessioned.size} cx runs on this host carry no session id; update cx`;
    }
    return "no cx runs started by this session yet";
  }

  pane(): PaneModel {
    const empty = this.empty();
    return {
      notices: this.notices(),
      rows: this.listProblem === undefined ? this.mine().map((kept) => this.row(kept)) : [],
      ...(empty === undefined ? {} : { empty }),
      refreshing: this.refreshing,
      onRefresh: () => void this.refresh(),
    };
  }

  private refreshSurfaces(): void {
    const host = this.host;
    if (host === undefined) return;
    this.raiseToasts();
    const band = this.bandText();
    const pane = this.pane();
    const signature = JSON.stringify([
      band,
      pane.notices,
      pane.empty,
      pane.rows.map((row) => [row.head, row.lines, row.actions.map((action) => action.label), row.output]),
      this.paneOpen,
      this.refreshing,
    ]);
    if (signature !== this.drawnSignature) {
      this.drawnSignature = signature;
      host.invalidate();
    }
    if (!this.binding.statusLine || band === this.shownStatus) return;
    this.shownStatus = band;
    host.status(band);
  }

  private tailPath(kept: Kept): string | undefined {
    const run = kept.run;
    if (run.state === "running" && run.raw_stream !== null) return run.raw_stream;
    return run.result_path ?? undefined;
  }

  private async loadTail(id: string): Promise<void> {
    const host = this.host;
    const kept = this.kept.get(id);
    if (host === undefined || kept === undefined) return;
    const path = this.tailPath(kept);
    if (path === undefined) {
      this.tails.set(id, { lines: ["no result file recorded"] });
      return;
    }
    const size = await host.size(path);
    const held = this.tails.get(id);
    if (held !== undefined && held.path === path && held.size === size) return;
    if (size === undefined) {
      this.tails.set(id, { path, lines: [`${path} could not be read`] });
      return;
    }
    const offset = Math.max(0, size - TAIL_BYTES);
    let body: string;
    try {
      body = await host.read(path, offset, size - offset);
    } catch (error) {
      this.tails.set(id, { path, size, lines: [`${path} could not be read: ${String(error)}`] });
      return;
    }
    const lines = body.split(/\r?\n/);
    if (offset > 0) lines.shift();
    if (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
    this.tails.set(id, { path, size, lines: (lines.length === 0 ? ["(empty)"] : lines.slice(-TAIL_LINES)).map(plain) });
  }

  private async refreshTails(): Promise<void> {
    for (const id of this.expanded) await this.loadTail(id);
  }

  async toggleOutput(id: string): Promise<void> {
    if (this.expanded.has(id)) {
      this.expanded.delete(id);
    } else {
      this.expanded.add(id);
      await this.loadTail(id);
    }
    this.refreshSurfaces();
  }

  private async fill(text: string): Promise<void> {
    const host = this.host;
    if (host === undefined) return;
    const taken = await host.fill(text).catch(() => false);
    this.fillNotice = taken ? undefined : `the prompt box did not take \`${text}\`; enter it manually`;
    this.refreshSurfaces();
  }

  /** `[refresh]` and pane open: liveness from `cx runs ls`, then the directory read again. */
  async refresh(): Promise<void> {
    if (this.host === undefined || this.refreshing) return;
    this.refreshing = true;
    this.refreshSurfaces();
    try {
      await this.listing();
      await this.poll(false);
    } finally {
      this.refreshing = false;
      this.refreshSurfaces();
    }
  }

  async toggle(): Promise<void> {
    const host = this.host;
    if (host === undefined) return;
    if (this.paneOpen) {
      await this.closePane();
      return;
    }
    this.paneOpen = true;
    await host.openPane();
    await this.refresh();
  }

  async closePane(): Promise<void> {
    this.paneOpen = false;
    await this.host?.closePane();
    this.refreshSurfaces();
  }

  /** The person closed the pane from the engine's mark or a key. */
  closed(): void {
    this.paneOpen = false;
    this.refreshSurfaces();
  }
}
