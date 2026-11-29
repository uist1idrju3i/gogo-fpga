import { expect, test } from "@playwright/test";
import { prepareChat, previewAndSend, projectFile, proposalReply, slowChat } from "./ai-chat-helpers.mjs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import { MAX_MODELS_BYTES, MODELS_URL } from "../../web/lib/openrouter-models.mjs";
import { routeWorkerWithFakeUsb, stubPageUsb } from "./fake-usb-helpers.mjs";

const modelCatalog = { data: [
  { id: "example/paid", context_length: 32768, pricing: { prompt: "0.0000025", completion: "0.00001" }, supported_parameters: ["tools", "structured_outputs"] },
  { id: "example/tiny", context_length: 10, pricing: { prompt: "0", completion: "-1" }, supported_parameters: ["reasoning"] },
] };

async function toolChat(page, calls, final = "確認した結果の説明です。", introduction = "") {
  const requests = [];
  await page.route("https://openrouter.ai/api/v1/chat/completions", async route => {
    if (route.request().method() === "OPTIONS") return route.fulfill({ status: 204, headers: { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "*" } });
    requests.push(route.request());
    const event = choice => `data: ${JSON.stringify({ choices: [choice] })}\n\n`;
    const body = requests.length === 1 ? event({ delta: { content: introduction, tool_calls: calls.map((call, index) => ({ index, id: `read_${index}`, type: "function", function: { name: call.name, arguments: call.args.slice(0, 4) } })) } }) +
      event({ delta: { tool_calls: calls.map((call, index) => ({ index, function: { arguments: call.args.slice(4) } })) }, finish_reason: "tool_calls" }) : event({ delta: { content: final }, finish_reason: "stop" });
    await route.fulfill({ contentType: "text/event-stream", headers: { "Access-Control-Allow-Origin": "*" }, body: body + "data: [DONE]\n\n" });
  });
  await mockModels(page, { body: JSON.stringify({ data: modelCatalog.data.map(model => ({
    ...model, supported_parameters: model.supported_parameters.filter(parameter => parameter !== "structured_outputs"),
  })) }) }); await page.locator("#ai-models-fetch").click();
  await expect(page.locator("#ai-models-status")).toContainText("2件");
  await page.locator("#ai-model").fill("example/paid");
  await expect(page.locator("#ai-allow-tools")).not.toBeChecked();
  await page.locator("#ai-allow-tools").check();
  return requests;
}

test("continuation proposals cannot overwrite edits made while tools were pending", async ({ page }) => {
  await prepareChat(page);
  const original = await projectFile(page);
  await toolChat(page, [{ name: "list_files", args: '{}' }], proposalReply([{ path: "src/top.v", reason: "説明", content: original + "\n// proposed\n" }]));
  await page.locator("#ai-skill").selectOption("change");
  await previewAndSend(page);
  await page.locator(".cm-content").press("Control+Home"); await page.locator(".cm-content").pressSequentially("// keep my edit\n");
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  await page.locator("#ai-tools-reconfirm").click();
  await page.locator(".ai-tool-card").getByRole("button", { name: "この結果を返す" }).click();
  await page.locator("#ai-send").click(); await expect(page.locator(".ai-proposal")).toHaveCount(1);
  await page.locator(".ai-proposal").getByRole("button", { name: "この変更を適用", exact: true }).click(); await page.locator("#ai-apply-selected").click();
  await expect(page.locator("#ai-chat-error")).toBeVisible();
  expect(await projectFile(page)).toContain("// keep my edit");
});

test("mixed tool text stays visible and survives continuation and history", async ({ page }) => {
  await prepareChat(page);
  const intro = "入力は負論理として確認します。";
  const requests = await toolChat(page, [{ name: "list_files", args: '{}' }], "確認しました。", intro);
  await previewAndSend(page); await expect(page.locator("#ai-chat-response")).toHaveText(intro);
  await page.locator(".ai-tool-card").getByRole("button", { name: "この結果を返す" }).click();
  expect(JSON.parse(await page.locator("#ai-preview-body").inputValue()).messages.at(-2).content).toBe(intro);
  await page.locator("#ai-send").click(); await expect(page.locator("#ai-chat-response")).toContainText("確認しました。");
  await expect(page.locator("#ai-chat-response")).toContainText(intro);
  await expect(page.locator("#ai-history-messages")).toContainText(intro);
  expect(requests).toHaveLength(2);
});

test("teacher links approved tool-only files and clears links after edits", async ({ page }) => {
  await prepareChat(page);
  await toolChat(page, [{ name: "read_file", args: '{"path":"src/top_tb.v"}' }], "src/top_tb.v:4 を確認してください。");
  await page.locator("#ai-skill").selectOption("teach");
  await page.locator("#ai-context-picker summary").click();
  await expect(page.locator('#ai-context-files input[value="src/top_tb.v"]')).not.toBeChecked();
  await page.locator("#ai-context-picker summary").click();
  const first = await previewAndSend(page);
  expect(JSON.parse(JSON.parse(first).messages.at(-1).content).files.some(file => file.path === "src/top_tb.v")).toBe(false);
  await page.locator(".ai-tool-card").getByRole("button", { name: "この結果を返す" }).click();
  await page.locator("#ai-send").click();
  await page.getByRole("link", { name: "src/top_tb.v:4", exact: true }).click();
  await expect(page.locator(".cm-ai-hint-line")).toHaveText((await projectFile(page, "src/top_tb.v")).split("\n")[3]);
  await page.locator(".cm-content").pressSequentially(" ");
  await expect(page.locator(".ai-source-reference")).toHaveCount(0);
});

for (const board of ["tangnano1k", "tangnano4k", "tangnano9k", "tangnano20k"]) {
  test(`read-only tool confirmation and explicit second send for ${board}`, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1800 });
    await prepareChat(page);
    await page.locator("#new-project-button").click(); await page.locator("#new-project-name").fill(`tools-${board}`);
    await page.locator("#new-project-board").selectOption(board); await page.locator("#new-project-create").click();
    await expect(page.locator("#project-status")).toHaveText("保存しました。"); await page.locator("#right-tab-ai").click();
    const content = await projectFile(page);
    const requests = await toolChat(page, [{ name: "read_file", args: '{"path":"src/top.v"}' }], proposalReply([{ path: "src/top.v", reason: "確認した変更", content: content + "\n// checked\n" }]), "入力は負論理として確認します。");
    await page.locator("#ai-skill").selectOption("change");
    const first = await previewAndSend(page);
    expect(JSON.parse(first).tools).toHaveLength(2);
    await expect(page.locator(".ai-tool-card")).toContainText(content);
    expect(requests).toHaveLength(1); await expect(page.locator("#ai-preview")).toBeHidden();
    await page.locator("#ai-tool-review").scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-tools-${board}.png`) });
    await page.locator(".ai-tool-card").getByRole("button", { name: "この結果を返す" }).click();
    await expect(page.locator("#ai-preview")).toBeVisible(); expect(requests).toHaveLength(1);
    const next = await page.locator("#ai-preview-body").inputValue(), payload = JSON.parse(next);
    expect(payload.messages.at(-2).tool_calls[0].id).toBe("read_0");
    expect(payload.messages.at(-1)).toEqual({ role: "tool", tool_call_id: "read_0", content });
    await page.locator("#ai-send").click(); await expect(page.locator(".ai-proposal")).toHaveCount(1);
    expect(requests).toHaveLength(2); expect(requests[1].postData()).toBe(next);
    await expect(page.locator("#ai-chat-response")).toContainText("入力は負論理として確認します。");
    await page.locator("#ai-answer").scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-tools-fix-${board}.png`) });
    await page.locator("#ai-include-history").check();
    await page.locator("#ai-prompt").fill("続けて説明してください。"); await page.locator("#ai-preview-button").click();
    const later = JSON.parse(await page.locator("#ai-preview-body").inputValue());
    const compact = JSON.parse(later.messages.find(item => item.role === "tool").content);
    expect(compact.bytes).toBe(new TextEncoder().encode(content).length); expect(compact.sha256).toMatch(/^[a-f0-9]{64}$/);
  });
}

test("tool refusals and unknown tools never expose file contents", async ({ page }) => {
  await prepareChat(page);
  const requests = await toolChat(page, [{ name: "read_file", args: '{"path":"src/top.v"}' }, { name: "write_file", args: '{}' }]);
  await previewAndSend(page);
  await expect(page.locator(".ai-tool-card")).toHaveCount(2);
  await expect(page.locator(".ai-tool-card").nth(1)).toContainText("未知のツール");
  await page.locator(".ai-tool-card").first().getByRole("button", { name: "拒否する" }).click();
  const body = JSON.parse(await page.locator("#ai-preview-body").inputValue());
  expect(body.messages.filter(item => item.role === "tool")[0].content).toContain("拒否しました");
  expect(requests).toHaveLength(1);
  await page.locator("#ai-send").click(); await expect(page.locator("#ai-chat-response")).toHaveText("確認した結果の説明です。");
  expect(requests).toHaveLength(2);
});

test("source changes invalidate tool cards and require confirming recomputed results", async ({ page }) => {
  await prepareChat(page);
  const requests = await toolChat(page, [{ name: "read_file", args: '{"path":"src/top.v"}' }]);
  await previewAndSend(page);
  await page.locator(".cm-content").press("Control+Home"); await page.locator(".cm-content").pressSequentially("// changed\n");
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  await expect(page.locator("#ai-tool-note")).toContainText("ファイルが変わりました");
  await expect(page.locator(".ai-tool-card button").first()).toBeDisabled();
  await page.locator("#ai-tools-reconfirm").click();
  await expect(page.locator(".ai-tool-card")).toContainText("// changed"); expect(requests).toHaveLength(1);
  await page.locator(".ai-tool-card").getByRole("button", { name: "この結果を返す" }).click();
  await expect(page.locator("#ai-preview")).toBeVisible();
  expect(JSON.parse(await page.locator("#ai-preview-body").inputValue()).messages.at(-1).content).toContain("// changed");
  expect(requests).toHaveLength(1);
  await page.locator(".cm-content").pressSequentially("// changed again\n");
  await expect(page.locator("#ai-preview")).toBeHidden();
  await expect(page.locator("#ai-tools-reconfirm")).toBeVisible();
  expect(requests).toHaveLength(1);
});

for (const [index, board] of ["tangnano1k", "tangnano4k", "tangnano9k", "tangnano20k"].entries()) {
  test(`local grading and attached comments for ${board}`, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1800 });
    const structured = index % 2 === 0;
    const value = { comments: [{ id: "simulation", comment: "波形と期待値を見比べてください。" },
      { id: "design", comment: "AI の主張: 999点です。<img src=x onerror=alert(1)>" }] };
    const reply = structured ? JSON.stringify(value) : `\`\`\`gogo-fpga-grade\n${JSON.stringify(value)}\n\`\`\``;
    const requests = await prepareChat(page, { reply });
    await page.locator("#new-project-button").click();
    await page.locator("#new-project-name").fill(`grading-${board}`);
    await page.locator("#new-project-board").selectOption(board);
    await page.locator("#new-project-create").click();
    await expect(page.locator("#project-status")).toHaveText("保存しました。");
    await page.locator("#right-tab-ai").click();
    await expect(page.locator("#ai-grading-total")).toHaveText("合計: 0 / 100 点");
    await expect(page.locator('.ai-grade-criterion[data-id="simulation"]')).toContainText("未実行");
    await page.locator("#right-tab-verify").click();
    await page.locator("#simulation-button").click();
    await expect(page.locator("#simulation-status")).toHaveAttribute("data-outcome", "ok", { timeout: 120000 });
    await page.locator("#formal-button").click();
    await expect(page.locator("#formal-status")).toContainText("検証対象が見つかりません", { timeout: 120000 });
    await page.locator("#right-tab-ai").click();
    await expect(page.locator("#ai-grading-total")).toHaveText("合計: 50 / 100 点");
    await expect(page.locator('.ai-grade-criterion[data-id="formal"]')).toContainText("未実行");
    expect(requests).toHaveLength(0);
    if (structured) {
      await mockModels(page); await page.locator("#ai-models-fetch").click();
      await expect(page.locator("#ai-models-status")).toContainText("2件");
      await page.locator("#ai-model").fill("example/paid");
    }
    await page.locator("#ai-skill").selectOption("grade");
    const body = await previewAndSend(page, "検査結果への講評をください。");
    expect(requests[0].postData()).toBe(body);
    const payload = JSON.parse(body), user = JSON.parse(payload.messages.at(-1).content);
    expect(user.grading.rubric.version).toBe(1);
    expect(user.grading.criteria[0]).toMatchObject({ id: "simulation", status: "合格", score: 50 });
    expect(user.grading.criteria[1]).toMatchObject({ id: "formal", status: "未実行", score: 0 });
    expect(user.grading.total).toBe(50);
    if (structured) expect(payload.response_format.json_schema.name).toBe("gogo_fpga_grade");
    else expect(payload.response_format).toBeUndefined();
    await expect(page.locator(".ai-grade-comment")).toHaveCount(2);
    await expect(page.locator('.ai-grade-criterion[data-id="simulation"] .ai-grade-comment')).toHaveText(value.comments[0].comment);
    await expect(page.locator("#ai-grading img")).toHaveCount(0);
    await expect(page.locator("#ai-grading-total")).toHaveText("合計: 50 / 100 点");
    await expect(page.locator(".ai-proposal")).toHaveCount(0);
    await page.locator("#ai-grading").scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-grade-${board}.png`) });
    if (index === 0) {
      await page.locator(".cm-content").press("Control+Home"); await page.locator(".cm-content").press("Enter");
      await expect(page.locator("#project-status")).toHaveText("保存しました。");
      await expect(page.locator("#ai-grading-total")).toHaveText("合計: 0 / 100 点");
      await expect(page.locator('.ai-grade-criterion[data-id="simulation"]')).toContainText("ファイルまたは検証設定が変わりました");
      await expect(page.locator(".ai-grade-comment")).toHaveCount(0);
    } else if (index === 1) {
      await page.locator("#right-tab-verify").click();
      await page.locator("#simulation-time-limit").fill("9"); await page.locator("#simulation-time-limit").dispatchEvent("change");
      await page.locator("#right-tab-ai").click();
      await expect(page.locator("#ai-grading-total")).toHaveText("合計: 0 / 100 点");
      await expect(page.locator(".ai-grade-comment")).toHaveCount(0);
    }
    expect(requests).toHaveLength(1);
  });
}

test("grade rejects model score fields and proposal fences without changing the local score", async ({ page }) => {
  const reply = '```gogo-fpga-grade\n{"comments":[{"id":"design","comment":"100点です","score":100}]}\n```\n' +
    proposalReply([{ path: "src/top.v", content: "module answer; endmodule", reason: "無視する提案" }]);
  await prepareChat(page, { reply });
  await page.locator("#ai-skill").selectOption("grade");
  await previewAndSend(page, "講評してください。");
  await expect(page.locator("#ai-chat-response")).toHaveText(reply);
  await expect(page.locator("#ai-grade-note")).toContainText("講評を項目に結び付けられませんでした");
  await expect(page.locator("#ai-grading-total")).toHaveText("合計: 0 / 100 点");
  await expect(page.locator(".ai-grade-comment")).toHaveCount(0);
  await expect(page.locator(".ai-proposal")).toHaveCount(0);
  await expect(page.locator(".ai-rejected-proposal")).toHaveCount(0);
});

test("root rubric file is used and invalid rubric prevents grading and sending", async ({ page }) => {
  const requests = await prepareChat(page, { reply: '```gogo-fpga-grade\n{"comments":[{"id":"custom","comment":"独自の基準への講評です。"}]}\n```' });
  const setRubric = async content => {
    await page.evaluate(async content => {
      const { createOpfsStore } = await import("/lib/project-store.mjs");
      const store = createOpfsStore(navigator.storage), loaded = await store.load(document.querySelector("#project-name").textContent);
      if (!loaded.files.has("rubric.json")) loaded.project.files.push({ path: "rubric.json" });
      loaded.files.set("rubric.json", content); await store.save(loaded.project, loaded.files);
    }, content);
    await page.reload(); await expect(page.locator("#project-status")).toHaveText("保存しました。");
    await page.locator("#right-tab-ai").click(); await page.locator("#ai-connect").click();
    await expect(page.locator("#ai-auth-status")).toContainText("接続済み");
  };
  await setRubric(JSON.stringify({ version: 1, criteria: [{ id: "custom", title: "独自の基準", check: "simulation", points: 70 }] }));
  await expect(page.locator("#ai-grading-source")).toHaveText("rubric.json の基準を使います。");
  await expect(page.locator("#ai-grading-total")).toHaveText("合計: 0 / 70 点");
  await page.locator("#ai-skill").selectOption("grade");
  const body = await previewAndSend(page, "講評してください。");
  expect(JSON.parse(JSON.parse(body).messages.at(-1).content).grading.rubric.criteria[0].id).toBe("custom");
  await expect(page.locator('.ai-grade-criterion[data-id="custom"] .ai-grade-comment')).toHaveText("独自の基準への講評です。");
  await setRubric('{"version":1,"criteria":[],"score":100}');
  await expect(page.locator("#ai-grading-error")).toContainText("採点できません");
  await expect(page.locator("#ai-grading-total")).toBeEmpty();
  await page.locator("#ai-skill").selectOption("grade"); await page.locator("#ai-prompt").fill("講評してください。");
  await page.locator("#ai-preview-button").click();
  await expect(page.locator("#ai-chat-error")).toContainText("rubric.json");
  await expect(page.locator("#ai-preview")).toBeHidden();
  expect(requests).toHaveLength(1);
});

for (const board of ["tangnano1k", "tangnano4k", "tangnano9k", "tangnano20k"]) {
  test(`teacher hint level and editor annotations for ${board}`, async ({ page }) => {
    await page.setViewportSize({ width: 1600, height: 1400 });
    const requests = await prepareChat(page, { reply: "ヒント2: src/top.v:3 の信号と src/top_tb.v:4 の入力を見比べてください。\n不明な場所: src/missing.v:1、範囲外: src/top.v:99999。\n<img src=x onerror=alert(1)>" });
    await page.locator("#new-project-button").click();
    await page.locator("#new-project-name").fill(`teacher-${board}`);
    await page.locator("#new-project-board").selectOption(board);
    await page.locator("#new-project-create").click();
    await expect(page.locator("#project-status")).toHaveText("保存しました。");
    await page.locator("#right-tab-ai").click();
    await mockModels(page);
    await page.locator("#ai-models-fetch").click();
    await expect(page.locator("#ai-models-status")).toContainText("2件");
    await page.locator("#ai-model").fill("example/paid");
    await page.locator("#ai-skill").selectOption("teach");
    await expect(page.locator("#ai-hint-level")).toHaveValue("1");
    await page.locator("#ai-context-picker summary").click();
    await page.locator('#ai-context-files input[value="src/top.v"]').check();
    await page.locator('#ai-context-files input[value="src/top_tb.v"]').check();
    await page.locator("#ai-context-picker summary").click();
    await page.locator("#ai-prompt").fill("回路を自分で直すためのヒントをください。");
    await page.locator("#ai-preview-button").click();
    const initial = JSON.parse(await page.locator("#ai-preview-body").inputValue());
    expect(JSON.parse(initial.messages.at(-1).content).hintLevel).toBe(1);
    await page.locator("#ai-preview-cancel").click();
    await page.locator("#ai-hint-level").selectOption("2");
    const body = await previewAndSend(page, "回路を自分で直すためのヒントをください。");
    expect(requests[0].postData()).toBe(body);
    expect(JSON.parse(JSON.parse(body).messages.at(-1).content).hintLevel).toBe(2);
    expect(JSON.parse(body).response_format).toBeUndefined();
    expect(JSON.parse(body).provider).toBeUndefined();
    await expect(page.locator(".ai-source-reference")).toHaveCount(2);
    await expect(page.locator("#ai-chat-response img")).toHaveCount(0);
    await expect(page.locator("#ai-chat-response")).toContainText("<img src=x onerror=alert(1)>");
    await expect(page.locator(".ai-proposal")).toHaveCount(0);
    const testbench = await projectFile(page, "src/top_tb.v");
    await page.getByRole("link", { name: "src/top_tb.v:4", exact: true }).click();
    await expect(page.locator('#editor-tabs [role="tab"][aria-selected="true"]')).toContainText("top_tb.v");
    await expect(page.locator(".cm-ai-hint-line")).toHaveText(testbench.split("\n")[3]);
    await expect(page.locator(".cm-ai-hint-line")).toHaveCSS("background-color", "rgb(255, 243, 196)");
    await expect.poll(() => page.locator(".cm-content").evaluate(element => {
      const node = element.ownerDocument.getSelection()?.anchorNode;
      return (node?.nodeType === Node.ELEMENT_NODE ? node : node?.parentElement)?.closest(".cm-line")?.textContent;
    })).toBe(testbench.split("\n")[3]);
    await page.evaluate(() => window.scrollTo(0, 0));
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-teacher-${board}.png`), fullPage: true });
    await page.locator("#ai-dismiss-annotations").click();
    await expect(page.locator(".cm-ai-hint-line")).toHaveCount(0);
    await expect(page.locator(".ai-source-reference")).toHaveCount(0);
    expect(requests).toHaveLength(1);
  });
}

test("teacher ignores proposal fences and clears annotations on send, edits and project switch", async ({ page }) => {
  await slowChat(page);
  const reply = "src/top.v:3 と、送信していない src/top_tb.v:4 を調べてください。\n" +
    proposalReply([{ path: "src/top.v", content: "module answer; endmodule", reason: "無視する提案" }]) +
    '\n```gogo-fpga-edits\n{"changes":[{"path":"src/top.v","edits":[{"search":"module top","replace":"module answer"}]}]}\n```';
  const requests = await prepareChat(page, { reply });
  await page.locator("#ai-skill").selectOption("teach");
  await page.locator("#ai-hint-level").selectOption("3");
  await page.locator("#ai-context-picker summary").click();
  await page.locator('#ai-context-files input[value="src/top.v"]').check();
  const original = await projectFile(page);
  await previewAndSend(page, "段階3のヒントをください。");
  await expect(page.locator(".ai-source-reference")).toHaveCount(1);
  await expect(page.locator(".ai-proposal")).toHaveCount(0);
  await expect(page.locator(".ai-rejected-proposal")).toHaveCount(0);
  await expect(page.locator("#ai-apply-selected")).toBeHidden();
  expect(await projectFile(page)).toBe(original);
  await page.locator("#ai-prompt").fill("もう一度ヒントをください。");
  await page.locator("#ai-preview-button").click();
  await expect(page.locator(".cm-ai-hint-line")).toHaveCount(1);
  await page.locator("#ai-send").click();
  await expect(page.locator("#ai-chat")).toHaveAttribute("data-state", "streaming");
  await expect(page.locator(".cm-ai-hint-line")).toHaveCount(0);
  await expect(page.locator("#ai-dismiss-annotations")).toBeHidden();
  await expect(page.locator(".ai-source-reference")).toHaveCount(1);
  await page.locator(".ai-source-reference").click();
  await page.locator(".cm-content").press("Control+Home");
  await page.locator(".cm-content").press("Enter");
  await expect(page.locator(".cm-ai-hint-line")).toHaveCount(0);
  await expect(page.locator(".ai-source-reference")).toHaveCount(0);
  await expect(page.locator("#ai-dismiss-annotations")).toBeHidden();
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  await previewAndSend(page, "今の内容を見てください。");
  await expect(page.locator(".ai-source-reference")).toHaveCount(1);
  await page.locator("#new-project-button").click();
  await page.locator("#new-project-name").fill("teacher-other");
  await page.locator("#new-project-create").click();
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  await expect(page.locator(".cm-ai-hint-line")).toHaveCount(0);
  await expect(page.locator(".ai-source-reference")).toHaveCount(0);
  expect(requests).toHaveLength(3);
});

async function applyLocalProposal(page, changes = [{ path: "src/ai_check.v", content: "module ai_check; endmodule\n", reason: "検査用" }]) {
  const requests = await prepareChat(page, { reply: proposalReply(changes) });
  return requests;
}

async function acceptLocalProposal(page) {
  await page.locator("#ai-skill").selectOption("change");
  await previewAndSend(page, "変更を提案してください。");
  await page.locator(".ai-proposal button").filter({ hasText: "この変更を適用" }).click();
  await page.locator("#ai-apply-selected").click();
  await expect(page.locator(".ai-proposal")).toHaveCount(0);
  await expect(page.locator("#ai-local-verify")).toBeVisible();
}

for (const board of ["tangnano1k", "tangnano4k", "tangnano9k", "tangnano20k"]) {
  test(`local verification after apply for ${board}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1100 });
    const requests = await applyLocalProposal(page);
    await page.locator("#new-project-button").click();
    await page.locator("#new-project-name").fill(`local-${board}`);
    await page.locator("#new-project-board").selectOption(board);
    await page.locator("#new-project-create").click();
    await expect(page.locator("#project-status")).toHaveText("保存しました。");
    await page.locator("#right-tab-ai").click();
    await acceptLocalProposal(page);
    await expect(page.locator("#ai-verify-simulation")).toBeVisible();
    await expect(page.locator("#ai-verify-formal")).toBeVisible();
    await page.locator("#ai-local-verify").evaluate(element => element.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-verify-${board}.png`) });
    if (board === "tangnano1k") {
      const sent = [];
      page.on("request", request => { if (new URL(request.url()).hostname === "openrouter.ai") sent.push(request.url()); });
      await page.locator("#ai-verify-build").click();
      await expect(page.locator("#synthesis-stage")).toHaveText("ビルド完了", { timeout: 120000 });
      await expect(page.locator("#bottom-tab-log")).toHaveAttribute("aria-selected", "true");
      expect(sent).toEqual([]);
      await page.locator("#right-tab-ai").click();
      await page.locator("#ai-undo").click();
      await expect(page.locator("#ai-local-verify")).toBeHidden();
      await expect(page.locator("#ai-undo")).toBeHidden();
    } else if (board === "tangnano4k") {
      await page.locator("#ai-preview-button").click();
      await expect(page.locator("#ai-local-verify")).toBeHidden();
    } else if (board === "tangnano9k") {
      await page.locator("#ai-clear").click();
      await expect(page.locator("#ai-local-verify")).toBeHidden();
    } else {
      await page.locator("#project-select").selectOption("blink");
      await expect(page.locator("#project-name")).toHaveText("blink");
      await expect(page.locator("#ai-local-verify")).toBeHidden();
    }
    expect(requests).toHaveLength(1);
  });
}

test("local simulation cannot be stopped by the AI verification action", async ({ page }) => {
  await page.addInitScript(() => {
    const NativeWorker = Worker;
    window.aiSimulationStops = 0;
    window.Worker = class extends NativeWorker {
      constructor(url, options) { super(url, options); this.aiSimulation = String(url).includes("sim-worker"); }
      terminate() { if (this.aiSimulation) window.aiSimulationStops++; return super.terminate(); }
    };
  });
  const requests = await applyLocalProposal(page, [{ path: "src/top_tb.v", content: "module top_tb; reg clk=0; always #1 clk=~clk; initial begin $dumpfile(\"wave.vcd\"); $dumpvars(0,top_tb); end endmodule\n", reason: "停止の検査" }]);
  await acceptLocalProposal(page);
  await page.locator("#ai-verify-simulation").click();
  await expect(page.locator("#simulation-status")).toHaveAttribute("data-outcome", "running");
  await page.locator("#right-tab-ai").click();
  await expect(page.locator("#ai-verify-build")).toBeDisabled();
  await expect(page.locator("#ai-verify-simulation")).toBeDisabled();
  await expect(page.locator("#ai-verify-formal")).toBeDisabled();
  const stops = await page.evaluate(() => window.aiSimulationStops);
  await page.evaluate(() => {
    document.querySelector("#ai-verify-simulation").dispatchEvent(new MouseEvent("click"));
    document.dispatchEvent(new CustomEvent("toolchain:ai-verify", { detail: { kind: "simulation" } }));
  });
  expect(await page.evaluate(() => window.aiSimulationStops)).toBe(stops);
  await expect(page.locator("#simulation-status")).toHaveAttribute("data-outcome", "running");
  await page.locator("#right-tab-verify").click();
  await page.locator("#simulation-button").click();
  await expect(page.locator("#simulation-status")).toHaveAttribute("data-outcome", "stopped");
  expect(requests).toHaveLength(1);
});

test("failed verification preselects its log without sending", async ({ page }) => {
  const requests = await applyLocalProposal(page, [{ path: "src/top_tb.v", content: "module top_tb; initial begin #10; $finish; end endmodule\n", reason: "波形なしの検査" }]);
  await acceptLocalProposal(page);
  await page.locator("#ai-verify-simulation").click();
  await expect(page.locator("#simulation-status")).toHaveAttribute("data-outcome", "failed");
  await page.locator("#ai-explain-simulation").click();
  await expect(page.locator('#ai-context-logs input[value="simulation"]')).toBeChecked();
  await expect(page.locator("#ai-skill")).toHaveValue("explain");
  await page.locator("#ai-preview-button").click();
  let user = JSON.parse(JSON.parse(await page.locator("#ai-preview-body").inputValue()).messages.at(-1).content);
  expect(user.logs.find(log => log.tool === "simulation").text).toContain("VCD");
  await page.locator("#ai-preview-cancel").click();
  await page.locator("#right-tab-verify").click();
  await page.locator("#formal-button").click();
  await expect(page.locator("#formal-status")).toHaveAttribute("data-outcome", "failed", { timeout: 120000 });
  await page.locator("#ai-explain-formal").click();
  await expect(page.locator('#ai-context-logs input[value="formal"]')).toBeChecked();
  await page.locator("#ai-preview-button").click();
  user = JSON.parse(JSON.parse(await page.locator("#ai-preview-body").inputValue()).messages.at(-1).content);
  expect(user.logs.find(log => log.tool === "formal").text).toContain("assert");
  await page.locator("#ai-preview-cancel").click();
  await page.locator("#right-tab-board").click();
  await page.locator("#synthesis-button").click();
  await expect(page.locator("#synthesis-stage")).toHaveText("ビルド完了", { timeout: 120000 });
  await page.locator("#right-tab-verify").click();
  await expect(page.locator("#ai-explain-simulation")).toBeHidden();
  await expect(page.locator("#ai-explain-formal")).toBeHidden();
  await page.locator("#right-tab-ai").click();
  await expect(page.locator('#ai-context-logs input[value="simulation"]')).toHaveCount(0);
  await expect(page.locator('#ai-context-logs input[value="formal"]')).toHaveCount(0);
  expect(requests).toHaveLength(1);
});

test("AI verification uses the normal simulation availability for a VHDL project", async ({ page }) => {
  const requests = await applyLocalProposal(page, [{ path: "src/ai_check.vhd", content: "entity ai_check is end entity; architecture rtl of ai_check is begin end architecture;\n", reason: "VHDL の検査" }]);
  await page.locator("#new-project-button").click();
  await page.locator("#new-project-name").fill("local-vhdl");
  await page.locator("#new-project-language").selectOption("vhdl");
  await page.locator("#new-project-create").click();
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  await page.locator("#right-tab-ai").click();
  await acceptLocalProposal(page);
  await expect(page.locator("#simulation-button")).toBeDisabled();
  await expect(page.locator("#ai-verify-simulation")).toBeDisabled();
  const outcome = await page.locator("#simulation-status").getAttribute("data-outcome");
  await page.evaluate(() => {
    document.querySelector("#ai-verify-simulation").dispatchEvent(new MouseEvent("click"));
    document.dispatchEvent(new CustomEvent("toolchain:ai-verify", { detail: { kind: "simulation" } }));
  });
  await expect(page.locator("#right-tab-ai")).toHaveAttribute("aria-selected", "true");
  expect(await page.locator("#simulation-status").getAttribute("data-outcome")).toBe(outcome);
  expect(requests).toHaveLength(1);
});

test("simulation file and time limit edits survive form input events", async ({ page }) => {
  await applyLocalProposal(page);
  await page.locator("#right-tab-verify").click();
  const source = page.locator('#simulation-files input[value="src/top.v"]');
  await source.uncheck();
  await expect(source).not.toBeChecked();
  await page.locator("#simulation-time-limit").fill("17");
  await page.locator("#simulation-time-limit").blur();
  await expect(page.locator("#simulation-time-limit")).toHaveValue("17");
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  const settings = await page.evaluate(async () => {
    const { createOpfsStore } = await import("/lib/project-store.mjs");
    return (await createOpfsStore(navigator.storage).load(document.querySelector("#project-name").textContent)).project.simulation;
  });
  expect(settings.files).not.toContain("src/top.v");
  expect(settings.files).toContain("src/top_tb.v");
  expect(settings.timeLimitSeconds).toBe(17);
});

test("write frequency changes preserve the exact AI send preview", async ({ page }) => {
  const requests = await applyLocalProposal(page);
  await page.locator("#ai-prompt").fill("設計を説明してください。");
  await page.locator("#ai-preview-button").click();
  const body = await page.locator("#ai-preview-body").inputValue();
  await page.locator("#right-tab-write").click();
  await page.locator("#advanced-settings summary").click();
  await page.locator("#frequency-option").selectOption("1000000");
  await page.locator("#right-tab-ai").click();
  await expect(page.locator("#ai-preview")).toBeVisible();
  await expect(page.locator("#ai-preview-body")).toHaveValue(body);
  await page.locator("#ai-send").click();
  await expect(page.locator("#ai-chat")).toHaveAttribute("data-state", "proposal_review");
  expect(requests).toHaveLength(1);
  expect(requests[0].postData()).toBe(body);
});

test("hardware busy changes refresh AI verification buttons", async ({ page }) => {
  await stubPageUsb(page);
  await routeWorkerWithFakeUsb(page, { idcode: 0x0000081b });
  let releaseWorker;
  await page.route("**/worker.js", async (route) => {
    await new Promise((resolve) => { releaseWorker = resolve; });
    await route.fallback();
  });
  const requests = await applyLocalProposal(page);
  await page.locator("#board-select").selectOption("tangnano20k");
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  await acceptLocalProposal(page);
  await expect(page.locator("#ai-verify-simulation")).toBeEnabled();
  await page.locator("#right-tab-write").click();
  await page.locator("#advanced-settings summary").click();
  await page.locator('input[name="operation"][value="erase"]').check();
  await page.getByRole("button", { name: "消去する", exact: true }).click();
  await page.locator("#erase-confirm").click();
  try {
    await expect.poll(() => typeof releaseWorker).toBe("function");
    await page.locator("#right-tab-ai").click();
    for (const kind of ["build", "simulation", "formal"]) {
      await expect(page.locator(`#ai-verify-${kind}`)).toBeDisabled();
    }
    await page.evaluate(() => document.dispatchEvent(new CustomEvent("toolchain:ai-verify", { detail: { kind: "formal" } })));
    await expect(page.locator("#right-tab-ai")).toHaveAttribute("aria-selected", "true");
    await expect(page.locator("#formal-status")).not.toHaveAttribute("data-outcome", "running");
  } finally {
    releaseWorker?.();
  }
  await expect(page.locator("#result-status")).toHaveText("成功");
  for (const kind of ["build", "simulation", "formal"]) {
    await expect(page.locator(`#ai-verify-${kind}`)).toBeEnabled();
  }
  expect(requests).toHaveLength(1);
});

test("switching formal engines enables both start buttons with the default solver", async ({ page }) => {
  await applyLocalProposal(page);
  await acceptLocalProposal(page);
  await page.locator("#right-tab-verify").click();
  await page.locator("#formal-engine").selectOption("smtbmc");
  await expect(page.locator("#formal-solver")).not.toHaveValue("");
  await expect(page.locator("#formal-button")).toBeEnabled();
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  await page.locator("#right-tab-ai").click();
  await expect(page.locator("#ai-verify-formal")).toBeEnabled();
});

test("AI formal verification starts the real formal path after applying a proposal", async ({ page }) => {
  const requests = await applyLocalProposal(page);
  await acceptLocalProposal(page);
  await page.evaluate(() => {
    const status = document.querySelector("#formal-status");
    window.aiFormalOutcomes = [];
    new MutationObserver(() => window.aiFormalOutcomes.push(status.dataset.outcome))
      .observe(status, { attributes: true, attributeFilter: ["data-outcome"] });
  });
  await page.locator("#ai-verify-formal").click();
  await expect(page.locator("#right-tab-verify")).toHaveAttribute("aria-selected", "true");
  await expect(page.locator("#formal-status")).toHaveAttribute("data-outcome", "failed", { timeout: 120000 });
  expect(await page.evaluate(() => window.aiFormalOutcomes)).toContain("running");
  await expect(page.locator("#formal-status")).toContainText("検証対象が見つかりません。assert の性質を追加するか、性質に合うモードを選んでください。");
  await expect(page.locator("#ai-explain-formal")).toBeVisible();
  expect(requests).toHaveLength(1);
});

test("source edits remove discarded verification logs and explanation actions", async ({ page }) => {
  const requests = await applyLocalProposal(page, [{ path: "src/top_tb.v", content: "module top_tb; initial begin #10; $finish; end endmodule\n", reason: "波形なしの検査" }]);
  await acceptLocalProposal(page);
  await page.locator("#ai-verify-simulation").click();
  await expect(page.locator("#simulation-status")).toHaveAttribute("data-outcome", "failed");
  await expect(page.locator("#ai-explain-simulation")).toBeVisible();
  await page.locator("#formal-button").click();
  await expect(page.locator("#formal-status")).toHaveAttribute("data-outcome", "failed", { timeout: 120000 });
  await expect(page.locator("#ai-explain-formal")).toBeVisible();
  await page.getByRole("button", { name: "src/top.v を開く", exact: true }).click();
  await page.locator(".cm-content").click();
  await page.keyboard.press("Control+End");
  await page.keyboard.insertText("\n// source changed\n");
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  await expect(page.locator("#formal-status")).toHaveAttribute("data-outcome", "stopped");
  await expect(page.locator("#ai-explain-formal")).toBeHidden();
  await expect(page.locator("#ai-explain-simulation")).toBeHidden();
  await page.locator("#right-tab-ai").click();
  await expect(page.locator('#ai-context-logs input[value="simulation"]')).toHaveCount(0);
  await expect(page.locator('#ai-context-logs input[value="formal"]')).toHaveCount(0);
  expect(requests).toHaveLength(1);
});

test("unconfigured tops and unsuccessful apply do not offer local verification", async ({ page }) => {
  await applyLocalProposal(page);
  await page.evaluate(async () => {
    const { initializeAiChatUI } = await import("/lib/ai-chat-ui.bundle.mjs");
    const panel = document.createElement("aside");
    document.body.replaceChildren(panel);
    const context = { projectId: "empty", revision: 0, project: { name: "empty", board: "tangnano9k", top: "top" },
      files: new Map([["src/top.v", "module top; endmodule\n"]]), logs: new Map(), problems: [], activeFile: "src/top.v" };
    let failApply = true;
    window.completeLocalApply = () => { failApply = false; };
    initializeAiChatUI({ panel, getKey: () => "sk-or-chat-test-only", showPanel() {},
      workspace: { getContext: () => context, isBusy: () => false },
      revisions: { canUndo: false, async apply() { if (failApply) throw new Error("apply failed"); } } });
  });
  await page.locator("#ai-skill").selectOption("change");
  await previewAndSend(page, "変更してください。");
  await page.locator(".ai-proposal button").filter({ hasText: "この変更を適用" }).click();
  await page.locator("#ai-apply-selected").click();
  await expect(page.locator("#ai-chat-error")).toBeVisible();
  await expect(page.locator("#ai-local-verify")).toBeHidden();
  await page.evaluate(() => window.completeLocalApply());
  await page.locator("#ai-apply-selected").click();
  await expect(page.locator("#ai-local-verify")).toBeVisible();
  await expect(page.locator("#ai-verify-build")).toBeVisible();
  await expect(page.locator("#ai-verify-simulation")).toBeHidden();
  await expect(page.locator("#ai-verify-formal")).toBeHidden();
  await page.locator("#ai-prompt").fill("");
  await page.locator("#ai-preview-button").click();
  await expect(page.locator("#ai-local-verify")).toBeHidden();
});

test("hashing blocks previews and clearing does not repopulate history", async ({ page }) => {
  await page.addInitScript(() => {
    const digest = crypto.subtle.digest.bind(crypto.subtle);
    const throwIfAborted = AbortSignal.prototype.throwIfAborted;
    AbortSignal.prototype.throwIfAborted = function () {
      if (window.historyWasCleared) window.postClearAbortChecks++;
      return throwIfAborted.call(this);
    };
    crypto.subtle.digest = async (...args) => {
      if (document.querySelector("#ai-usage")?.textContent && args[0] === "SHA-256") {
        window.historyHashStarted = true;
        await new Promise(resolve => { window.releaseHistoryHash = resolve; });
      }
      const result = await digest(...args);
      if (window.historyHashStarted) window.historyHashFinished = true;
      return result;
    };
  });
  await prepareChat(page);
  await page.locator("#ai-context-picker summary").click();
  await page.locator('#ai-context-files input[value="src/top.v"]').check();
  await page.locator("#ai-prompt").fill("説明してください。");
  await page.locator("#ai-preview-button").click();
  await page.locator("#ai-send").click();
  await expect.poll(() => page.evaluate(() => window.historyHashStarted)).toBe(true);
  await expect(page.locator("#ai-chat-response")).toHaveText("説明です。");
  await expect(page.locator("#ai-usage")).toHaveText("使用量は返されませんでした");
  await expect(page.locator("#ai-preview-button")).toBeDisabled();
  await page.evaluate(() => document.querySelector("#ai-preview-button").dispatchEvent(new MouseEvent("click")));
  await expect(page.locator("#ai-chat")).not.toHaveAttribute("data-state", "previewing");
  await page.locator("#ai-clear").click();
  await page.evaluate(() => { window.historyWasCleared = true; window.postClearAbortChecks = 0; window.releaseHistoryHash(); });
  await expect.poll(() => page.evaluate(() => window.historyHashFinished)).toBe(true);
  expect(await page.evaluate(() => window.postClearAbortChecks)).toBe(0);
  await expect(page.locator("#ai-history-messages")).toBeEmpty();
  await expect(page.locator("#ai-resend-history-option")).toBeHidden();
  await page.locator("#ai-prompt").fill("新しい相談です。");
  await page.locator("#ai-preview-button").click();
  const body = JSON.parse(await page.locator("#ai-preview-body").inputValue());
  expect(body.messages).toHaveLength(2);
});

async function mockModels(page, { body = JSON.stringify(modelCatalog), headers = {} } = {}) {
  const requests = [];
  await page.route(MODELS_URL, async route => {
    requests.push(route.request());
    await route.fulfill({ contentType: "application/json", headers: { "Access-Control-Allow-Origin": new URL(page.url()).origin, ...headers }, body });
  });
  return requests;
}

for (const board of ["tangnano1k", "tangnano4k", "tangnano9k", "tangnano20k"]) {
  test(`structured preview, response, apply and raw history for ${board}`, async ({ page }) => {
    await page.setViewportSize({ width: 1440, height: 1100 });
    const changed = "module top(input clk, output led); assign led = clk; endmodule\n";
    const reply = JSON.stringify({ answer: "クロックを出力へ接続する提案です。適用前に差分を確認してください。", changes: [{ path: "src/top.v", content: changed, edits: null, reason: "配線の例" }] });
    await slowChat(page);
    const requests = await prepareChat(page, { reply });
    await page.locator("#new-project-button").click();
    await page.locator("#new-project-name").fill(`structured-${board}`);
    await page.locator("#new-project-board").selectOption(board);
    await page.locator("#new-project-create").click();
    await expect(page.locator("#project-status")).toHaveText("保存しました。");
    await page.locator("#right-tab-ai").click();
    await mockModels(page);
    await page.locator("#ai-models-fetch").click();
    await expect(page.locator("#ai-models-status")).toContainText("2件");
    await page.locator("#ai-model").fill("example/paid");
    await page.locator("#ai-skill").selectOption("change");
    await page.locator("#ai-prompt").fill("変更を提案してください。");
    await page.locator("#ai-preview-button").click();
    await expect(page.locator("#ai-output-mode")).toContainText("構造化出力を使います");
    const body = await page.locator("#ai-preview-body").inputValue();
    expect(JSON.parse(body).response_format.json_schema.strict).toBe(true);
    expect(JSON.parse(body).provider).toEqual({ require_parameters: true });
    await page.locator("#ai-output-mode").evaluate(element => element.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-structured-preview-${board}.png`) });
    await page.locator("#ai-send").click();
    await expect(page.locator("#ai-chat-response")).toHaveText("構造化された応答を受信しています");
    await expect(page.locator("#ai-chat")).toHaveAttribute("data-state", "proposal_review");
    expect(requests[0].postData()).toBe(body);
    await expect(page.locator("#ai-chat-response")).toHaveText(JSON.parse(reply).answer);
    await expect(page.locator(".ai-proposal")).toHaveCount(1);
    await page.locator("#ai-answer").evaluate(element => element.scrollIntoView({ block: "start" }));
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-structured-answer-${board}.png`) });
    const before = await projectFile(page);
    await page.locator(".ai-proposal button").filter({ hasText: "この変更を適用" }).click();
    await page.locator("#ai-apply-selected").click();
    await expect(page.locator(".ai-proposal")).toHaveCount(0);
    await expect.poll(() => projectFile(page)).toBe(changed);
    await page.locator("#ai-undo").click();
    await expect(page.locator("#ai-undo")).toBeHidden();
    await expect.poll(() => projectFile(page)).toBe(before);
    await page.locator("#ai-prompt").fill("続けて説明してください。");
    await page.locator("#ai-include-history").check();
    await page.locator("#ai-preview-button").click();
    const next = JSON.parse(await page.locator("#ai-preview-body").inputValue());
    expect(next.messages.find(message => message.role === "assistant").content).toBe(reply);
  });
}

for (const board of ["tangnano1k", "tangnano4k", "tangnano9k", "tangnano20k"]) {
  for (const mode of ["fence", "structured"]) {
    test(`partial edits, rejection and undo in ${mode} mode for ${board}`, async ({ page }) => {
      await page.setViewportSize({ width: 1440, height: 1250 });
      const changes = [
        { path: "src/top.v", reason: "小さな変更を順番に置換します。", edits: [
          { search: "module top(", replace: "// 部分編集\nmodule top(" },
          { search: "// 部分編集", replace: "// 検査する部分編集" },
        ] },
        { path: "src/top_tb.v", reason: "一致しない置換はファイル全体を拒否します。", edits: [
          { search: "module top_tb;", replace: "module changed_tb;" },
          { search: "missing_partial_edit_target", replace: "unreachable" },
        ] },
      ];
      const reply = mode === "structured"
        ? JSON.stringify({ answer: "小さな変更の提案です。一致しないファイルは変更しません。", changes: changes.map(change => ({ ...change, content: null })) })
        : `小さな変更の提案です。\n\`\`\`gogo-fpga-edits\n${JSON.stringify({ changes })}\n\`\`\``;
      const requests = await prepareChat(page, { reply });
      await page.locator("#new-project-button").click();
      await page.locator("#new-project-name").fill(`partial-${mode}-${board}`);
      await page.locator("#new-project-board").selectOption(board);
      await page.locator("#new-project-create").click();
      await expect(page.locator("#project-status")).toHaveText("保存しました。");
      await page.locator("#right-tab-ai").click();
      if (mode === "structured") {
        await mockModels(page);
        await page.locator("#ai-models-fetch").click();
        await expect(page.locator("#ai-models-status")).toContainText("2件");
        await page.locator("#ai-model").fill("example/paid");
      }
      await page.locator("#ai-skill").selectOption("change");
      const before = await projectFile(page);
      const beforeTestbench = await projectFile(page, "src/top_tb.v");
      const body = await previewAndSend(page, "既存のファイルを部分編集してください。");
      expect(requests[0].postData()).toBe(body);
      expect(Boolean(JSON.parse(body).response_format)).toBe(mode === "structured");
      await expect(page.locator(".ai-proposal")).toHaveCount(1);
      await expect(page.locator(".ai-diff")).toContainText("+// 検査する部分編集");
      await expect(page.locator(".ai-rejected-proposal")).toContainText("src/top_tb.v");
      await expect(page.locator(".ai-rejected-proposal")).toContainText("置換2: search と一致する箇所がありません");
      await page.locator("#ai-answer").evaluate(element => element.scrollIntoView({ block: "start" }));
      await page.screenshot({ path: resolve(homedir(), "shots", `ai-partial-edit-${mode}-${board}.png`) });
      await page.locator(".ai-proposal button").filter({ hasText: "この変更を適用" }).click();
      await page.locator("#ai-apply-selected").click();
      await expect(page.locator(".ai-proposal")).toHaveCount(0);
      await expect.poll(() => projectFile(page)).toBe(before.replace("module top(", "// 検査する部分編集\nmodule top("));
      expect(await projectFile(page, "src/top_tb.v")).toBe(beforeTestbench);
      await page.locator("#ai-undo").click();
      await expect(page.locator("#ai-undo")).toBeHidden();
      await expect.poll(() => projectFile(page)).toBe(before);
      expect(await projectFile(page, "src/top_tb.v")).toBe(beforeTestbench);
    });
  }
}

test("malformed structured reply cannot apply, unsupported model keeps fence path", async ({ page }) => {
  const raw = '{"answer":"説明","changes":[],"extra":true}';
  const requests = await prepareChat(page, { reply: raw });
  await mockModels(page);
  await page.locator("#ai-models-fetch").click();
  await expect(page.locator("#ai-models-status")).toContainText("2件");
  await page.locator("#ai-model").fill("example/paid");
  await page.locator("#ai-skill").selectOption("change");
  await previewAndSend(page);
  await expect(page.locator("#ai-chat-response")).toHaveText(raw);
  await expect(page.locator("#ai-rejected-paths")).toContainText("提案の JSON を確認できません");
  await expect(page.locator("#ai-apply-selected")).toBeDisabled();
  await expect(page.locator(".ai-proposal")).toHaveCount(0);
  await page.locator("#ai-clear").click();
  await page.locator("#ai-model").fill("example/tiny");
  const changed = "module top; endmodule\n";
  await page.route("https://openrouter.ai/api/v1/chat/completions", route => route.fulfill({
    contentType: "text/event-stream", headers: { "Access-Control-Allow-Origin": new URL(page.url()).origin },
    body: `data: ${JSON.stringify({ choices: [{ delta: { content: proposalReply([{ path: "src/top.v", content: changed, reason: "例" }]) }, finish_reason: "stop" }] })}\n\ndata: [DONE]\n\n`,
  }));
  await page.locator("#ai-prompt").fill("提案してください。");
  await page.locator("#ai-preview-button").click();
  await expect(page.locator("#ai-output-mode")).toContainText("構造化出力を使いません");
  const body = await page.locator("#ai-preview-body").inputValue();
  expect(Object.keys(JSON.parse(body))).toEqual(["model", "stream", "messages"]);
  expect(JSON.parse(body).messages[0].content).toContain("gogo-fpga-changes");
  const sent = page.waitForRequest("https://openrouter.ai/api/v1/chat/completions");
  await page.locator("#ai-send").click();
  expect((await sent).postData()).toBe(body);
  await expect(page.locator(".ai-proposal")).toHaveCount(1);
  expect(requests).toHaveLength(1);
});

for (const board of ["tangnano1k", "tangnano4k", "tangnano9k", "tangnano20k"]) {
  test(`compact history and explicit full resend for ${board}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1100 });
    const requests = await prepareChat(page);
    await page.locator("#new-project-button").click();
    await page.locator("#new-project-name").fill(`history-${board}`);
    await page.locator("#new-project-board").selectOption(board);
    await page.locator("#new-project-create").click();
    await expect(page.locator("#project-name")).toHaveText(`history-${board}`);
    await expect(page.locator("#project-status")).toHaveText("保存しました。");
    await page.locator("#right-tab-ai").click();
    await expect(page.locator("#ai-resend-history-option")).toBeHidden();
    await page.locator("#ai-context-picker summary").click();
    await page.locator('#ai-context-files input[value="src/top.v"]').check();
    const first = await previewAndSend(page);
    const earlier = JSON.parse(JSON.parse(first).messages.at(-1).content);
    expect(earlier.files.length).toBeGreaterThan(0);
    expect(requests[0].postData()).toBe(first);
    await expect(page.locator("#ai-resend-history")).not.toBeChecked();
    await expect(page.locator("#ai-resend-history")).toBeDisabled();
    await page.locator("#ai-resend-history-option").scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-history-${board}.png`) });
    const second = await previewAndSend(page, "新しい質問です。");
    expect(JSON.parse(second).messages.map(({ role }) => role)).toEqual(["system", "user"]);
    expect(requests[1].postData()).toBe(second);
    await page.locator("#ai-include-history").check();
    const third = await previewAndSend(page, "続けて説明してください。");
    const old = JSON.parse(JSON.parse(third).messages[1].content);
    expect(old.files[0]).toEqual({ path: earlier.files[0].path, sha256: expect.stringMatching(/^[a-f0-9]{64}$/), bytes: Buffer.byteLength(earlier.files[0].content) });
    expect(old.files.every(file => !Object.hasOwn(file, "content"))).toBe(true);
    expect(requests[2].postData()).toBe(third);
    await page.locator("#ai-resend-history").check();
    const fourth = await previewAndSend(page, "全文も確認してください。");
    expect(JSON.parse(JSON.parse(fourth).messages[1].content)).toEqual(earlier);
    expect(requests[3].postData()).toBe(fourth);
  });
  test(`explicit model metadata and context estimate for ${board}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1100 });
    const allModelRequests = [];
    page.on("request", request => { if (request.url() === MODELS_URL) allModelRequests.push(request); });
    const chats = await prepareChat(page);
    const requests = await mockModels(page);
    await page.locator("#new-project-button").click();
    await page.locator("#new-project-name").fill(`models-${board}`);
    await page.locator("#new-project-board").selectOption(board);
    await page.locator("#new-project-create").click();
    await expect(page.locator("#project-name")).toHaveText(`models-${board}`);
    await expect(page.locator("#project-status")).toHaveText("保存しました。");
    await page.locator("#right-tab-ai").click();
    await page.locator("#ai-model").fill("example/paid");
    await expect(page.locator("#ai-model-details")).toBeHidden();
    expect(requests).toHaveLength(0); expect(allModelRequests).toHaveLength(0);
    await page.locator("#ai-models-fetch").click();
    await expect(page.locator("#ai-models-status")).toContainText("2件");
    expect(requests).toHaveLength(1);
    expect(requests[0].method()).toBe("GET");
    expect(requests[0].headers().authorization).toBeUndefined();
    expect(requests[0].headers().referer).toBeUndefined();
    expect(requests[0].headers().cookie).toBeUndefined();
    expect(await page.locator("#ai-model-options option").evaluateAll(options => options.map(option => option.value))).toEqual(["example/paid", "example/tiny"]);
    await expect(page.locator("#ai-model-details")).toContainText("32768 トークン");
    await expect(page.locator("#ai-model-details")).toContainText("入力 $2.5 / 出力 $10");
    await expect(page.locator("#ai-model-details")).toContainText("構造化出力: 対応・ツール: 対応・推論: 非対応");
    await page.locator("#ai-model").fill("unknown/model");
    await expect(page.locator("#ai-model-details")).toHaveText("一覧にないモデルです");
    await page.locator("#ai-model").fill("example/tiny");
    await expect(page.locator("#ai-model-details")).toContainText("入力 無料 / 出力 不明");
    await expect(page.locator("#ai-model-details")).toContainText("推論: 対応");
    await page.locator("#ai-model-details").scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-models-${board}.png`) });
    await page.locator("#ai-prompt").fill("この設計を説明してください。");
    await page.locator("#ai-preview-button").click();
    const body = await page.locator("#ai-preview-body").inputValue();
    await expect(page.locator("#ai-token-estimate")).toContainText(`推定 ${Buffer.byteLength(body)} トークン`);
    await expect(page.locator("#ai-context-warning")).toBeVisible();
    await page.locator("#ai-context-warning").scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-models-context-${board}.png`) });
    expect(requests).toHaveLength(1); expect(chats).toHaveLength(0);
    await page.locator("#ai-preview-cancel").click();
    await page.locator("#ai-model").fill("example/paid");
    await page.locator("#ai-preview-button").click();
    await expect(page.locator("#ai-context-warning")).toBeHidden();
    expect(requests).toHaveLength(1);
    await page.reload(); await page.locator("#right-tab-ai").click();
    await expect(page.locator("#ai-model-options option")).toHaveCount(0);
    await expect(page.locator("#ai-model-details")).toBeHidden();
    expect(requests).toHaveLength(1);
  });
  test(`response usage accounting for ${board}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1100 });
    await prepareChat(page, { usage: { prompt_tokens: 120, completion_tokens: 30, cost: 0.00042,
      prompt_tokens_details: { cached_tokens: 40 }, completion_tokens_details: { reasoning_tokens: 10 } } });
    await page.locator("#new-project-button").click();
    await page.locator("#new-project-name").fill(`usage-${board}`);
    await page.locator("#new-project-board").selectOption(board);
    await page.locator("#new-project-create").click();
    await expect(page.locator("#project-name")).toHaveText(`usage-${board}`);
    await expect(page.locator("#project-status")).toHaveText("保存しました。");
    await page.locator("#right-tab-ai").click();
    await previewAndSend(page);
    await expect(page.locator("#ai-usage")).toHaveText("入力 120 トークン（キャッシュ 40）・出力 30 トークン（推論 10）・費用 $0.00042");
    await page.locator("#ai-usage").scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-usage-${board}.png`) });
    await page.locator("#ai-clear").click();
    await expect(page.locator("#ai-usage")).toBeEmpty();
  });
  test(`AI skill selector and project summary for ${board}`, async ({ page }) => {
    await page.setViewportSize({ width: 1280, height: 1100 });
    const requests = await prepareChat(page);
    await page.locator("#new-project-button").click();
    await page.locator("#new-project-name").fill(`ai-${board}`);
    await page.locator("#new-project-board").selectOption(board);
    await page.locator("#new-project-create").click();
    await expect(page.locator("#project-name")).toHaveText(`ai-${board}`);
    await expect(page.locator("#project-status")).toHaveText("保存しました。");
    await page.locator("#right-tab-ai").click();
    await expect(page.locator("#ai-skill")).toHaveValue("consult");
    await expect(page.locator("#ai-skill option")).toHaveCount(8);
    await page.locator("#ai-skill").scrollIntoViewIfNeeded();
    await page.screenshot({ path: resolve(homedir(), "shots", `ai-skill-${board}.png`) });
    await page.locator("#ai-skill").selectOption("formal");
    await page.locator("#ai-prompt").fill("性質を提案してください。");
    await page.locator("#ai-preview-button").click();
    const body = JSON.parse(await page.locator("#ai-preview-body").inputValue());
    const user = JSON.parse(body.messages.at(-1).content);
    expect(user.skill).toBe("formal");
    expect(user.project.board.id).toBe(board);
    expect(user.project.files).toBeUndefined();
    expect(requests).toHaveLength(0);
  });
}

for (const [name, response, message] of [
  ["oversized", { body: " ".repeat(MAX_MODELS_BYTES + 1) }, "モデル一覧が大きすぎるため破棄しました。"],
  ["invalid shape", { body: '{"data":[{"id":"safe"},null]}' }, "モデル一覧を取得できませんでした。"],
  ["invalid JSON", { body: "not JSON" }, "モデル一覧を取得できませんでした。"],
  ["empty", { body: '{"data":[]}' }, "0件のモデルを取得しました。"],
]) {
  test(`model catalog ${name} fails closed or reports empty`, async ({ page }) => {
    await prepareChat(page);
    const requests = await mockModels(page, response);
    await page.locator("#ai-models-fetch").click();
    await expect(page.locator("#ai-models-status")).toContainText(message);
    await expect(page.locator("#ai-model-options option")).toHaveCount(0);
    if (name === "empty") await expect(page.locator("#ai-model-details")).toHaveText("一覧にないモデルです");
    else await expect(page.locator("#ai-model-details")).toBeHidden();
    expect(requests).toHaveLength(1);
  });
}

test("a failed refresh discards previously valid model metadata and suggestions", async ({ page }) => {
  await prepareChat(page);
  await mockModels(page);
  await page.locator("#ai-models-fetch").click();
  await expect(page.locator("#ai-model-options option")).toHaveCount(2);
  await mockModels(page, { body: "{}" });
  await page.locator("#ai-models-fetch").click();
  await expect(page.locator("#ai-models-status")).toContainText("モデル一覧を取得できませんでした。");
  await expect(page.locator("#ai-model-options option")).toHaveCount(0);
  await expect(page.locator("#ai-model-details")).toBeHidden();
});

test("connection comes first, disconnected chat collapses, and mobile diffs scroll above the action bar", async ({ page }) => {
  await prepareChat(page, { reply: proposalReply([{ path: "src/top.v", content: `module top; // ${"long line ".repeat(80)}\nendmodule\n` }]) });
  expect(await page.locator("#ai-auth-status").evaluate((element) => Boolean(element.compareDocumentPosition(document.querySelector("#ai-chat")) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  expect(await page.locator("#ai-disconnect").evaluate((element) => Boolean(element.compareDocumentPosition(document.querySelector("#ai-chat")) & Node.DOCUMENT_POSITION_FOLLOWING))).toBe(true);
  await page.setViewportSize({ width: 390, height: 900 });
  await page.locator("#toggle-board-pane").click();
  await page.locator("#ai-skill").selectOption("change");
  await previewAndSend(page);
  const diff = page.locator(".ai-diff").first();
  await expect(diff).not.toContainText("Index:");
  await expect(diff).not.toContainText("====");
  await expect(diff).toHaveCSS("white-space", "pre");
  await expect(diff.locator(".ai-diff-added").first()).toContainText("+module top;");
  await expect(diff.locator(".ai-diff-removed").first()).toContainText("-");
  await expect(diff.locator(".ai-diff-hunk").first()).toContainText("@@");
  for (const [selector, color] of [[".ai-diff-added", "rgb(220, 252, 231)"], [".ai-diff-removed", "rgb(254, 226, 226)"], [".ai-diff-hunk", "rgb(226, 232, 240)"]]) {
    await expect(diff.locator(selector).first()).toHaveCSS("background-color", color);
  }
  expect(await diff.evaluate((element) => element.scrollWidth > element.clientWidth)).toBe(true);
  await diff.evaluate((element) => { element.scrollLeft = 200; });
  expect(await diff.evaluate((element) => element.scrollLeft)).toBeGreaterThan(0);
  await page.locator(".ai-proposal button").first().click();
  await page.locator(".header-actions").evaluate((element) => { element.style.paddingTop = "90px"; });
  await expect.poll(async () => {
    const sheet = await page.locator("#board-pane").boundingBox(), bar = await page.locator(".header-actions").boundingBox();
    return sheet.y + sheet.height <= bar.y;
  }).toBe(true);
  const apply = page.locator("#ai-apply-selected");
  await apply.scrollIntoViewIfNeeded();
  const button = await apply.boundingBox(), bar = await page.locator(".header-actions").boundingBox();
  expect(button.y + button.height).toBeLessThanOrEqual(bar.y);
  expect(await apply.evaluate((element) => {
    const bounds = element.getBoundingClientRect();
    return element.contains(document.elementFromPoint(bounds.x + bounds.width / 2, bounds.bottom - 2));
  })).toBe(true);
  await page.locator("#ai-disconnect").click();
  await expect(page.locator("#ai-chat-status")).toHaveText("接続すると使えます");
  await expect(page.locator("#ai-compose")).toBeHidden();
  await expect(page.locator("#ai-history")).toBeHidden();
  await expect(page.locator("#ai-clear")).toBeHidden();
  await expect(page.locator("#ai-connect")).toBeVisible();
});

test("preview is inert, exposes exact bytes/history/headers, and every edit requires a new preview", async ({ page }) => {
  const requests = await prepareChat(page);
  await page.locator("#ai-prompt").fill("説明してください。");
  expect(requests).toHaveLength(0);
  await page.locator("#ai-preview-button").click();
  await expect(page.locator("#ai-preview-body")).toHaveAttribute("readonly", "");
  expect(await page.locator("#ai-preview-body").evaluate((element) => element.selectionStart)).toBe(0);
  expect(await page.locator("#ai-preview-body").evaluate((element) => element.scrollTop)).toBe(0);
  const first = await page.locator("#ai-preview-body").inputValue();
  const firstBody = JSON.parse(first);
  expect(firstBody.messages[0].content).not.toContain("gogo-fpga-changes");
  expect(JSON.parse(firstBody.messages.at(-1).content).skill).toBe("consult");
  expect(JSON.parse(firstBody.messages.at(-1).content).project.board.id).toBe("tangnano1k");
  await expect(page.locator("#ai-preview-target")).toContainText(String(Buffer.byteLength(first)));
  await page.locator("#ai-skill").selectOption("change", { force: true });
  await expect(page.locator("#ai-preview")).toBeHidden();
  await page.locator("#ai-preview-button").click();
  expect(JSON.parse(await page.locator("#ai-preview-body").inputValue()).messages[0].content).toContain("gogo-fpga-changes");
  expect(JSON.parse(firstBody.messages.at(-1).content).files).toEqual([]);
  await expect(page.locator("#ai-preview-headers")).toContainText("午後のFPGA");
  expect(requests).toHaveLength(0);
  await page.locator("#ai-preview-cancel").click(); await page.locator("#ai-model").fill("test/model");
  await expect(page.locator("#ai-preview")).toBeHidden();
  await page.locator("#ai-preview-button").click();
  const sent = await page.locator("#ai-preview-body").inputValue();
  await page.locator("#ai-send").click(); await expect(page.locator("#ai-chat-response")).toHaveText("説明です。");
  await expect(page.locator("#ai-usage")).toHaveText("使用量は返されませんでした");
  expect(requests).toHaveLength(1); expect(requests[0].postDataBuffer()).toEqual(Buffer.from(sent));
  expect(requests[0].headers()["authorization"]).toBe("Bearer sk-or-chat-test-only");
  expect(requests[0].headers()["http-referer"]).toBe(new URL(page.url()).origin);
  await page.locator("#ai-prompt").fill("続けてください。"); await page.locator("#ai-preview-button").click();
  const next = JSON.parse(await page.locator("#ai-preview-body").inputValue());
  expect(next.messages.map((m) => m.role)).toEqual(["system", "user"]);
  await page.locator("#ai-clear").click(); await expect(page.locator("#ai-preview")).toBeHidden();
  await expect(page.locator("#ai-history-messages")).toBeEmpty();
});

test("selection edits and source edits invalidate the preview without any chat request", async ({ page }) => {
  const requests = await prepareChat(page);
  await page.locator("#ai-prompt").fill("確認してください。"); await page.locator("#ai-preview-button").click();
  await page.locator(".cm-content").click(); await page.keyboard.press("Control+End"); await page.keyboard.type("\n// preview invalidated");
  await expect(page.locator("#ai-preview")).toBeHidden(); expect(requests).toHaveLength(0);
  await page.locator("#ai-context-picker summary").click();
  await page.locator('#ai-context-files input[value="src/top.v"]').check();
  await page.locator("#ai-preview-button").click();
  const sentContext = async () => JSON.parse(JSON.parse(await page.locator("#ai-preview-body").inputValue()).messages.at(-1).content);
  expect((await sentContext()).files.map(({ path }) => path)).toEqual(["src/top.v"]);
  expect((await sentContext()).project.files).toBeUndefined();
  await page.locator("#ai-preview-cancel").click();
  await page.locator("#ai-include-file-list").check();
  await page.locator("#ai-include-settings").check();
  await expect(page.locator("#ai-preview")).toBeHidden();
  await page.locator("#ai-preview-button").click();
  const { project } = await sentContext();
  expect(project.files).toEqual(expect.arrayContaining([expect.objectContaining({ path: "src/top_tb.v", bytes: expect.any(Number) })]));
  expect(project.settings.top).toBe("top");
  expect(requests).toHaveLength(0);
});

test("missing finish reason shows a read-only notice but cannot produce changes", async ({ page }) => {
  const reply = proposalReply([{ path: "src/top.v", content: "module changed; endmodule", reason: "例" }]);
  await prepareChat(page, { reply, finishReason: null });
  await previewAndSend(page);
  await expect(page.locator("#ai-chat-response")).toHaveText(reply);
  await expect(page.locator("#ai-incomplete-response")).toHaveText("応答が途中で終わった可能性があります。");
  await expect(page.locator("#ai-incomplete-response")).toBeVisible();
  await expect(page.locator("#ai-history-messages")).toBeEmpty();
  await expect(page.locator(".ai-proposal")).toHaveCount(0);
  await page.locator("#ai-skill").selectOption("change");
  await page.locator("#ai-preview-button").click();
  await page.locator("#ai-send").click();
  await expect(page.locator("#ai-chat")).toHaveAttribute("data-state", "failed");
  await expect(page.locator("#ai-incomplete-response")).toBeHidden();
  await expect(page.locator(".ai-proposal")).toHaveCount(0);
});

test("streaming is visible, stop aborts, and partial fenced changes can never be applied", async ({ page }) => {
  await slowChat(page);
  await prepareChat(page, { reply: proposalReply([{ path: "src/top.v", content: "module changed; endmodule", reason: "test" }]) });
  await page.locator("#ai-skill").selectOption("change");
  const before = await projectFile(page);
  await page.locator("#ai-prompt").fill("変更を提案してください。"); await page.locator("#ai-preview-button").click(); await page.locator("#ai-send").click();
  await expect(page.locator("#ai-chat")).toHaveAttribute("data-state", "streaming");
  await expect(page.locator("#ai-chat-response")).toContainText("gogo-fpga-changes"); await expect(page.locator("#ai-proposals")).toBeHidden();
  await page.locator("#ai-stop").click(); await expect(page.locator("#ai-chat-error")).toContainText("停止しました");
  await expect(page.locator("#ai-proposals")).toBeHidden(); expect(await projectFile(page)).toBe(before);
});

test("per-file decisions, batch apply and undo preserve one revision and stale artifacts", async ({ page }) => {
  const changed = "module top(input clk, output led); assign led = clk; endmodule\n";
  await prepareChat(page, { reply: proposalReply([{ path: "src/top.v", content: changed, reason: "配線の例" }, { path: "tests/new.v", content: "module new_tb; endmodule\n", reason: "テストの例" }]) });
  const before = await projectFile(page);
  await page.locator("#synthesis-button").click(); await expect(page.locator("#synthesis-stage")).toHaveText("ビルド完了", { timeout: 120000 });
  await page.locator("#ai-skill").selectOption("change");
  await previewAndSend(page, "変更を提案してください。");
  await expect(page.locator(".ai-proposal pre").first()).toContainText("@@");
  await page.locator('.ai-proposal[data-path="tests/new.v"] button').filter({ hasText: "却下" }).click();
  expect(await projectFile(page, "tests/new.v")).toBeNull();
  await page.locator('.ai-proposal[data-path="src/top.v"] button').filter({ hasText: "この変更を適用" }).click();
  expect(await projectFile(page)).toBe(before);
  await expect(page.locator("#project-status")).toHaveText("保存しました。");
  await page.evaluate(() => {
    const original = FileSystemFileHandle.prototype.createWritable;
    FileSystemFileHandle.prototype.createWritable = async function (...args) {
      if (this.name === "workspace.zip" && !window.__aiSavePaused) {
        window.__aiSavePaused = true;
        await new Promise((resolve) => { window.__releaseAiSave = resolve; });
      }
      return original.apply(this, args);
    };
  });
  await page.locator("#right-tab-verify").click();
  await page.locator("#simulation-top").fill("top_tb_for_busy_check");
  await page.locator("#right-tab-ai").click();
  await page.waitForFunction(() => window.__aiSavePaused);
  await expect(page.locator("#ai-apply-selected")).toBeDisabled();
  await page.evaluate(() => window.__releaseAiSave());
  await expect(page.locator("#ai-apply-selected")).toBeEnabled();
  await expect(page.locator("#synthesis-stage")).toHaveText("ビルド完了");
  await page.locator("#ai-apply-selected").click();
  await expect(page.locator("#synthesis-button")).toHaveText("合成し直す");
  await expect(page.locator("[data-workflow-step]").nth(1)).toContainText("古い");
  await expect(page.locator("#program-button")).toBeDisabled(); expect(await projectFile(page)).toBe(changed);
  expect(await projectFile(page, "tests/new.v")).toBeNull();
  await page.locator("#ai-undo").click(); await expect(page.locator("#ai-undo")).toBeHidden(); expect(await projectFile(page)).toBe(before);
});

test("malicious paths are visible and cannot be selected or applied", async ({ page }) => {
  await prepareChat(page, { reply: proposalReply([{ path: "../secret.v", content: "bad" }, { path: "constraints/tangnano9k.cst", content: "bad pins" }, { path: "libraries/demo/sources/x.v", content: "bad library" }]) });
  await page.locator("#ai-skill").selectOption("change");
  const before = await projectFile(page); await previewAndSend(page);
  await expect(page.locator("#ai-rejected-paths")).toContainText("適用できないパス");
  await expect(page.locator("#ai-rejected-paths")).toContainText("ピン設定");
  await expect(page.locator("#ai-proposals")).toBeHidden(); expect(await projectFile(page)).toBe(before);
});

test("read-only consultation displays text without an applicable proposal", async ({ page }) => {
  await prepareChat(page, { reply: proposalReply([{ path: "src/top.v", content: "module changed; endmodule", reason: "test" }]) });
  const before = await projectFile(page);
  await previewAndSend(page);
  await expect(page.locator("#ai-chat-response")).toContainText("gogo-fpga-changes");
  await expect(page.locator("#ai-proposals")).toBeHidden();
  expect(await projectFile(page)).toBe(before);
});

test("changed files block applying a previously received proposal", async ({ page }) => {
  await prepareChat(page, { reply: proposalReply([{ path: "src/top.v", content: "module changed; endmodule", reason: "test" }]) });
  await page.locator("#ai-skill").selectOption("change");
  await previewAndSend(page);
  await page.locator(".cm-content").click(); await page.keyboard.press("Control+End"); await page.keyboard.type("\n// keep this edit");
  await page.locator(".ai-proposal button").filter({ hasText: "この変更を適用" }).click(); await page.locator("#ai-apply-selected").click();
  await expect(page.locator("#ai-chat-error")).toContainText("送信後にファイルが変わりました");
  await expect(page.locator(".cm-content")).toContainText("keep this edit");
});

test("build failure offers explanation with the problem, source and tool log but never sends automatically", async ({ page }) => {
  const requests = await prepareChat(page);
  await page.locator(".cm-content").click(); await page.keyboard.press("Control+A"); await page.keyboard.type("module top; invalid syntax\n");
  await page.locator("#synthesis-button").click(); await expect(page.locator("#synthesis-stage")).toHaveText("ビルド失敗", { timeout: 120000 });
  await page.locator("#bottom-tab-problems").click();
  await page.locator("#ai-explain-build").click();
  await expect(page.locator("#ai-skill")).toHaveValue("explain");
  expect(await page.locator("#ai-prompt").inputValue()).toContain("原因、根拠、修正の手順");
  await page.locator("#ai-preview-button").click();
  const body = JSON.parse(await page.locator("#ai-preview-body").inputValue()); const context = JSON.parse(body.messages.at(-1).content);
  expect(context.problems.length).toBeGreaterThan(0); expect(context.logs.length).toBeGreaterThan(0); expect(context.files.map((f) => f.path)).toContain("src/top.v");
  await page.locator("#ai-preview-cancel").click();
  await page.locator("#problem-list").getByRole("button", { name: "エラーを AI に説明してもらう", exact: true }).first().click();
  await expect(page.locator("#ai-prompt")).toHaveValue(/原因、根拠、修正の手順/);
  await page.locator("#ai-preview-button").click();
  const problemContext = JSON.parse(JSON.parse(await page.locator("#ai-preview-body").inputValue()).messages.at(-1).content);
  expect(problemContext.problems).toHaveLength(1); expect(problemContext.logs.length).toBeGreaterThan(0);
  expect(requests).toHaveLength(0);
});

test("provider failures never disclose keys and disconnect clears the memory-only conversation", async ({ page }) => {
  await prepareChat(page, { status: 401 });
  await page.locator("#ai-prompt").fill("help"); await page.locator("#ai-preview-button").click(); await page.locator("#ai-send").click();
  await expect(page.locator("#ai-chat-error")).toContainText("接続し直してください");
  expect(await page.locator("#right-panel-ai").textContent()).not.toContain("sk-or-chat-test-only");
  await page.locator("#ai-disconnect").click(); await expect(page.locator("#ai-prompt")).toHaveValue(""); await expect(page.locator("#ai-chat-error")).toBeHidden();
});
