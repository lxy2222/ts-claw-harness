// main loop of the engine
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { Compactor } from "../context/compactor";
import { PromptComposer } from "../context/composer";
import { RecoveryManager } from "../context/recovery";
import { Reminder } from "../context/reminder";
import { endSpan, exportToJsonFile, type LLMProvider, startSpan } from "../provider";
import type { ToolRegistry } from "../tools/registry";
import type { Context } from "../types/context";
import type { Message, ToolCall, ToolDefinition, ToolResult } from "../types/message";
import { globalSessionMgr, Session } from "./session";

const DEFAULT_WORKING_MEMORY_LIMIT = 20;
const DEFAULT_COMPACTOR_MAX_CHARS = 12000;
const DEFAULT_COMPACTOR_RETAIN_MSGS = 4;

export interface RunOptions {
  maxTurns?: number;
  onTextDelta?: (text: string) => void;
}

interface ExecutionOutcome {
  observation: Message;
  rawResult: ToolResult;
}

function assertActive(ctx: Context): void {
  if (ctx.signal.aborted) throw new Error("任务已被用户取消");
}

function buildPlanningInstruction(tools: ToolDefinition[], planMode: boolean): string {
  const toolList =
    tools.length > 0
      ? tools.map((tool) => `- ${tool.name}: ${tool.description}`).join("\n")
      : "（当前没有可用工具）";
  return [
    "【规划阶段】请先分析任务，并写出下一步的行动计划。",
    ...(planMode
      ? [
          "当前已开启 Plan Mode：请对照 PLAN.md 与 TODO.md 的状态，明确当前处于 STEP 1（环境嗅探/建档）、STEP 2（单步执行与实时打勾 `- [x]`）还是 STEP 3（迷失自救）。",
        ]
      : []),
    "在下一阶段你可以调用以下工具：",
    toolList,
    "要求：",
    "1. 本阶段只做规划，不要调用工具，也不要假装执行命令或编造工具的返回结果。",
    "2. 只能使用上面列出的工具，说明打算调用哪个工具以及传入什么参数。",
    "3. 如果已有的信息足以完成任务，直接说明可以给出最终答复。",
  ].join("\n");
}

export class AgentEngine {
  private readonly compactor: Compactor;
  private readonly recovery: RecoveryManager;
  private readonly reminder: Reminder;

  /**
   * 历史由 Session 保存。工具注册表可能绑定工作区，因此每个工作区分别装配引擎和工具。
   */
  constructor(
    private provider: LLMProvider,
    private registry: ToolRegistry,
    public enableThinking: boolean = false,
    public planMode: boolean = false,
    private readonly workingMemoryLimit: number = DEFAULT_WORKING_MEMORY_LIMIT,
    compactor?: Compactor,
    recovery?: RecoveryManager,
    reminder?: Reminder,
  ) {
    this.compactor =
      compactor ?? new Compactor(DEFAULT_COMPACTOR_MAX_CHARS, DEFAULT_COMPACTOR_RETAIN_MSGS);
    this.recovery = recovery ?? new RecoveryManager();
    this.reminder = reminder ?? new Reminder();
  }

  /**
   * 驱动一个 Session 运行 ReAct 闭环：
   * 推荐 engine.run(ctx, session, userPrompt)：输入与整轮执行在同一会话锁内。
   * engine.run(ctx, session) 保留供已装载输入的单一调用方使用。
   */
  async run(
    ctx: Context,
    sessionOrPrompt: Session | string,
    maybeUserPrompt?: string,
    options: RunOptions = {},
  ): Promise<void> {
    assertActive(ctx);
    const maxTurns = options.maxTurns ?? 20;
    if (!Number.isSafeInteger(maxTurns) || maxTurns < 1) {
      throw new Error("最大轮数必须是正整数");
    }

    const session =
      sessionOrPrompt instanceof Session
        ? sessionOrPrompt
        : globalSessionMgr.getOrCreate("default", process.cwd());

    const userPrompt = typeof sessionOrPrompt === "string" ? sessionOrPrompt : maybeUserPrompt;

    // 使用会话级异步串行锁（OpenClaw Lane 模式），保证同一 Session 同一时刻只跑一个 Turn 循环
    await session.withTurnLock(async () => {
      assertActive(ctx);
      if (userPrompt !== undefined) {
        session.append({ role: "user", content: userPrompt });
      }
      console.log(
        `[Engine] 唤醒会话 [${session.id}]，锁定工作区: ${session.workDir} (PlanMode=${this.planMode}, Thinking=${this.enableThinking})`,
      );

      // 1. 创建 Root Span：记录整个 Session 本次运行的完整树形调用链
      const { span: rootSpan, ctx: rootCtx } = startSpan(ctx, "AgentSessionRun");
      rootSpan.addAttribute("session.id", session.id);
      rootSpan.addAttribute("session.workDir", session.workDir);
      rootSpan.addAttribute("engine.planMode", this.planMode);
      rootSpan.addAttribute("engine.enableThinking", this.enableThinking);
      rootSpan.addAttribute("engine.maxTurns", maxTurns);
      if (userPrompt !== undefined) {
        rootSpan.addAttribute("user.prompt", userPrompt);
      }

      try {
        // 根据当前 Session 绑定的物理工作区和 planMode 开关动态创建 PromptComposer
        const composer = new PromptComposer(session.workDir, this.planMode);

        // 每次 run 启动时重置死循环检测计数器
        this.reminder.reset();

        // 防止模型在 TODO.md 尚未全部打勾时中途偷懒退出的最大督促次数
        let todoRemindCount = 0;
        const maxTodoReminders = 3;

        for (let turn = 0; turn < maxTurns; turn++) {
          assertActive(rootCtx);

          // 2. 创建每一轮 Turn 的子节点 Span，自动挂载在 rootSpan.children 下
          const { span: turnSpan, ctx: turnCtx } = startSpan(rootCtx, `Turn_${turn + 1}`);
          turnSpan.addAttribute("turn.index", turn + 1);

          try {
            const availableTools = this.registry.getAvailableTools();

            // System Prompt 永远置顶，且每轮重新 build() 以同步磁盘上最新的 TODO.md 状态
            const systemMessage = composer.build();

            // Phase 1: 慢思考阶段 (Thinking) - 剥夺工具，强制规划
            if (this.enableThinking) {
              const workingMemory = session.getWorkingMemory(this.workingMemoryLimit);
              const planningInstruction: Message = {
                role: "user",
                content: buildPlanningInstruction(availableTools, this.planMode),
              };
              const thinkContext = this.compactor.compact([
                systemMessage,
                ...workingMemory,
                planningInstruction,
              ]);

              // 3. 创建 Thinking 叶子节点 Span，自动挂载在 turnSpan.children 下
              const { span: thinkSpan, ctx: thinkSpanCtx } = startSpan(
                turnCtx,
                "LLM:Thinking",
              );
              thinkSpan.addAttribute("llm.phase", "thinking");
              thinkSpan.addAttribute("llm.contextMessageCount", thinkContext.length);

              let thinkResp: Message;
              try {
                thinkResp = await this.provider.generate(thinkSpanCtx, thinkContext, []);
                if (thinkResp.usage) {
                  thinkSpan.addAttribute("llm.promptTokens", thinkResp.usage.promptTokens);
                  thinkSpan.addAttribute("llm.completionTokens", thinkResp.usage.completionTokens);
                  thinkSpan.addAttribute("llm.totalTokens", thinkResp.usage.totalTokens);
                }
                endSpan(thinkSpan);
              } catch (error) {
                thinkSpan.addAttribute("llm.isError", true);
                thinkSpan.addAttribute(
                  "llm.error",
                  error instanceof Error ? error.message : String(error),
                );
                endSpan(thinkSpan);
                assertActive(turnCtx);
                throw new Error("规划阶段生成失败", { cause: error });
              }
              assertActive(turnCtx);

              if (thinkResp.content || thinkResp.reasoningContent) {
                console.log(`\n🧠 [思考规划]:\n${thinkResp.content}\n`);
                session.append({
                  role: "assistant",
                  content: thinkResp.content,
                  ...(thinkResp.reasoningContent
                    ? { reasoningContent: thinkResp.reasoningContent }
                    : {}),
                });
              }
            }

            // Phase 2: 行动阶段 (Action) - 从 Session 提取短期工作记忆 (Working Memory)
            const actionWorkingMemory = session.getWorkingMemory(this.workingMemoryLimit);

            // 在发起大模型推理前，调用 Compactor 对上下文进行压缩（远期 Full Masking + 近期 Head-Tail Truncation）
            const actionContext = this.compactor.compact([systemMessage, ...actionWorkingMemory]);

            // 4. 创建 Action 叶子节点 Span，自动挂载在 turnSpan.children 下
            const { span: actionSpan, ctx: actionSpanCtx } = startSpan(turnCtx, "LLM:Action");
            actionSpan.addAttribute("llm.phase", "action");
            actionSpan.addAttribute("llm.contextMessageCount", actionContext.length);
            actionSpan.addAttribute("llm.availableToolsCount", availableTools.length);

            let actionResp: Message;
            try {
              actionResp = await this.provider.generate(
                actionSpanCtx,
                actionContext,
                availableTools,
                options.onTextDelta ? { onTextDelta: options.onTextDelta } : undefined,
              );
              if (actionResp.usage) {
                actionSpan.addAttribute("llm.promptTokens", actionResp.usage.promptTokens);
                actionSpan.addAttribute("llm.completionTokens", actionResp.usage.completionTokens);
                actionSpan.addAttribute("llm.totalTokens", actionResp.usage.totalTokens);
              }
              actionSpan.addAttribute(
                "llm.toolCallCount",
                actionResp.toolCalls?.length ?? 0,
              );
              if (actionResp.toolCalls && actionResp.toolCalls.length > 0) {
                actionSpan.addAttribute(
                  "llm.requestedTools",
                  actionResp.toolCalls.map((tc) => tc.name),
                );
              }
              endSpan(actionSpan);
            } catch (error) {
              actionSpan.addAttribute("llm.isError", true);
              actionSpan.addAttribute(
                "llm.error",
                error instanceof Error ? error.message : String(error),
              );
              endSpan(actionSpan);
              assertActive(turnCtx);
              throw new Error("行动阶段生成失败", { cause: error });
            }
            assertActive(turnCtx);

            const ids = actionResp.toolCalls?.map((call) => call.id) ?? [];
            if (ids.some((id) => !id) || new Set(ids).size !== ids.length) {
              throw new Error("模型返回的工具调用标识为空或重复，已停止执行");
            }

            session.append(actionResp);

            if (!options.onTextDelta) {
              console.log(`\n🤖 Agent 回复:\n\n${actionResp.content || ""}`);
            } else if (actionResp.content) {
              process.stdout.write("\n");
            }

            const toolCalls = actionResp.toolCalls;
            if (!toolCalls || toolCalls.length === 0) {
              // 【Plan Mode 防半途而废守卫】：如果开启了 planMode，且工作区 TODO.md 中仍有未勾选的 `- [ ]`，
              // 自动督促模型继续完成或更新 TODO.md，而不是直接退出循环烂尾！
              if (
                this.planMode &&
                todoRemindCount < maxTodoReminders &&
                this.hasUnfinishedTodos(session.workDir)
              ) {
                todoRemindCount++;
                turnSpan.addAttribute("turn.planModeReminderTriggered", todoRemindCount);
                console.log(
                  `\n[Engine][PlanMode 守卫] ⚠️ 检测到 TODO.md 仍有未完成项 (- [ ])，触发第 ${todoRemindCount}/${maxTodoReminders} 次自动督促...`,
                );
                session.append({
                  // 内部守卫指令不构成新的用户任务，避免工作记忆从提醒处切断原始要求。
                  role: "system",
                  content:
                    "[系统守卫提醒] 检测到工作区 TODO.md 中仍然存在未完成的 `- [ ]` 任务项。请继续调用工具完成剩余步骤，并在每完成一步后使用 edit_file 将对应的 `- [ ]` 更新为 `- [x]`，直到全部完成！",
                });
                continue;
              }
              if (this.planMode && this.hasUnfinishedTodos(session.workDir)) {
                throw new Error("任务清单仍有未完成项，已达到提醒上限，请检查阻塞原因后继续");
              }
              turnSpan.addAttribute("turn.completedTask", true);
              rootSpan.addAttribute("run.totalTurnsExecuted", turn + 1);
              rootSpan.addAttribute("run.status", "completed");
              return;
            }

            turnSpan.addAttribute(
              "turn.toolsInvoked",
              toolCalls.map((tc) => tc.name),
            );

            // 5. 将 turnCtx 传入 executeAndObserve -> registry.executeTool，使每个工具调用 Span 自动挂载在当前 Turn 下
            const outcomes = await Promise.all(
              toolCalls.map((toolCall) => this.executeAndObserve(turnCtx, toolCall)),
            );

            // 1. 先将所有带 toolCallId 的工具观察结果追加进 Session（满足大模型 API 要求每个 toolCall 必须紧跟 toolResult 的协议约束）
            session.append(...outcomes.map((o) => o.observation));

            // 2. 运行 Reminder 死循环检测：若连续失败达到阈值，在所有 toolResult 之后追加一条高权重的 Role.User 元认知警告消息
            for (let i = 0; i < toolCalls.length; i++) {
              const call = toolCalls[i]!;
              const outcome = outcomes[i]!;
              const warningMsg = this.reminder.analyzeAndRemind(call, outcome.rawResult);
              if (warningMsg) {
                turnSpan.addAttribute("turn.doomLoopWarningTriggered", call.name);
                session.append(warningMsg);
              }
            }

            assertActive(turnCtx);
          } finally {
            endSpan(turnSpan);
          }
        }
        rootSpan.addAttribute("run.status", "max_turns_exceeded");
        throw new Error(`任务已达到最大执行轮数（${maxTurns}），请检查执行记录后继续`);
      } catch (error) {
        rootSpan.addAttribute("run.isError", true);
        rootSpan.addAttribute(
          "run.error",
          error instanceof Error ? error.message : String(error),
        );
        throw error;
      } finally {
        // 汇总当前 Session 的累计 Token 与成本指标到 Root Span
        const metrics = session.getMetricsSummary();
        rootSpan.addAttributes({
          "session.totalPromptTokens": metrics.totalPromptTokens,
          "session.totalCompletionTokens": metrics.totalCompletionTokens,
          "session.totalTokens": metrics.totalTokens,
          "session.totalCostUSD": Number(metrics.totalCost.toFixed(6)),
        });
        endSpan(rootSpan);
        const traceFilePath = path.join(
          session.workDir,
          ".claw",
          "traces",
          `trace-${session.id}-${rootSpan.traceId}.json`,
        );
        exportToJsonFile(rootSpan, traceFilePath);
      }
    });
  }

  /**
   * 拉起一个完全物理隔离的子智能体循环 (Sub-Agent Loop)
   *
   * 设计约束：
   * 1. 防偷懒系统提示词：严厉警告必须调用工具实地探测，严禁凭空猜测；
   * 2. 限制最大轮数 (默认 10 轮)，防止无限消耗；
   * 3. 极速响应：强制关闭慢思考 (enableThinking = false)，直接预测行动；
   * 4. 权限隔离：只可使用传入的 subRegistry（如只读工具列表）；
   * 5. 退出条件：当 toolCalls 数量为 0 时，说明 Sub-Agent 完成了总结汇报，直接将其 content 返回给主 Agent；
   * 6. 并行可见：每次调用使用独立的 subAgentId 前缀打印日志，方便用户在终端观察多个 Sub-Agent 并行探索。
   */
  async runSubAgent(
    ctx: Context,
    directive: string,
    subRegistry: ToolRegistry,
    maxSubTurns: number = 10,
  ): Promise<string> {
    assertActive(ctx);
    const subId = `SubAgent-${Math.random().toString(36).slice(2, 6)}`;
    const availableTools = subRegistry.getAvailableTools();
    const toolNames = availableTools.map((t) => t.name).join(", ") || "无";

    console.log(`\n  🛸 [${subId}] 子智能体已唤醒! 专项指令: "${directive}" (可用工具: ${toolNames})`);

    // 如果父级 Context 带有 Tool:subagent 的 Span，SubAgent 的每一轮也会自然挂载在 Tool:subagent 节点下！
    const { span: subRootSpan, ctx: subRootCtx } = startSpan(ctx, subId, {
      "subagent.directive": directive,
      "subagent.maxTurns": maxSubTurns,
      "subagent.availableTools": availableTools.map((t) => t.name),
    });

    const subSystemPrompt: Message = {
      role: "system",
      content: [
        "你是一个专门负责深度探索的探路者 (Explorer Subagent)。你的任务是根据主架构师的指令，在当前工作区内仔细阅读代码、查阅日志，搜集足够的信息。",
        "【核心纪律】",
        "1. 你必须、且只能依靠内置工具（如 bash 的 find/grep，或 read_file）去寻找答案。绝对不允许凭空捏造或猜测！",
        "2. 如果你没有找到确切的答案，你必须继续使用工具深入搜索。",
        "3. 当且仅当你找到了确切的线索后，停止调用工具，直接输出一段纯文本作为你的终极汇报。主架构师会根据你的汇报来做下一步决策。",
      ].join("\n"),
    };

    // 完全隔离的局部消息历史（不写入主 Session，不污染主 Agent 的 Working Memory）
    const subHistory: Message[] = [
      subSystemPrompt,
      { role: "user", content: directive },
    ];

    try {
      for (let turn = 1; turn <= maxSubTurns; turn++) {
        assertActive(subRootCtx);
        console.log(`  🔄 [${subId} | Turn ${turn}/${maxSubTurns}] 正在推理行动...`);

        const { span: subTurnSpan, ctx: subTurnCtx } = startSpan(
          subRootCtx,
          `${subId}_Turn_${turn}`,
          { "turn.index": turn },
        );

        try {
          const { span: subActionSpan, ctx: subActionCtx } = startSpan(
            subTurnCtx,
            "LLM:SubAgentAction",
          );
          // Sub-Agent 要求极速响应：强制关闭慢思考，直接带着 subRegistry 的受限工具列表发起行动推理
          let resp: Message;
          try {
            resp = await this.provider.generate(subActionCtx, subHistory, availableTools);
            if (resp.usage) {
              subActionSpan.addAttribute("llm.promptTokens", resp.usage.promptTokens);
              subActionSpan.addAttribute("llm.completionTokens", resp.usage.completionTokens);
              subActionSpan.addAttribute("llm.totalTokens", resp.usage.totalTokens);
            }
            subActionSpan.addAttribute("llm.toolCallCount", resp.toolCalls?.length ?? 0);
            endSpan(subActionSpan);
          } catch (error) {
            subActionSpan.addAttribute("llm.isError", true);
            endSpan(subActionSpan);
            assertActive(subTurnCtx);
            throw new Error(`[${subId}] 推理失败`, { cause: error });
          }
          assertActive(subTurnCtx);

          subHistory.push(resp);

          const toolCalls = resp.toolCalls;
          // 退出条件：当 Sub-Agent 的 toolCalls 为空（0 个工具调用）时，说明它已经做好了总结汇报！
          if (!toolCalls || toolCalls.length === 0) {
            const report = resp.content || "（子智能体未返回文本结论）";
            console.log(
              `  🎯 [${subId}] 探索完成，向主 Agent 提交总结汇报:\n     ${report.replace(/\n/g, "\n     ")}`,
            );
            subRootSpan.addAttribute("subagent.turnsUsed", turn);
            return report;
          }

          // 并行执行 Sub-Agent 请求的受限工具
          const observations = await Promise.all(
            toolCalls.map(async (tc) => {
              console.log(`  -> [${subId} 🛠️ 调用工具] ${tc.name} 参数: ${tc.arguments}`);
              const res = await subRegistry.executeTool(subTurnCtx, tc);
              if (res.isError) {
                const enhanced = this.recovery.analyzeAndInject(tc.name, res.output);
                console.log(`  -> [${subId} ❌ 失败] ${tc.name}: ${enhanced}`);
                return { role: "user" as const, content: enhanced, toolCallId: tc.id };
              }
              console.log(`  -> [${subId} ✅ 成功] ${tc.name}`);
              return { role: "user" as const, content: res.output, toolCallId: tc.id };
            }),
          );

          subHistory.push(...observations);
        } finally {
          endSpan(subTurnSpan);
        }
      }

      throw new Error(`[${subId}] 已达到子任务最大探索轮数（${maxSubTurns} 轮），未能完成最终汇报。`);
    } finally {
      endSpan(subRootSpan);
    }
  }

  /**
   * 检查工作区下的 TODO.md 是否还存在未完成的 `- [ ]` 任务项
   */
  private hasUnfinishedTodos(workDir: string): boolean {
    const todoPath = path.join(workDir, "TODO.md");
    if (!existsSync(todoPath)) {
      return false;
    }
    try {
      const content = readFileSync(todoPath, "utf8");
      return /^\s*-\s*\[\s\]\s+/m.test(content);
    } catch {
      return false;
    }
  }

  private async executeAndObserve(ctx: Context, toolCall: ToolCall): Promise<ExecutionOutcome> {
    console.log(`\n[🛠️ 调用工具] ${toolCall.name}`);
    console.log(`   参数: ${toolCall.arguments}`);
    let result: ToolResult;
    try {
      result = ctx.signal.aborted
        ? { toolCallId: toolCall.id, output: "任务已取消，未启动此工具", isError: true }
        : await this.registry.executeTool(ctx, toolCall);
    } catch (error) {
      result = {
        toolCallId: toolCall.id,
        output: `工具执行失败：${error instanceof Error ? error.message : "未知错误"}`,
        isError: true,
      };
    }
    if (result.isError) {
      const enhancedError = this.recovery.analyzeAndInject(toolCall.name, result.output);
      console.log(`[❌ 执行失败] ${toolCall.name}`);
      console.log(`   错误: ${enhancedError}`);
      return {
        observation: { role: "user", content: enhancedError, toolCallId: toolCall.id },
        rawResult: result,
      };
    }
    console.log(`[✅ 执行成功] ${toolCall.name}`);
    return {
      observation: { role: "user", content: result.output, toolCallId: toolCall.id },
      rawResult: result,
    };
  }
}
