// Benchmark 入口:逐条运行评测用例并输出成绩单;有用例失败时以非零状态码退出。
import { existsSync } from "node:fs";
import path from "node:path";
import { loadEnvFile } from "node:process";
import { BENCHMARK_CASES, BenchmarkRunner, formatReport } from "../context/benchmark";
import { DEEPSEEK_DEFAULT_MODEL, OpenAIProvider } from "../provider/openai";
import type { Context } from "../types/context";
import { AutoApprovalChannel } from "./approval";

const HELP = `Tiny Claw Benchmark：在干净的临时工作区里逐条运行评测用例

用法：pnpm bench [选项] [用例标识...]

  -h, --help          查看帮助
      --list          列出全部用例后退出
      --keep          通过的用例也保留工作区（失败的用例始终保留现场）
      --auto-approve  自动放行危险操作审批（默认自动拒绝）

不指定用例标识时运行全部用例。
运行前设置 LLM_API_KEY，可选 LLM_BASE_URL、LLM_MODEL；也可使用启动目录的 .env。`;

async function main(): Promise<void> {
  const caseIds: string[] = [];
  let keep = false;
  let autoApprove = false;
  for (const arg of process.argv.slice(2)) {
    if (arg === "--help" || arg === "-h") {
      console.log(HELP);
      return;
    }
    if (arg === "--list") {
      for (const testCase of BENCHMARK_CASES) console.log(`${testCase.id}  ${testCase.name}`);
      return;
    }
    if (arg === "--keep") keep = true;
    else if (arg === "--auto-approve") autoApprove = true;
    else if (arg.startsWith("-")) throw new Error(`未知选项：${arg}，请使用 --help 查看帮助`);
    else caseIds.push(arg);
  }

  const unknown = caseIds.filter((id) => !BENCHMARK_CASES.some((testCase) => testCase.id === id));
  if (unknown.length > 0) {
    throw new Error(`未找到用例：${unknown.join("、")}，请使用 --list 查看全部用例`);
  }
  const cases =
    caseIds.length > 0
      ? BENCHMARK_CASES.filter((testCase) => caseIds.includes(testCase.id))
      : BENCHMARK_CASES;

  // 加载启动目录下的 .env 环境变量配置
  const envPath = path.join(process.cwd(), ".env");
  if (existsSync(envPath)) {
    try {
      loadEnvFile(envPath);
    } catch (error) {
      throw new Error("无法加载启动目录的 .env 配置", { cause: error });
    }
  }

  const runner = new BenchmarkRunner({
    provider: OpenAIProvider.fromEnv(),
    modelName: process.env.LLM_MODEL || DEEPSEEK_DEFAULT_MODEL,
    approvalChannel: new AutoApprovalChannel(autoApprove),
    keepWorkDir: keep,
  });

  const controller = new AbortController();
  const cancel = () => controller.abort();
  process.on("SIGINT", cancel);
  const ctx: Context = { signal: controller.signal };

  try {
    const results = await runner.run(ctx, cases);
    console.log(`\n${formatReport(results)}`);
    if (controller.signal.aborted) throw new Error("评测已被用户取消");
    if (results.some((result) => !result.passed)) process.exitCode = 1;
  } finally {
    process.off("SIGINT", cancel);
  }
}

main().catch((err: unknown) => {
  let reason = err instanceof Error ? err.message : "未知错误";
  if (err instanceof Error && err.cause instanceof Error) reason += `：${err.cause.message}`;
  console.error(`\n评测失败：${reason}`);
  process.exitCode = 1;
});
