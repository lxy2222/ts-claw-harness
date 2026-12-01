import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import {
  parseInput,
  preparePilot,
  renderDraft,
  validateDraft,
} from "../examples/slack-jira-pilot/pilot";

function inputFixture() {
  return {
    epic: {
      key: "SEA-42",
      goal: "汇总模拟合作方的支付体验需求",
      url: "https://jira.example.invalid/browse/SEA-42",
    },
    threads: [
      {
        id: "partner-a",
        partner: "模拟合作方 A",
        url: "https://example.slack.com/archives/CDEMOA/p1730000000000001",
        messages: [
          { id: "1", author: "模拟用户 A", time: "2026-11-30T08:00:00+08:00", text: "支付失败时需要清楚的错误提示。" },
        ],
      },
      {
        id: "partner-b",
        partner: "模拟合作方 B",
        url: "https://example.slack.com/archives/CDEMOB/p1730000000000002",
        messages: [
          { id: "1", author: "模拟用户 B", time: "2026-11-30T08:10:00+08:00", text: "我们也需要支付错误提示；上线时间尚未确认。" },
        ],
      },
    ],
  };
}

function draftFixture() {
  return {
    epicKey: "SEA-42",
    summary: "两个合作方提出相同的支付错误提示需求，上线时间待确认。",
    requirements: [
      {
        id: "R1",
        title: "统一支付错误提示",
        detail: "归并两个合作方提出的同类需求。",
        status: "待确认",
        evidence: ["partner-a:1", "partner-b:1"],
      },
    ],
    questions: [
      { question: "这项需求的上线时间是什么？", evidence: ["partner-b:1"] },
    ],
    coverage: [
      { threadId: "partner-a", note: "已归并到 R1。", evidence: ["partner-a:1"] },
      { threadId: "partner-b", note: "需求归并到 R1，上线时间保留为待确认项。", evidence: ["partner-b:1"] },
    ],
  };
}

test("试点允许跨 thread 归并需求，渲染结果保留真实输入中的来源链接", () => {
  const input = parseInput(inputFixture());
  const draft = validateDraft(input, draftFixture());
  const markdown = renderDraft(input, draft);
  assert.match(markdown, /统一支付错误提示/);
  assert.match(markdown, /待确认/);
  for (const thread of input.threads) assert.ok(markdown.includes(thread.url));
});

test("试点拒绝需求或待确认项中的伪造来源，以及缺少证据的需求", () => {
  const input = parseInput(inputFixture());
  const forgedRequirement = draftFixture();
  forgedRequirement.requirements[0]!.evidence.push("not-in-input:999");
  assert.throws(() => validateDraft(input, forgedRequirement));

  const forgedQuestion = draftFixture();
  forgedQuestion.questions[0]!.evidence = ["not-in-input:999"];
  assert.throws(() => validateDraft(input, forgedQuestion));

  const unsupported = draftFixture();
  unsupported.requirements[0]!.evidence = [];
  assert.throws(() => validateDraft(input, unsupported));
});

test("试点拒绝错误 epic、遗漏或重复的 thread 覆盖记录", () => {
  const input = parseInput(inputFixture());
  const wrongEpic = draftFixture();
  wrongEpic.epicKey = "OTHER-100";
  assert.throws(() => validateDraft(input, wrongEpic));

  const missingThread = draftFixture();
  missingThread.coverage.pop();
  assert.throws(() => validateDraft(input, missingThread));

  const duplicatedThread = draftFixture();
  duplicatedThread.coverage.push(structuredClone(duplicatedThread.coverage[0]!));
  assert.throws(() => validateDraft(input, duplicatedThread));
});

test("每条 thread 的覆盖证据必须来自该 thread，不能借另一条 thread 充数", () => {
  const input = parseInput(inputFixture());
  const draft = draftFixture();
  draft.coverage[0]!.evidence = ["partner-b:1"];
  assert.throws(() => validateDraft(input, draft));
});

test("试点拒绝会造成证据定位歧义的重复消息标识", () => {
  const source = inputFixture();
  source.threads[0]!.messages.push({ ...source.threads[0]!.messages[0]!, text: "同一标识的另一条消息。" });
  assert.throws(() => parseInput(source));
});

test("准备试点工作区时保留已有文件，不覆盖已经存在的工作目录", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "tiny-claw-epic-existing-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const sentinel = path.join(directory, "existing.md");
  writeFileSync(sentinel, "保留现有人工内容", "utf8");
  assert.throws(() => preparePilot(parseInput(inputFixture()), directory));
  assert.equal(readFileSync(sentinel, "utf8"), "保留现有人工内容");
  assert.deepEqual(readdirSync(directory), ["existing.md"]);
});

test("长消息分片可被现有 read_file 完整读取，且保留所有中文与 Unicode 字符", (t) => {
  const directory = mkdtempSync(path.join(os.tmpdir(), "tiny-claw-epic-chunks-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const source = inputFixture();
  source.threads = [source.threads[0]!];
  source.threads[0]!.messages[0]!.text = "甲🙂".repeat(5000);
  const workspace = path.join(directory, "pilot");
  preparePilot(parseInput(source), workspace);

  const manifest = readFileSync(path.join(workspace, "manifest.json"), "utf8");
  assert.ok(manifest.length <= 6500, "清单应小于文件工具的读取上限");
  const sourceDirectory = path.join(workspace, "sources");
  const files = readdirSync(sourceDirectory).filter((name) => name.endsWith(".md")).sort();
  assert.ok(files.length > 1, "长消息应拆成多个文件");
  const pieces = files.map((name) => readFileSync(path.join(sourceDirectory, name), "utf8"));
  for (const piece of pieces) assert.ok(piece.length <= 6500, "每片都应能被 read_file 完整读取");
  const combined = pieces.join("\n");
  assert.equal([...combined.matchAll(/甲/g)].length, 5000);
  assert.equal([...combined.matchAll(/🙂/g)].length, 5000);
});
