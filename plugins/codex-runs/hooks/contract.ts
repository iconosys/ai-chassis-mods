export const RECORD_SCHEMA = "cx-run/v2";
export const LISTING_SCHEMA = "cx-runs/v1";
/** A record file is `<cx pid>-<suffix>.json`, as cx names it. */
export const RECORD_NAME = /^[0-9]+-[A-Za-z0-9]+\.json$/;

export type Verdict = "running" | "exited" | "failed" | "killed" | "lost";
export const TERMINAL: readonly Verdict[] = ["exited", "failed", "killed", "lost"];

/** The fields of a cx run record (or of one `cx-runs/v1` listing row) the mod draws. */
export interface Run {
  readonly run_id: string;
  readonly role: string;
  readonly model: string | null;
  readonly effort: string | null;
  readonly cwd: string | null;
  readonly started_at: string | null;
  readonly ended_at: string | null;
  readonly state: string;
  readonly exit_status: number | null;
  readonly reason: string | null;
  readonly result_path: string | null;
  readonly raw_stream: string | null;
  readonly claude_session_id: string | null;
}

export interface Listing {
  readonly records_dir: string;
  readonly runs: readonly (Run & { readonly verdict: Verdict })[];
}

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const text = (value: unknown): string | null => (typeof value === "string" && value !== "" ? value : null);

const VERDICTS: readonly Verdict[] = ["running", ...TERMINAL];

function runOf(value: unknown): Run | undefined {
  if (!isObject(value) || typeof value.run_id !== "string" || typeof value.state !== "string") return undefined;
  return {
    run_id: value.run_id,
    role: text(value.role) ?? "?",
    model: text(value.model),
    effort: text(value.effort),
    cwd: text(value.cwd),
    started_at: text(value.started_at),
    ended_at: text(value.ended_at),
    state: value.state,
    exit_status: typeof value.exit_status === "number" ? value.exit_status : null,
    reason: text(value.reason),
    result_path: text(value.result_path),
    raw_stream: text(value.raw_stream),
    claude_session_id: text(value.claude_session_id),
  };
}

/**
 * One run record file read as a run, or undefined for a file that is not one. A record
 * older than `cx-run/v2` still parses: it is how the mod counts runs that carry no session id.
 */
export function parseRecord(body: string): Run | undefined {
  try {
    return runOf(JSON.parse(body));
  } catch {
    return undefined;
  }
}

/** `cx runs ls --json` output read as a listing, or the reason it cannot be. */
export function parseListing(body: string): Listing | string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return "cx runs ls printed no JSON";
  }
  if (!isObject(parsed) || parsed.schema !== LISTING_SCHEMA) {
    return `cx runs ls printed no ${LISTING_SCHEMA} listing`;
  }
  if (typeof parsed.records_dir !== "string" || parsed.records_dir === "" || !Array.isArray(parsed.runs)) {
    return `the ${LISTING_SCHEMA} listing has no records_dir or runs`;
  }
  const runs: (Run & { verdict: Verdict })[] = [];
  for (const row of parsed.runs) {
    const run = runOf(row);
    const verdict = isObject(row) ? row.verdict : undefined;
    if (run !== undefined && VERDICTS.includes(verdict as Verdict)) runs.push({ ...run, verdict: verdict as Verdict });
  }
  return { records_dir: parsed.records_dir, runs };
}

/** What the record says, read without a liveness check: `running` stays a claim. */
export function recordVerdict(run: Run): Verdict {
  if (run.state === "running") return "running";
  if (run.state === "killed") return "killed";
  return run.exit_status === 0 ? "exited" : "failed";
}

/**
 * Where cx keeps its run records when `cx runs ls` cannot say: `<state root>/ai-harness/
 * agent-sessions/cx-runs`, the state root being `%LOCALAPPDATA%` on Windows and
 * `$XDG_STATE_HOME`, else `~/.local/state`, elsewhere.
 */
export function defaultRecordsDir(
  platform: string | undefined,
  env: { readonly home?: string; readonly stateHome?: string; readonly localAppData?: string },
): string | undefined {
  const set = (value: string | undefined) => (value !== undefined && value !== "" ? value : undefined);
  const home = set(env.home);
  const root =
    platform === "windows"
      ? (set(env.localAppData) ?? (home === undefined ? undefined : `${home}/AppData/Local`))
      : (set(env.stateHome) ?? (home === undefined ? undefined : `${home}/.local/state`));
  return root === undefined ? undefined : `${root.replace(/[\\/]$/, "")}/ai-harness/agent-sessions/cx-runs`;
}
