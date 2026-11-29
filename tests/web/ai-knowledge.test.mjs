import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import test from "node:test";
import { BOARDS } from "../../web/lib/boards.mjs";
import { createChatPreview } from "../../web/lib/openrouter-chat.mjs";

const preview = (extra) => createChatPreview({ model: "openrouter/auto", prompt: "説明", origin: "https://example.test", ...extra });
test("public facts follow board definitions without sending private settings", () => {
  for (const board of BOARDS) {
    for (const vhdlStandard of ["2008", "2019"]) {
      const project = { board: board.id, vhdlStandard, files: new Map([["src/local.vhd", "vhdl"], ["src/local.v", "verilog"]]) };
      const { body, user } = preview({ skill: "explain", project, logs: [{ tool: "nextpnr", text: "配置配線" }] });
      const { stage, facts, project: context } = JSON.parse(user);
      assert.equal(stage, "placement");
      assert.deepEqual(context.languages, ["Verilog", "VHDL"]);
      assert.equal(context.settings, undefined);
      assert.doesNotMatch(body, /src\/local\.v/);
      assert.deepEqual(facts.find(({ id }) => id === "gowin-devices"), { id: "gowin-devices", source: "web/lib/boards.mjs",
        family: board.nextpnrFamily, nextpnrDevice: board.nextpnrDevice, apiculaDevice: board.packDevice });
      assert.equal(facts.find(({ id }) => id === "gowin-lutram")?.yosysOption, board.synthNoLutram ? "-nolutram" : undefined);
      assert.ok(facts.some(({ id }) => id === "vhdl-synthesis"));
      assert.ok(facts.every(({ source }) => existsSync(new URL(`../../${source}`, import.meta.url))));
      assert.equal(JSON.parse(preview({ project, includeSettings: true }).user).project.settings.vhdlStandard, vhdlStandard);
    }
  }
});

test("unknown boards and a simulation request do not receive board-specific synthesis advice", () => {
  for (const skill of ["consult", "testbench"]) {
    const project = { board: skill === "consult" ? "unknown" : "tangnano4k", files: new Map() };
    const { facts } = JSON.parse(preview({ skill, project }).user);
    assert.ok(!facts.some(({ id }) => id.startsWith("gowin-") || id === "vhdl-synthesis"));
    assert.equal(facts.some(({ id }) => id === "simulation"), skill === "testbench");
  }
});
