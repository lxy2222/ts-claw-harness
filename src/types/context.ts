/** 对应 Go 的 context.Context:贯穿一次调用链的取消信号与请求元信息 */
export interface Context {
  signal: AbortSignal;
  requestId?: string;
  /** 链路追踪上下文：挂载当前活跃的父级 Span（供 startSpan 自动构建树形调用链） */
  activeSpan?: unknown;
}
