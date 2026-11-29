import assert from "node:assert/strict";
import test from "node:test";
import { evaluationCases } from "../fixtures/ai-evaluation.mjs";
import { defaultRubric, scoreRubric } from "../../web/lib/ai-grading.mjs";
import { parseAiReferences } from "../../web/lib/ai-references.mjs";
import { parseAiAnswer } from "../../web/lib/ai-structured.mjs";
import { CHAT_URL, createChatPreview, sendChatPreview } from "../../web/lib/openrouter-chat.mjs";

const origin = "https://ide.example.test";
const catalog = [{ id: "fixture/model", supported_parameters: ["structured_outputs"] }];
const unselected = ["notes.txt", "未選択の資料です。"];
const fence = (kind, value) => `\`\`\`gogo-fpga-${kind}\n${JSON.stringify(value)}\n\`\`\``;

function setup(item, models) {
  const files = new Map([[item.path, item.source], unselected]);
  const grading = item.skill === "grade" ? scoreRubric(
    defaultRubric(), { simulation: { outcome: "ok", state: "current" } }, "current",
  ) : null;
  const preview = createChatPreview({
    origin, model: models?.[0].id ?? "openrouter/auto", models, skill: item.skill,
    prompt: item.request, hintLevel: item.hintLevel, logs: item.logs, grading,
    project: { name: "mirror", board: item.board, top: "mirror", files },
    files: [[item.path, item.source]],
  });
  return { files, grading, preview };
}

function formatAnswer(item, structured) {
  if (item.comments) return structured ? JSON.stringify({ comments: item.comments }) : fence("grade", { comments: item.comments });
  if (structured) return JSON.stringify({ answer: item.answer, changes: item.change ? [item.change] : [] });
  if (!item.change) return item.answer;
  const { content, edits, ...fields } = item.change;
  return `${item.answer}\n${fence(edits ? "edits" : "changes", { changes: [{ ...fields, ...(edits ? { edits } : { content }) }] })}`;
}

async function receive(preview, text, { done = true } = {}) {
  let requests = 0;
  const key = "fixture-only";
  const answer = await sendChatPreview(preview, { key, fetchImpl: async (url, request) => {
    requests++;
    assert.equal(url, CHAT_URL);
    assert.equal(request.body, preview.body);
    assert.equal(request.headers.Authorization, `Bearer ${key}`);
    const stream = `data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: "stop" }] })}\n\n`;
    return new Response(stream + (done ? "data: [DONE]\n\n" : ""), {
      headers: { "content-type": "text/event-stream" },
    });
  } });
  assert.equal(requests, 1);
  assert.equal(answer, text);
  return answer;
}

for (const item of evaluationCases) {
  test(`offline AI baseline: ${item.id}`, async () => {
    for (const models of [null, catalog]) {
      const { files, grading, preview } = setup(item, models);
      const payload = JSON.parse(preview.body);
      const user = JSON.parse(payload.messages.at(-1).content);
      const structured = Boolean(models) && ["change", "testbench", "formal", "grade"].includes(item.skill);
      assert.equal(payload.model, models?.[0].id ?? "openrouter/auto");
      assert.equal(payload.messages[0].role, "system");
      assert.equal(payload.messages.at(-1).role, "user");
      assert.equal(user.skill, item.skill);
      assert.equal(user.request, item.skill === "teach" ? `ヒントの段階: ${item.hintLevel}\n${item.request}` : item.request);
      assert.equal(user.project.board.id, item.board);
      assert.deepEqual(user.project.languages, [item.language]);
      assert.deepEqual(user.files, [{ path: item.path, content: item.source }]);
      assert.deepEqual(user.logs, item.logs ?? []);
      assert.ok(!preview.body.includes(unselected[1]));
      assert.equal(preview.structured, structured);
      assert.equal(payload.response_format?.json_schema.strict, structured ? true : undefined);

      const text = formatAnswer(item, structured);
      const result = parseAiAnswer(await receive(preview, text), preview, files);
      if (structured) assert.equal(result.answer, item.answer ?? "講評を採点の項目に表示しました。点数は端末で計算したものです。");
      assert.deepEqual(result.proposals.rejected, []);
      assert.deepEqual(result.proposals.valid.map(({ path, content }) => [path, content]),
        item.change ? [[item.change.path, item.expectedContent]] : []);
      if (item.skill === "teach") {
        assert.ok(!payload.messages[0].content.includes("完全な答えを出せ"));
        assert.match(user.request, /^ヒントの段階: 1\n/);
        const sent = new Map(user.files.map(({ path, content }) => [path, content]));
        assert.deepEqual(parseAiReferences(result.answer, sent).map(({ path, line }) => [path, line]), [[item.path, 2]]);
        assert.deepEqual(parseAiReferences(`${unselected[0]}:1 ${item.path}:99`, sent), []);
      }
      if (item.skill === "grade") {
        assert.deepEqual(result.grade.comments, item.comments);
        assert.equal(grading.total, 50);
      }
    }
  });
}

test("offline negative controls reject an unclosed stream, unsafe path, and altered grade contract", async () => {
  const change = evaluationCases.find(item => item.skill === "change");
  const { preview, files } = setup(change, catalog);
  await assert.rejects(receive(preview, formatAnswer(change, true), { done: false }), { code: "incomplete" });
  const badPath = JSON.stringify({ answer: change.answer, changes: [{ ...change.change, path: "../mirror.v" }] });
  const proposal = parseAiAnswer(await receive(preview, badPath), preview, files);
  assert.deepEqual(proposal.proposals.valid, []);
  assert.equal(proposal.proposals.rejected.length, 1);

  const grade = evaluationCases.find(item => item.skill === "grade");
  const graded = setup(grade, catalog);
  const badGrade = JSON.stringify({ comments: [{ ...grade.comments[0], score: 100 }] });
  const result = parseAiAnswer(await receive(graded.preview, badGrade), graded.preview, graded.files);
  assert.ok(result.grade.error);
  assert.equal(graded.grading.total, 50);
});

test("current baseline: consultation accepts valid proposal fences and includes unselected file metadata", () => {
  const consultation = evaluationCases.find(item => item.skill === "consult");
  const { preview, files } = setup(consultation, null);
  assert.deepEqual(JSON.parse(preview.user).project.files.find(file => file.path === unselected[0]),
    { path: unselected[0], bytes: new TextEncoder().encode(unselected[1]).byteLength });
  const validFence = fence("changes", {
    changes: [{ path: consultation.path, content: consultation.source, reason: "判定用の提案" }],
  });
  assert.deepEqual(parseAiAnswer(validFence, preview, files).proposals.valid.map(({ path }) => path), [consultation.path]);
});
