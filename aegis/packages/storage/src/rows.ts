/**
 * 行映射助手
 *
 * node:sqlite 的 `all()` / `get()` 返回 `Record<string, SQLOutputValue>`，
 * 直接 `as SomeRow[]` 会被 TS 判为"类型不充分重叠"。散落的 `as unknown as` 断言会
 * 掩盖真实的形状错误，因此集中到这两个函数：
 *   - 转换只发生在此处，其余代码拿到的是**已声明的行类型**
 *   - 真正的正确性由 DAO 出口处的 Zod 解码（`TaskSchema.parse` 等）保证
 */
import type { StatementSync } from "node:sqlite";

/** 取多行并转换为我方声明的行类型 */
export function rowsOf<T>(stmt: StatementSync, ...params: unknown[]): T[] {
  return stmt.all(...(params as never[])) as unknown as T[];
}

/** 取单行（无结果返回 undefined） */
export function rowOf<T>(stmt: StatementSync, ...params: unknown[]): T | undefined {
  return stmt.get(...(params as never[])) as unknown as T | undefined;
}

/** 执行写语句并返回影响行数（**幂等裁决的依据**，不要用返回值做真值判断） */
export function runStmt(stmt: StatementSync, ...params: unknown[]): { changes: number } {
  const res = stmt.run(...(params as never[]));
  return { changes: Number(res.changes) };
}

/**
 * 解析 TEXT 列里的 JSON。
 *
 * 为什么要包一层：直接 `JSON.parse` 抛出的 `SyntaxError` 不带列名，
 * 等它穿过 DAO 到达日志时已经无法判断是哪张表、哪一列损坏。
 * 这里补上列名再把原始错误挂到消息里，读取失败仍然抛错（不静默降级）。
 */
export function parseJsonColumn(text: string, column: string): unknown {
  try {
    return JSON.parse(text);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    throw new Error(`数据库列 ${column} 不是合法 JSON：${detail}`);
  }
}
