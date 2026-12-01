// 评测模块:用例定义(TestCase)、内置用例,以及跑分执行器(BenchmarkRunner)。
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { AgentEngine } from "../engine/loop";
import { Session } from "../engine/session";
import type { LLMProvider } from "../provider";
import { CostTracker } from "../provider/tracker";
import { BashTool } from "../tools/bash";
import { EditFileTool } from "../tools/edit_file";
import { ApprovalMiddleware } from "../tools/middleware";
import { ReadFileTool } from "../tools/read_file";
import { RegistryImpl } from "../tools/registry";
import { WriteFileTool } from "../tools/write_file";
import type { ApprovalChannel } from "../types/approval";
import type { Context } from "../types/context";
import { Compactor } from "./compactor";

/**
 * 一条评测用例：靶机准备（setup）→ 考题（taskPrompt）→ 判卷（validate）。
 * 所有脚本都以用例专属的干净工作区为 cwd，通过 bash 执行。
 */
export interface TestCase {
  /** 用例唯一标识，同时用于工作区目录名与会话标识，只能包含字母、数字、下划线和短横线 */
  id: string;
  name: string;
  /** 可选的靶机准备脚本，在 Agent 开工前执行；退出码非 0 视为用例失败 */
  setupScript?: string;
  /** 发给 Agent 的任务指令 */
  taskPrompt: string;
  /** 允许 Agent 执行的最大轮数，超出仍未收工即判失败 */
  maxTurns: number;
  /** Agent 收工后执行的判卷脚本，退出码为 0 才算通过 */
  validateScript: string;
}

export const BENCHMARK_CASES: TestCase[] = [
  {
    id: "test_001_edit",
    name: "测试模糊替换工具的准确性",
    // 准备靶机：生成一个版本号待修改的 json 文件
    setupScript: `echo '{"name": "tiny-claw", "version": "v1.0.0"}' > config.json`,
    // 考题：要求修改版本号
    taskPrompt:
      "当前目录下有一个 config.json。请你使用 edit_file 工具，将其中的 version 从 v1.0.0 改为 v2.0.0。不要做其他多余操作。",
    maxTurns: 5,
    // 判卷脚本：版本号已改为 v2.0.0，且 name 字段没有被误伤
    validateScript: `grep -q '"version": "v2.0.0"' config.json && grep -q '"name": "tiny-claw"' config.json`,
  },
  {
    id: "test_002_multiply",
    name: "测试从零创建代码文件的能力",
    // 考题：固定文件名与导出方式，判卷脚本才能确定地加载到它
    taskPrompt:
      "请在当前目录下创建一个 multiply.mjs 文件，使用 ES Module 的命名导出方式导出一个名为 multiply 的函数：接收两个数字参数，返回它们的乘积。不要做其他多余操作。",
    maxTurns: 6,
    // 判卷脚本：真正导入并调用 multiply，覆盖正数、负数、零和小数
    validateScript: `node --input-type=module -e '
import assert from "node:assert/strict";
import { multiply } from "./multiply.mjs";
assert.equal(multiply(6, 7), 42);
assert.equal(multiply(-3, 5), -15);
assert.equal(multiply(0, 99), 0);
assert.equal(multiply(2.5, 4), 10);
'`,
  },
];

// ==========================================
// 跑分执行器:为每条用例准备干净工作区 → 靶机准备 → 装配引擎 → Agent 干活 → 判卷。
// ==========================================

/** 用例失败所处的阶段:靶机准备 / Agent 执行 / 判卷 */
export type FailedStage = "setup" | "agent" | "validate";

const STAGE_LABELS: Record<FailedStage, string> = {
  setup: "靶机准备",
  agent: "Agent 执行",
  validate: "判卷",
};

export interface CaseResult {
  id: string;
  name: string;
  passed: boolean;
  failedStage?: FailedStage;
  reason?: string;
  /** 保留下来的现场目录;用例通过且未要求保留时已清理,此字段为空 */
  workDir?: string;
  durationMs: number;
  llmCalls: number;
  totalTokens: number;
  cost: number;
}

export interface BenchmarkRunnerOptions {
  /** 底层模型 Provider;每条用例会各自包一层 CostTracker 独立计费 */
  provider: LLMProvider;
  modelName: string;
  /** 评测无人值守,危险操作的放行策略由调用方决定 */
  approvalChannel: ApprovalChannel;
  /** 通过的用例也保留工作区;失败的用例始终保留现场 */
  keepWorkDir?: boolean;
}

export class BenchmarkRunner {
  constructor(private readonly options: BenchmarkRunnerOptions) {}

  /** 依次运行全部用例;单条用例失败不影响后续用例,任务被取消时提前结束 */
  async run(ctx: Context, cases: TestCase[]): Promise<CaseResult[]> {
    validateCases(cases);
    const results: CaseResult[] = [];
    for (const [index, testCase] of cases.entries()) {
      if (ctx.signal.aborted) break;
      console.log(
        `\n========== [${index + 1}/${cases.length}] ${testCase.id} ${testCase.name} ==========`,
      );
      const result = await this.runCase(ctx, testCase);
      console.log(
        result.passed
          ? `\n✅ [${testCase.id}] 通过`
          : `\n❌ [${testCase.id}] 失败（${STAGE_LABELS[result.failedStage!]}）：${result.reason}\n   现场保留在: ${result.workDir}`,
      );
      results.push(result);
    }
    return results;
  }

  private async runCase(ctx: Context, testCase: TestCase): Promise<CaseResult> {
    const startedAt = performance.now();
    // 1. 绝对干净的工作区:系统临时目录下的全新目录,不继承任何仓库的 AGENTS.md、.claw 或 git 状态
    const workDir = realpathSync(
      mkdtempSync(path.join(os.tmpdir(), `claw-bench-${testCase.id}-`)),
    );
    console.log(`[Benchmark] 工作区: ${workDir}`);
    const tracker = new CostTracker(this.options.provider, this.options.modelName);

    const failure = await this.attempt(ctx, testCase, workDir, tracker);

    const keep = failure !== undefined || this.options.keepWorkDir === true;
    if (!keep) rmSync(workDir, { recursive: true, force: true });
    return {
      id: testCase.id,
      name: testCase.name,
      passed: failure === undefined,
      ...(failure ? { failedStage: failure.stage, reason: failure.reason } : {}),
      ...(keep ? { workDir } : {}),
      durationMs: Math.round(performance.now() - startedAt),
      llmCalls: tracker.totalCalls,
      totalTokens: tracker.totalPromptTokens + tracker.totalCompletionTokens,
      cost: tracker.totalInputCost + tracker.totalOutputCost,
    };
  }

  /** 走完一条用例的三个阶段;返回 undefined 表示通过,否则返回失败阶段与原因 */
  private async attempt(
    ctx: Context,
    testCase: TestCase,
    workDir: string,
    tracker: CostTracker,
  ): Promise<{ stage: FailedStage; reason: string } | undefined> {
    // 脚本复用 BashTool:与 Agent 的 bash 同一套超时、杀进程组与输出截断;不经过 registry,因此不触发审批
    const shell = new BashTool(workDir);

    // 2. 靶机准备(可选)
    if (testCase.setupScript) {
      try {
        await shell.execute(ctx, { command: testCase.setupScript });
      } catch (error) {
        return { stage: "setup", reason: describeError(error) };
      }
    }

    // 3. 装配一个全新的 AgentEngine,与 main.ts 保持一致;关闭 Thinking 与 Plan Mode,避免向工作区写入 PLAN.md / TODO.md
    const registry = new RegistryImpl();
    registry.registerTool(new ReadFileTool(workDir));
    registry.registerTool(new WriteFileTool(workDir));
    registry.registerTool(new BashTool(workDir));
    registry.registerTool(new EditFileTool(workDir));
    registry.use(new ApprovalMiddleware(this.options.approvalChannel));
    const engine = new AgentEngine(tracker, registry, false, false, 20, new Compactor(12000, 4));
    const session = new Session(`bench_${testCase.id}`, workDir);
    tracker.bindSession(session);

    // 4. 让引擎开始干活;超出 maxTurns 时引擎会抛错,直接判失败,不再判卷
    try {
      await engine.run(ctx, session, testCase.taskPrompt, { maxTurns: testCase.maxTurns });
    } catch (error) {
      return { stage: "agent", reason: describeError(error) };
    }

    // 5. 验证成果:判卷脚本退出码为 0 才算通过
    try {
      await shell.execute(ctx, { command: testCase.validateScript });
    } catch (error) {
      return { stage: "validate", reason: describeError(error) };
    }
    return undefined;
  }
}

function validateCases(cases: TestCase[]): void {
  const seen = new Set<string>();
  for (const testCase of cases) {
    if (!/^[A-Za-z0-9_-]{1,64}$/.test(testCase.id)) {
      throw new Error(`用例标识无效：${testCase.id}，须为 1–64 位字母、数字、下划线或短横线`);
    }
    if (seen.has(testCase.id)) throw new Error(`用例标识重复：${testCase.id}`);
    seen.add(testCase.id);
    if (!testCase.taskPrompt.trim()) throw new Error(`用例 ${testCase.id} 缺少任务指令`);
    if (!testCase.validateScript.trim()) throw new Error(`用例 ${testCase.id} 缺少判卷脚本`);
    if (!Number.isSafeInteger(testCase.maxTurns) || testCase.maxTurns < 1) {
      throw new Error(`用例 ${testCase.id} 的最大轮数必须是正整数`);
    }
  }
}

function describeError(error: unknown): string {
  if (!(error instanceof Error)) return "未知错误";
  return error.cause instanceof Error ? `${error.message}：${error.cause.message}` : error.message;
}

/** 生成成绩单文本:逐条用例的结果与资源消耗,以及总通过率 */
export function formatReport(results: CaseResult[]): string {
  const passed = results.filter((result) => result.passed).length;
  const lines = ["========== Benchmark 成绩单 =========="];
  for (const result of results) {
    lines.push(
      `${result.passed ? "✅" : "❌"} ${result.id}  ${result.name}  |  ` +
        `耗时 ${(result.durationMs / 1000).toFixed(1)}s，模型调用 ${result.llmCalls} 次，` +
        `${result.totalTokens} Tokens，¥${result.cost.toFixed(6)}`,
    );
    if (!result.passed) {
      lines.push(`   失败阶段: ${STAGE_LABELS[result.failedStage!]}`);
      lines.push(`   失败原因: ${result.reason?.replace(/\n/g, "\n             ")}`);
      lines.push(`   现场目录: ${result.workDir}`);
    }
  }
  const rate = results.length > 0 ? ((passed / results.length) * 100).toFixed(1) : "0.0";
  lines.push(`通过率: ${passed}/${results.length} (${rate}%)`);
  return lines.join("\n");
}
