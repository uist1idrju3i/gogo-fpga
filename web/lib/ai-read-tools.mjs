import { validatePath } from "./project.mjs";
import { PROPOSAL_LIMITS } from "./ai-proposals.mjs";

export const READ_TOOL_LIMITS = Object.freeze({ calls: 4, rounds: 3, get bytes() { return PROPOSAL_LIMITS.perFile; } });
export const TOOL_REFUSAL = "利用者がこの読み取り結果の送信を拒否しました。";
export const READ_TOOLS = Object.freeze([
  { name: "list_files", description: "プロジェクトのパスとバイト数だけを一覧にします。内容は含めません。", properties: {} },
  { name: "read_file", description: "プロジェクト内のテキストを読みます。結果は利用者が確認し、送信を許可した場合だけ返ります。", properties: { path: { type: "string" } } },
]);
export const isReadTool = (name) => READ_TOOLS.some(tool => tool.name === name);
const exactKeys = (value, keys) => value !== null && typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key));

export function capToolResult(text) {
  const bytes = new TextEncoder().encode(text);
  if (bytes.length <= READ_TOOL_LIMITS.bytes) return text;
  const note = "\n（容量の上限に達したため、残りを省略しました。）";
  let end = READ_TOOL_LIMITS.bytes - new TextEncoder().encode(note).length;
  while ((bytes[end] & 0xc0) === 0x80) end--;
  return new TextDecoder().decode(bytes.slice(0, end)) + note;
}

export function readToolFile(argumentText, files, textFiles) {
  let args;
  try { args = JSON.parse(argumentText); } catch { return null; }
  if (!exactKeys(args, ["path"]) || !validatePath(args.path).ok || !files.has(args.path)) return null;
  return { path: args.path, content: textFiles.get(args.path) };
}

export function readToolResult(name, argumentText, files, textFiles) {
  let args;
  try { args = JSON.parse(argumentText); } catch { return "引数の JSON が不正なため読み取りません。"; }
  if (name === "list_files") {
    if (!exactKeys(args, [])) return "引数のキーが不正なため一覧を返しません。";
    return capToolResult(JSON.stringify([...files].map(([path, value]) => ({ path, bytes: typeof value === "string" ? new TextEncoder().encode(value).length : value.byteLength })), null, 2));
  }
  if (!isReadTool(name)) return "未知のツールのため読み取りを拒否しました。";
  const file = readToolFile(argumentText, files, textFiles);
  if (!file) return "プロジェクトにある正確な相対パスだけを指定してください。";
  const { content } = file;
  return content === undefined ? "バイナリーまたは選択できないファイルの読み取りは拒否しました。" : capToolResult(content);
}

export function captureToolWorkspace({ projectId, files }) {
  return { projectId, files: new Map([...files].map(([path, value]) => [path, typeof value === "string" ? value : value.slice()])) };
}
export function sameToolWorkspace(captured, current) {
  return Boolean(captured && current) && captured.projectId === current.projectId && captured.files.size === current.files.size && [...captured.files].every(([path, value]) => {
    const next = current.files.get(path);
    return typeof value === "string" ? next === value : next instanceof Uint8Array && value.length === next.length && value.every((byte, i) => byte === next[i]);
  });
}
