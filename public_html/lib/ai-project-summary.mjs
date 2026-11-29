import { getBoard } from "./boards.mjs";

export function summarizeProject(project, { fileList = false, settings = false } = {}) {
  if (!project) return null;
  const board = getBoard(project.board);
  const entries = [...(project.files ?? [])];
  const languages = [];
  if (entries.some(([path]) => /\.(v|vh)$/i.test(path))) languages.push("Verilog");
  if (entries.some(([path]) => /\.vhdl?$/i.test(path))) languages.push("VHDL");
  return { board: board ? { id: board.id, label: board.label } : null, languages,
    ...(fileList ? { files: entries.map(([path, content]) => ({ path,
      bytes: typeof content === "string" ? new TextEncoder().encode(content).byteLength : content.byteLength })) } : {}),
    ...(settings ? { settings: { name: project.name, top: project.top,
      ...(languages.includes("VHDL") ? { vhdlStandard: project.vhdlStandard ?? "2008" } : {}),
      ...(project.simulation ? { simulation: { top: project.simulation.top } } : {}),
      ...(project.formal ? { formal: { top: project.formal.top, mode: project.formal.mode } } : {}),
    } } : {}) };
}
