import type { On } from "claude-code";

import { defaultRecordsDir } from "./contract.js";
import { drawBand, drawPane } from "./draw.js";
import { type Host, Runs } from "./runs.js";

export const PLUGIN_NAME = "codex-runs";
export const COMMAND_NAME = "codex-runs";
export const PANE_ID = "codex-runs";
export const PANE_TITLE = "cx runs";
export const COMMAND_FAILED_TEXT = "codex-runs: /codex-runs could not run";

/**
 * The codex-runs mod: the cx runs this session started, read from the run records cx writes.
 * A band row while one runs or ended in the last 10 minutes, a pane with one row per run, a
 * toast per terminal verdict, and the status line where no band is drawn.
 *
 * It only reads and draws. Its one process call is `cx runs ls`, for the records directory and
 * the liveness verdict; `[stop]` fills the prompt with `/codex runs stop <run id>` and never
 * submits it. Every `$` call sits in this file; the rest gets a Host of plain closures.
 */
export function register(on: On) {
  const runs = new Runs();

  on("session.start", async ($, e, next) => {
    const host: Host = {
      now: () => $.clock.now(),
      every: (ms, fn) => $.clock.every(ms, fn),
      list: (dir) => $.fs.list(dir),
      read: (path, offset, length) =>
        (offset === undefined ? $.fs.read(path) : $.fs.read(path, { offset, length })).then((text) =>
          typeof text === "string" ? text : "",
        ),
      size: (path) =>
        $.fs
          .stat(path)
          .then((stat) => (stat.kind === "file" ? stat.size : undefined))
          .catch(() => undefined),
      run: (argv, timeoutMs) => $.process.run(argv, { timeoutMs }),
      invalidate: () => $.ui.invalidate("ui.render"),
      toast: (text) => $.ui.toast(text),
      status: (text) => $.ui.status(text),
      openPane: () =>
        $.ui.open({ id: PANE_ID, title: PANE_TITLE, focus: true, closeOnEscape: true }).then(() => undefined),
      closePane: () => $.ui.close({ id: PANE_ID }),
      fill: (text) => $.prompt.fill({ text, mode: "insert" }).then((filled) => filled.isFilled),
    };
    await $.command.register({
      name: COMMAND_NAME,
      description: "Open or close the pane of cx runs this session started",
      immediate: true,
    });
    const platform = await $.session
      .info()
      .then((info) => info.platform)
      .catch(() => undefined);
    await runs.bind(host, {
      sessionId: await $.session.id(),
      fallbackDir: defaultRecordsDir(platform, {
        home: await $.env.get("HOME"),
        stateHome: await $.env.get("XDG_STATE_HOME"),
        localAppData: await $.env.get("LOCALAPPDATA"),
      }),
      statusLine: e.surface === "vscode",
    });
    if (e.isInteractive) await runs.start().catch(() => undefined);

    return next(e);
  });

  on("session.end", (_$, e, next) => {
    runs.stop();

    return next(e);
  });

  on("command.run", { command: COMMAND_NAME }, async () => {
    await runs.toggle();

    return {};
  }).catch(() => ({ text: COMMAND_FAILED_TEXT }));

  on("ui.close", { id: PANE_ID }, async (_$, e, next) => {
    const result = await next(e);
    if (result.deny === undefined) runs.closed();

    return result;
  }).catch((_$, e, next) => next(e));

  on("ui.render", { component: "AbovePrompt" }, async ($, e, next) => {
    if (e.props.hasSurvey) return next(e);
    const model = runs.band();
    if (model === undefined || (e.props.maxRows ?? 10) < 1) return next(e);
    const { Box, Text, Button } = await $.ui.resolve(e);

    return Box({
      flexDirection: "column",
      children: [drawBand({ Box, Text, Button }, model, e.props.bodyColumns), await next(e)],
    });
  });

  on("ui.render", { component: "Pane" }, async ($, e, next) => {
    if (e.requestId !== PANE_ID) return next(e);
    const { Box, Text, Button } = await $.ui.resolve(e);

    return drawPane({ Box, Text, Button }, runs.pane(), Math.max(20, e.props.bodyColumns - 1));
  });
}
