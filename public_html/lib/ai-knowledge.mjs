import { getBoard } from "./boards.mjs";

const HDL_SOURCE = "docs/research/browser-build-and-delivery.md";
const BOARD_SOURCE = "web/lib/boards.mjs";
const stageBySkill = { change: "edit", consult: "edit", explain: "synthesis", review: "review",
  testbench: "simulation", formal: "formal", teach: "review", grade: "verification" };
const stageByTool = { ghdl: "synthesis", yosys: "synthesis", nextpnr: "placement", pack: "placement",
  simulation: "simulation", formal: "formal" };

export function aiStage(skill, logs) {
  if (skill !== "explain") return stageBySkill[skill] ?? "edit";
  const stages = new Set(logs.map(({ tool }) => stageByTool[tool]).filter(Boolean));
  return stages.size === 1 ? [...stages][0] : "diagnostics";
}

export function aiKnowledge(project, stage) {
  const board = getBoard(project?.board?.id);
  const languages = project?.languages ?? [];
  const facts = [{ id: "pins", source: HDL_SOURCE,
    text: "ピンと極性は対象基板の資料で確認し、IDE のボード画面で設定する。.cst は生成される。" }];
  if (board && ["edit", "diagnostics", "synthesis", "placement"].includes(stage)) {
    facts.push({ id: "gowin-devices", source: BOARD_SOURCE, family: board.nextpnrFamily,
      nextpnrDevice: board.nextpnrDevice, apiculaDevice: board.packDevice });
    if (board.synthNoLutram) facts.push({ id: "gowin-lutram", source: BOARD_SOURCE, yosysOption: "-nolutram" });
  }
  if (languages.includes("VHDL") && ["edit", "review", "diagnostics", "synthesis", "placement", "formal"].includes(stage)) {
    facts.push({ id: "vhdl-synthesis", source: HDL_SOURCE,
      text: "合成で使う VHDL 標準は 2008（既定）と 2019。GHDL の出力を Yosys に渡す。選択中の標準は設定資料で確認する。" });
  }
  if (["simulation", "verification"].includes(stage)) facts.push({ id: "simulation", source: "web/lib/iverilog-host.mjs",
    text: "ブラウザーのシミュレーションは Icarus Verilog と Verilog-2005 を使用する。VHDL は対象外。" });
  if (["formal", "verification"].includes(stage)) facts.push({ id: "formal", source: "docs/research/formal-capabilities.md",
    text: "bmc と prove は assert、cover は到達性を扱う。assume は前提。実行していない結果は断定できない。" });
  return facts;
}
