import type { RenderElement } from "claude-code";

import type { Verdict } from "./contract.js";

export const BAND_KEY = "codex-runs-band";
export const PANE_KEY = "codex-runs-pane";
export const REFRESH_KEY = "codex-runs-refresh";
export const rowKey = (runId: string): string => `run:${runId}`;

// biome-ignore lint/suspicious/noExplicitAny: the engine's element constructors take any props
export type Ctor = (props: any) => any;

export interface Ui {
  readonly Box: Ctor;
  readonly Text: Ctor;
  readonly Button: Ctor;
}

export interface BandModel {
  /** `cx 2 running · 1 failed · 1 lost`. */
  readonly text: string;
  readonly onPress: () => void;
}

export interface Action {
  readonly key: string;
  readonly label: string;
  readonly onPress: () => void;
}

export interface RowModel {
  readonly key: string;
  /** `<role> · <model effort> · <verdict> · <runtime>`. */
  readonly head: string;
  readonly verdict: Verdict;
  readonly lines: readonly string[];
  readonly actions: readonly Action[];
  /** The tail of the result, or of the live stream, when `[output]` is open. */
  readonly output?: readonly string[];
}

export interface PaneModel {
  readonly notices: readonly string[];
  readonly rows: readonly RowModel[];
  /** What the pane says when it lists no run. */
  readonly empty?: string;
  readonly refreshing: boolean;
  readonly onRefresh: () => void;
}

const COLOR: Partial<Record<Verdict, string>> = { failed: "error", lost: "warning", killed: "warning" };

const cut = (text: string, cells: number): string => {
  const chars = [...text];
  return chars.length <= cells ? text : `${chars.slice(0, Math.max(0, cells - 3)).join("")}...`;
};

const button = (ui: Ui, action: Action) =>
  ui.Button({ key: action.key, label: `[${action.label}]`, onPress: action.onPress, plain: true, hover: { inverse: true } });

/** The one band row, a button that opens the pane, cut to the band's width. */
export function drawBand(ui: Ui, model: BandModel, columns: number): RenderElement {
  return ui.Box({
    key: BAND_KEY,
    flexDirection: "row",
    width: columns,
    children: [button(ui, { key: `${BAND_KEY}:open`, label: cut(model.text, Math.max(1, columns - 2)), onPress: model.onPress })],
  });
}

function drawRow(ui: Ui, row: RowModel, columns: number): RenderElement {
  const color = COLOR[row.verdict];
  return ui.Box({
    key: rowKey(row.key),
    flexDirection: "column",
    children: [
      ui.Text({ bold: true, ...(color === undefined ? {} : { color }), wrap: "truncate-end", children: row.head }),
      ...row.lines.map((line) => ui.Text({ dimColor: true, wrap: "truncate-end", children: `  ${line}` })),
      ...(row.actions.length === 0
        ? []
        : [ui.Box({ key: `actions:${row.key}`, flexDirection: "row", columnGap: 1, paddingLeft: 2, children: row.actions.map((action) => button(ui, action)) })]),
      ...(row.output === undefined
        ? []
        : [
            ui.Box({
              key: `tail:${row.key}`,
              flexDirection: "column",
              paddingLeft: 4,
              width: columns,
              children: row.output.map((line) => ui.Text({ wrap: "wrap", children: line === "" ? " " : line })),
            }),
          ]),
    ],
  });
}

export function drawPane(ui: Ui, model: PaneModel, columns: number): RenderElement {
  return ui.Box({
    key: PANE_KEY,
    flexDirection: "column",
    width: columns,
    children: [
      ui.Box({
        key: "codex-runs-head",
        flexDirection: "row",
        columnGap: 1,
        children: [
          ui.Text({ bold: true, children: "cx runs of this session" }),
          button(ui, { key: REFRESH_KEY, label: model.refreshing ? "refreshing" : "refresh", onPress: model.onRefresh }),
        ],
      }),
      ...model.notices.map((notice) => ui.Text({ color: "warning", children: notice })),
      ...(model.empty === undefined ? [] : [ui.Text({ dimColor: true, children: model.empty })]),
      ...model.rows.map((row) => drawRow(ui, row, columns)),
    ],
  });
}
