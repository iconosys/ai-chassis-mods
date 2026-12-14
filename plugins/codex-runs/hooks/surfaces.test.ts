import { describe, expect } from "claude-code/testing";

import { PANE_ID } from "./register.js";
import noSession from "./tests/fixtures/no-session.json.js";
import running from "./tests/fixtures/running.json.js";
import { keyed, textOf } from "./tests/tree.js";
import {
  band,
  COMMAND,
  closeFromHost,
  HOME,
  hostClosePlugin,
  pane,
  RECORDS,
  result,
  START_MS,
  started,
  test,
} from "./tests/world.js";

const ID = running.run_id;
const at = (ms: number) => new Date(ms).toISOString().replace(".000Z", "+00:00");
const paneText = async ($: Parameters<typeof pane>[0]) => textOf(await (await pane($)).drawn());

describe("when the records cannot be read", () => {
  test("AC-5: given no records directory, when the pane draws, then it says the records are unavailable and why, never no cx runs", async ($, on) => {
    await started($, on, { recordsDir: false });

    const text = await paneText($);

    expect(text).toContain(`cx run records unavailable: ${RECORDS} could not be listed: `);
    expect(text).not.toContain("no cx runs");
    expect(keyed(await (await band($)).drawn(), "codex-runs-band")).toBeUndefined();
  });

  test("AC-6: given an older cx whose records carry no session id, when the pane draws, then it says to update cx, never no cx runs", async ($, on) => {
    await started($, on, {
      records: [noSession, { ...noSession, run_id: "3001-Old222" }],
      cx: () => result(2, "", "cx: unknown role 'runs'"),
    });

    const text = await paneText($);

    expect(text).toContain("2 cx runs on this host carry no session id; update cx");
    expect(text).not.toContain("no cx runs");
  });

  test("AC-6: given a current cx and only records from before it, when the pane draws, then it does not ask to update cx", async ($, on) => {
    await started($, on, { records: [noSession] });

    const text = await paneText($);

    expect(text).toContain("no cx runs started by this session yet");
    expect(text).not.toContain("update cx");
  });

  test("AC-P3: given cx is not on PATH, when the session starts, then the mod reads the default records path and says liveness is unchecked", async ($, on) => {
    const w = await started($, on, { records: [running], cx: "absent" });

    const tree = await (await pane($)).drawn();

    expect(w.runs).toEqual([`cx runs ls --session ${running.claude_session_id} --json`]);
    expect(textOf(keyed(tree, `run:${ID}`))).toContain("· running ·");
    expect(textOf(tree)).toContain("liveness not checked, so a running run may be lost: `cx runs ls` did not run: ");
  });

  test("AC-P3: given cx is not on PATH and the default path is absent, then the pane says unavailable with both reasons, never no cx runs", async ($, on) => {
    await started($, on, { cx: "absent", recordsDir: false });

    const text = await paneText($);

    expect(text).toContain("cx run records unavailable: `cx runs ls` did not run: ");
    expect(text).toContain(`, and ${RECORDS} could not be listed: `);
    expect(text).not.toContain("no cx runs");
  });

  test("AC-P3: given an older cx without the runs subcommand on Windows, then the default path is under LOCALAPPDATA", async ($, on) => {
    await started($, on, {
      cx: () => result(2, "", "cx: unknown role 'runs'"),
      platform: "windows",
      env: { HOME: "C:/Profiles/me", LOCALAPPDATA: "C:/Profiles/me/AppData/Local" },
    });

    const text = await paneText($);

    expect(text).toContain(
      "cx run records unavailable: `cx runs ls` exited 2: cx: unknown role 'runs', and C:/Profiles/me/AppData/Local/ai-harness/agent-sessions/cx-runs could not be listed",
    );
  });

  test("AC-P3: given neither HOME nor a state home and no cx, then the pane names that no default path exists", async ($, on) => {
    await started($, on, { cx: "absent", env: {} });

    expect(await paneText($)).toContain("no default records directory: neither HOME nor a state home is set");
  });
});

describe("acting on a run", () => {
  test("AC-7: given a running run, when [stop] is pressed, then the prompt holds the stop command and nothing is submitted", async ($, on) => {
    const w = await started($, on, { records: [running], alive: [ID] });
    const ui = await pane($);

    await ui.press({ key: `stop:${ID}` });

    expect(w.fills).toEqual([{ text: `/codex runs stop ${ID}`, mode: "insert" }]);
    expect(w.submits).toEqual([]);
    expect(w.runs).toEqual([`cx runs ls --session ${running.claude_session_id} --json`]);
  });

  test("AC-7: given the prompt box refuses the stop command, then the pane says to enter it manually", async ($, on) => {
    await started($, on, { records: [running], alive: [ID], fillTaken: false });
    const ui = await pane($);

    await ui.press({ key: `stop:${ID}` });

    expect(textOf(await ui.drawn())).toContain(`the prompt box did not take \`/codex runs stop ${ID}\`; enter it manually`);
  });

  test("given an exited run with a result, when [path] is pressed, then the prompt holds the result path", async ($, on) => {
    const out = "/work/myproject/out/review.md";
    const w = await started($, on, {
      records: [{ ...running, state: "exited", exit_status: 0, ended_at: at(START_MS - 5_000), result_path: out }],
      files: { [out]: "done\n" },
    });
    const ui = await pane($);
    expect(keyed(await ui.drawn(), `stop:${ID}`)).toBeUndefined();

    await ui.press({ key: `path:${ID}` });

    expect(w.fills).toEqual([{ text: out, mode: "insert" }]);
  });
});

describe("the band, the pane command and toasts", () => {
  test("given a running run, when the band is pressed, then the pane opens, and Escape's close lets the band reopen it", { plugins: [hostClosePlugin] }, async ($, on) => {
    const w = await started($, on, { records: [running], alive: [ID] });
    const row = await band($);
    expect(textOf(keyed(await row.drawn(), "codex-runs-band"))).toContain("cx 1 running");

    await row.press({ key: "codex-runs-band:open" });
    await closeFromHost($, PANE_ID);
    await row.press({ key: "codex-runs-band:open" });

    expect(w.opened).toEqual([PANE_ID, PANE_ID]);
    expect(w.closed).toEqual([PANE_ID]);
  });

  test("given a run that ended, when 10 minutes pass, then the band leaves", async ($, on) => {
    const w = await started($, on, { records: [running], alive: [ID] });
    await w.clock.advance(1_000);
    w.alive.delete(ID);
    w.put({ ...running, state: "exited", exit_status: 1, ended_at: at(START_MS + 1_000) });
    await w.clock.advance(5_000);
    const row = await band($);
    expect(textOf(keyed(await row.drawn(), "codex-runs-band"))).toContain("cx 1 failed");

    await w.clock.advance(10 * 60_000);

    expect(keyed(await row.drawn(), "codex-runs-band")).toBeUndefined();
  });

  test("given a run this session watched, when it ends, then one toast names its verdict", async ($, on) => {
    const w = await started($, on, { records: [running], alive: [ID] });
    await w.clock.advance(1_000);
    w.alive.delete(ID);
    w.put({ ...running, state: "exited", exit_status: 1, ended_at: at(START_MS + 1_000) });

    await w.clock.advance(12_000);

    expect(w.toasts).toEqual([`cx review run ${ID} failed (exit 1)`]);
  });

  test("given a run that ended before the session began, then no toast is raised", async ($, on) => {
    const w = await started($, on, {
      records: [{ ...running, state: "exited", exit_status: 0, ended_at: at(START_MS - 60_000) }],
    });

    await w.clock.advance(6_000);

    expect(w.toasts).toEqual([]);
  });

  test("given VS Code, when a run is running, then the status line carries the band text", async ($, on) => {
    const w = await started($, on, { records: [running], alive: [ID] }, "vscode");

    expect(w.statuses).toEqual(["cx 1 running"]);
  });

  test("given the pane is closed, when /codex-runs runs twice, then it opens then closes the pane", async ($, on) => {
    const w = await started($, on, { records: [running], alive: [ID], env: { HOME } });

    await $.command.run(COMMAND);
    await $.command.run(COMMAND);

    expect(w.opened).toEqual([PANE_ID]);
    expect(w.closed).toEqual([PANE_ID]);
  });
});
