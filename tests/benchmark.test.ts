import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { AutoApprovalChannel } from "../src/cli/approval";
import {
  BENCHMARK_CASES,
  BenchmarkRunner,
  type CaseResult,
  formatReport,
  type TestCase,
} from "../src/context/benchmark";
import type { LLMProvider } from "../src/provider";
import type { Message } from "../src/types/message";

const ctx = { signal: new AbortController().signal };
const done: Message = { role: "assistant", content: "完成" };

function call(name: string, args: unknown): Message {
  return {
    role: "assistant",
    content: "",
    toolCalls: [{ id: "call_1", name, arguments: JSON.stringify(args) }],
  };
}

/** 按顺序回放预设回复的假模型;回放完后一直重复最后一条 */
function scripted(...replies: Message[]): LLMProvider {
  let index = 0;
  return {
    async generate() {
      return structuredClone(replies[Math.min(index++, replies.length - 1)]!);
    },
  };
}

function runner(provider: LLMProvider, approve = false, keepWorkDir = false): BenchmarkRunner {
  return new BenchmarkRunner({
    provider,
    modelName: "fake",
    approvalChannel: new AutoApprovalChannel(approve),
    keepWorkDir,
  });
}

function builtin(id: string): TestCase {
  const found = BENCHMARK_CASES.find((testCase) => testCase.id === id);
  assert.ok(found, `内置用例 ${id} 不存在`);
  return found;
}

function workDirsOf(id: string): string[] {
  return readdirSync(os.tmpdir()).filter((name) => name.startsWith(`claw-bench-${id}-`));
}

/** 失败或要求保留的现场在测试结束后清掉 */
function cleanup(t: { after: (fn: () => void) => void }, results: CaseResult[]): void {
  t.after(() => {
    for (const result of results) {
      if (result.workDir) rmSync(result.workDir, { recursive: true, force: true });
    }
  });
}

test("内置 edit 用例：Agent 正确修改后通过，并清理工作区", async (t) => {
  const testCase = { ...builtin("test_001_edit"), id: "ut_edit_pass" };
  const results = await runner(
    scripted(
      call("edit_file", {
        path: "config.json",
        old_text: '"version": "v1.0.0"',
        new_text: '"version": "v2.0.0"',
      }),
      done,
    ),
  ).run(ctx, [testCase]);
  cleanup(t, results);

  assert.equal(results.length, 1);
  assert.equal(results[0]!.passed, true);
  assert.equal(results[0]!.llmCalls, 2);
  assert.equal(results[0]!.workDir, undefined);
  assert.deepEqual(workDirsOf("ut_edit_pass"), []);
});

test("内置 edit 用例：Agent 什么都没改时在判卷阶段失败，并保留现场", async (t) => {
  const testCase = { ...builtin("test_001_edit"), id: "ut_edit_noop" };
  const results = await runner(scripted(done)).run(ctx, [testCase]);
  cleanup(t, results);

  const result = results[0]!;
  assert.equal(result.passed, false);
  assert.equal(result.failedStage, "validate");
  assert.ok(result.workDir);
  assert.match(readFileSync(path.join(result.workDir, "config.json"), "utf8"), /v1\.0\.0/);
});

test("内置乘法用例：判卷脚本真正调用函数，正确实现通过、错误实现失败", async (t) => {
  const testCase = builtin("test_002_multiply");
  const write = (body: string) =>
    scripted(call("write_file", { path: "multiply.mjs", content: body }), done);

  const good = await runner(write("export function multiply(a, b) {\n  return a * b;\n}\n")).run(
    ctx,
    [{ ...testCase, id: "ut_mul_good" }],
  );
  const bad = await runner(write("export function multiply(a, b) {\n  return a + b;\n}\n")).run(
    ctx,
    [{ ...testCase, id: "ut_mul_bad" }],
  );
  cleanup(t, [...good, ...bad]);

  assert.equal(good[0]!.passed, true);
  assert.equal(bad[0]!.passed, false);
  assert.equal(bad[0]!.failedStage, "validate");
});

test("超出最大轮数判失败且不再判卷；后续用例照常运行", async (t) => {
  const looping: TestCase = {
    id: "ut_max_turns",
    name: "一直调用工具不收工",
    taskPrompt: "测试",
    maxTurns: 2,
    validateScript: "touch validated",
  };
  const next: TestCase = {
    id: "ut_after_failure",
    name: "紧随其后的用例",
    taskPrompt: "测试",
    maxTurns: 2,
    validateScript: "true",
  };
  // 两条用例共用同一个假模型:前两次回复耗尽第一条用例的轮数,第三次回复让第二条用例直接收工
  const provider = scripted(
    call("bash", { command: "echo 1" }),
    call("bash", { command: "echo 2" }),
    done,
  );
  const results = await runner(provider).run(ctx, [looping, next]);
  cleanup(t, results);

  assert.equal(results[0]!.passed, false);
  assert.equal(results[0]!.failedStage, "agent");
  assert.match(results[0]!.reason!, /最大执行轮数/);
  assert.equal(existsSync(path.join(results[0]!.workDir!, "validated")), false);
  assert.equal(results[1]!.passed, true);
});

test("靶机准备失败时不唤醒 Agent", async (t) => {
  const results = await runner(scripted(done)).run(ctx, [
    {
      id: "ut_setup_fail",
      name: "准备脚本失败",
      setupScript: "echo 准备出错 && exit 3",
      taskPrompt: "测试",
      maxTurns: 2,
      validateScript: "true",
    },
  ]);
  cleanup(t, results);

  assert.equal(results[0]!.passed, false);
  assert.equal(results[0]!.failedStage, "setup");
  assert.match(results[0]!.reason!, /退出码 3[\s\S]*准备出错/);
  assert.equal(results[0]!.llmCalls, 0);
});

test("无人值守审批：默认拒绝危险操作，--auto-approve 时放行；--keep 保留通过的现场", async (t) => {
  const testCase: TestCase = {
    id: "ut_approval",
    name: "bash 重定向写 json 会命中审批规则",
    taskPrompt: "测试",
    maxTurns: 3,
    validateScript: "test -f out.json",
  };
  const agent = () => scripted(call("bash", { command: "echo '{}' > out.json" }), done);

  const denied = await runner(agent(), false).run(ctx, [testCase]);
  const approved = await runner(agent(), true, true).run(ctx, [testCase]);
  cleanup(t, [...denied, ...approved]);

  assert.equal(denied[0]!.passed, false);
  assert.equal(denied[0]!.failedStage, "validate");
  assert.equal(approved[0]!.passed, true);
  assert.equal(existsSync(path.join(approved[0]!.workDir!, "out.json")), true);
});

test("用例配置非法时在运行前报错", async () => {
  const base: TestCase = { id: "ut_ok", name: "x", taskPrompt: "x", maxTurns: 1, validateScript: "true" };
  const run = (cases: TestCase[]) => runner(scripted(done)).run(ctx, cases);

  await assert.rejects(run([base, base]), /用例标识重复/);
  await assert.rejects(run([{ ...base, id: "../escape" }]), /用例标识无效/);
  await assert.rejects(run([{ ...base, maxTurns: 0 }]), /最大轮数必须是正整数/);
  await assert.rejects(run([{ ...base, validateScript: " " }]), /缺少判卷脚本/);
  assert.deepEqual(workDirsOf("ut_ok"), []);
});

test("成绩单列出通过率与失败原因", () => {
  const report = formatReport([
    { id: "a", name: "甲", passed: true, durationMs: 1200, llmCalls: 2, totalTokens: 300, cost: 0.0004 },
    {
      id: "b", name: "乙", passed: false, failedStage: "validate", reason: "命令执行失败：退出码 1",
      workDir: "/tmp/claw-bench-b-x", durationMs: 800, llmCalls: 1, totalTokens: 100, cost: 0.0001,
    },
  ]);
  assert.match(report, /✅ a {2}甲/);
  assert.match(report, /❌ b {2}乙/);
  assert.match(report, /失败阶段: 判卷/);
  assert.match(report, /现场目录: \/tmp\/claw-bench-b-x/);
  assert.match(report, /通过率: 1\/2 \(50\.0%\)/);
});
