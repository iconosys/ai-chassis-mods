import { describe, expect } from "claude-code/testing";

import { LOST_TEXT } from "./runs.js";
import listingLost from "./tests/fixtures/listing-lost.json.js";
import noSession from "./tests/fixtures/no-session.json.js";
import otherSession from "./tests/fixtures/other-session.json.js";
import running from "./tests/fixtures/running.json.js";
import { keyed, textOf } from "./tests/tree.js";
import { pane, result, START_MS, started, test } from "./tests/world.js";

const ID = running.run_id;
const at = (ms: number) => new Date(ms).toISOString().replace(".000Z", "+00:00");
const rowText = async (ui: Awaited<ReturnType<typeof pane>>, id = ID) => textOf(keyed(await ui.drawn(), `run:${id}`));

describe("listing this session's runs", () => {
  test("AC-1: given no record yet, when cx writes this session's record, then the pane lists it within 5 s with its launch facts", async ($, on) => {
    const w = await started($, on);
    const ui = await pane($);
    expect(textOf(await ui.drawn())).toContain("no cx runs started by this session yet");

    await w.clock.advance(1_000);
    const id = "4300-Ef34Gh";
    w.alive.add(id);
    w.put({ ...running, run_id: id, started_at: at(START_MS + 1_000) });
    await w.clock.advance(5_000);

    const row = await rowText(ui, id);
    expect(row).toContain("review · gpt-5.5 high · running · 5s");
    expect(row).toContain(`run ${id} in myproject`);
    expect(textOf(await ui.drawn())).not.toContain("no cx runs");
  });

  test("AC-2: given a running run, when 5 s pass, then its elapsed runtime has moved on", async ($, on) => {
    const w = await started($, on, { records: [running], alive: [ID] });
    const ui = await pane($);
    expect(await rowText(ui)).toContain("running · 30s");

    await w.clock.advance(5_000);

    expect(await rowText(ui)).toContain("running · 35s");
  });

  for (const [name, change, verdict, detail] of [
    ["exits 0", { state: "exited", exit_status: 0 }, "exited", "exit 0, ended 14:30:02 UTC"],
    ["exits 1", { state: "exited", exit_status: 1 }, "failed", "exit 1, ended 14:30:02 UTC"],
    ["is killed", { state: "killed", exit_status: 143, reason: "supervisor_signal_15" }, "killed", "exit 143, ended 14:30:02 UTC, supervisor_signal_15"],
  ] as const) {
    test(`AC-3: given a running run, when cx ${name}, then within 5 s the row shows ${verdict}, its exit, end time and result path`, async ($, on) => {
      const out = "/work/myproject/out/review.md";
      const w = await started($, on, { records: [running], alive: [ID] });
      await w.clock.advance(2_000);
      w.write(out, "the review\n");
      w.alive.delete(ID);
      w.put({ ...running, ...change, ended_at: at(START_MS + 2_000), result_path: out });

      await w.clock.advance(5_000);

      const row = await rowText(await pane($));
      expect(row).toContain(`review · gpt-5.5 high · ${verdict} · 32s`);
      expect(row).toContain(detail);
      expect(row).toContain(`result: ${out}`);
      expect(row).not.toContain("[stop]");
    });
  }

  test("AC-3: given an exited run, when [output] is pressed, then it shows the last 200 lines of the result as text", async ($, on) => {
    const out = "/work/myproject/out/review.md";
    const lines = Array.from({ length: 250 }, (_, i) => `line ${String(i + 1).padStart(3, "0")}`);
    const w = await started($, on, {
      records: [{ ...running, state: "exited", exit_status: 0, ended_at: at(START_MS - 5_000), result_path: out }],
      files: { [out]: `${lines.join("\n")}\n` },
    });
    const ui = await pane($);

    await ui.press({ key: `output:${ID}` });

    const output = textOf(keyed(await ui.drawn(), `tail:${ID}`));
    expect(output).toContain("line 051");
    expect(output).toContain("line 250");
    expect(output).not.toContain("line 050");
    expect(w.reads).toContain(out);
    await ui.press({ key: `output:${ID}` });
    expect(keyed(await ui.drawn(), `tail:${ID}`)).toBeUndefined();
  });

  test("AC-3: given a running run, when [output] is pressed, then it shows the live stream's tail", async ($, on) => {
    await started($, on, { records: [running], alive: [ID], files: { [running.raw_stream]: '{"type":"turn"}\n' } });
    const ui = await pane($);

    await ui.press({ key: `output:${ID}` });

    expect(textOf(keyed(await ui.drawn(), `tail:${ID}`))).toContain('{"type":"turn"}');
  });

  test("AC-4: given a record that says running, when cx runs ls finds neither process, then the row shows lost and never running", async ($, on) => {
    await started($, on, { records: [running], cx: () => result(0, JSON.stringify(listingLost)) });

    const row = await rowText(await pane($));

    expect(row).toContain("review · gpt-5.5 high · lost");
    expect(row).toContain(LOST_TEXT);
    expect(row).not.toContain("running");
    expect(row).not.toContain("[stop]");
  });

  test("AC-4: given a running run, when its wrapper dies, then the next liveness check turns the row lost", async ($, on) => {
    const w = await started($, on, { records: [running], alive: [ID] });
    await w.clock.advance(31_000);
    const ui = await pane($);
    expect(await rowText(ui)).toContain("· running ·");

    w.alive.delete(ID);
    await w.clock.advance(30_000);

    expect(await rowText(ui)).toContain(LOST_TEXT);
    expect(await rowText(ui)).not.toContain("running");
  });

  for (const [name, resultPath, files] of [
    ["unset", null, {}],
    ["absent", "/work/myproject/out/none.md", {}],
    ["empty", "/work/myproject/out/empty.md", { "/work/myproject/out/empty.md": "" }],
  ] as const) {
    test(`AC-8: given a run that exited 0, when its result_path is ${name}, then the row says result missing`, async ($, on) => {
      await started($, on, {
        records: [{ ...running, state: "exited", exit_status: 0, ended_at: at(START_MS - 5_000), result_path: resultPath }],
        files,
      });

      expect(await rowText(await pane($))).toContain("exited · result missing");
    });
  }

  test("AC-8: given a run that exited 0 with a written result, then the row does not say result missing", async ($, on) => {
    const out = "/work/myproject/out/review.md";
    await started($, on, {
      records: [{ ...running, state: "exited", exit_status: 0, ended_at: at(START_MS - 5_000), result_path: out }],
      files: { [out]: "done\n" },
    });

    expect(await rowText(await pane($))).not.toContain("result missing");
  });

  test("AC-9: given records of another session and with no session id, when the pane draws, then it lists only this session's run", async ($, on) => {
    const w = await started($, on, { records: [running, otherSession, noSession], alive: [ID] });
    w.put({ ...otherSession, run_id: "5100-Aa11Bb", started_at: at(START_MS) });
    await w.clock.advance(5_000);

    const text = textOf(await (await pane($)).drawn());

    expect(text).toContain(ID);
    expect(text).not.toContain(otherSession.run_id);
    expect(text).not.toContain("5100-Aa11Bb");
    expect(text).not.toContain(noSession.run_id);
  });
});
