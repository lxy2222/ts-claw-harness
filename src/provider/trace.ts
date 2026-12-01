import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { Context } from "../types/context";

/**
 * Span 代表分布式追踪（Trace）树中的一个节点：
 * - Root Span：整个 Session 的一次运行 (AgentEngine.run)
 * - Child Span：每一轮循环 (Turn_1, Turn_2, ...)
 * - Leaf Span：单次慢思考推理 (Thinking)、行动推理 (Action)、或具体的工具调用 (Tool: read_file / bash / subagent)
 */
export class Span {
  public readonly spanId: string;
  public readonly traceId: string;
  public readonly parentSpanId?: string;
  public readonly name: string;
  public readonly startTime: string;
  public endTime?: string;
  /** 持续耗时（毫秒） */
  public duration?: number;
  /** 元数据属性（如 sessionId、workDir、toolName、arguments、tokens 等） */
  public readonly attributes: Record<string, unknown> = {};
  /** 子节点列表，构成完整的树形结构 */
  public readonly children: Span[] = [];

  private readonly startEpochMs: number;

  constructor(name: string, traceId: string, parentSpanId?: string) {
    this.spanId = `span_${randomUUID().slice(0, 8)}`;
    this.traceId = traceId;
    if (parentSpanId !== undefined) {
      this.parentSpanId = parentSpanId;
    }
    this.name = name;
    this.startEpochMs = Date.now();
    this.startTime = new Date(this.startEpochMs).toISOString();
  }

  /**
   * 向当前 Span 添加单个元数据属性（如 session_id, workdir, tool.name, tokens 等）
   */
  addAttribute(key: string, value: unknown): this {
    this.attributes[key] = value;
    return this;
  }

  /**
   * 批量向当前 Span 添加元数据属性
   */
  addAttributes(attrs: Record<string, unknown>): this {
    for (const [k, v] of Object.entries(attrs)) {
      this.attributes[k] = v;
    }
    return this;
  }

  /**
   * 结束当前 Span 计时，自动计算 duration（毫秒）与 endTime
   */
  end(): void {
    if (this.endTime !== undefined) {
      return;
    }
    const endEpochMs = Date.now();
    this.endTime = new Date(endEpochMs).toISOString();
    this.duration = Math.max(0, endEpochMs - this.startEpochMs);
  }

  /**
   * 将整个 Span 树（通常在 Root Span 结束时调用）序列化并保存为 JSON 文件
   */
  exportToJsonFile(filePath: string): void {
    if (this.endTime === undefined) {
      this.end();
    }
    mkdirSync(path.dirname(filePath), { recursive: true });
    const payload = JSON.stringify(this, null, 2);
    writeFileSync(filePath, payload, "utf8");
    console.log(`\n🔍 [Trace] 完整调用链路树已导出至: ${filePath} (TraceID: ${this.traceId})`);
  }
}

/**
 * 开始一个新的 Span 并開始计时：
 * 1. 尝试从 ctx.activeSpan 中寻找是否有 parentSpan；
 * 2. 如果有 parentSpan，将新创建的 span 自动挂载到 parentSpan.children 下，并继承其 traceId；
 * 3. 如果没有 parentSpan，则生成全新的 traceId 作为 Root Span；
 * 4. 返回新创建的 span 以及一个挂载了该 span 作为新 parentSpan 的派生 Context。
 */
export function startSpan(
  ctx: Context,
  name: string,
  initialAttributes?: Record<string, unknown>,
): { span: Span; ctx: Context } {
  const parentSpan = ctx.activeSpan instanceof Span ? ctx.activeSpan : undefined;
  const traceId = parentSpan ? parentSpan.traceId : `trace_${randomUUID().slice(0, 12)}`;
  const span = new Span(name, traceId, parentSpan?.spanId);

  if (initialAttributes) {
    span.addAttributes(initialAttributes);
  }

  if (parentSpan) {
    parentSpan.children.push(span);
  }

  const childCtx: Context = {
    ...ctx,
    activeSpan: span,
  };

  return { span, ctx: childCtx };
}

/**
 * 结束指定的 Span 计时
 */
export function endSpan(span: Span): void {
  span.end();
}

/**
 * 将 Root Span 树序列化导出到指定的 JSON 文件
 */
export function exportToJsonFile(rootSpan: Span, filePath: string): void {
  rootSpan.exportToJsonFile(filePath);
}

/**
 * 从 Context 中获取当前活跃的 Span（若有）
 */
export function getSpanFromContext(ctx: Context): Span | undefined {
  return ctx.activeSpan instanceof Span ? ctx.activeSpan : undefined;
}
