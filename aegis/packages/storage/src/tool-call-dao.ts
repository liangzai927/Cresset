/**
 * 工具调用 DAO（M4a 阶段 D）
 *
 * 每次 ToolBroker 调用都落一条摘要：工具名、输入哈希、结果、耗时。
 * 刻意不存输入原文与 stdout/stderr —— 它们可能含文件内容、命令参数或凭据；
 * 证据链只需要"用同一输入调用过、结果是这个"。
 */
import { randomUUID } from "node:crypto";
import { type ToolCall, ToolCallOutcomeSchema, ToolCallSchema } from "@aegis/contracts";
import { z } from "zod";
import type { Db } from "./db.js";
import { rowOf, rowsOf } from "./rows.js";

/** 创建工具调用记录的入参校验 */
export const CreateToolCallInputSchema = z
  .object({
    employeeId: z.string().min(1),
    workItemId: z.string().min(1),
    tool: z.string().min(1).max(100),
    inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
    outcome: ToolCallOutcomeSchema,
    durationMs: z.number().int().nonnegative(),
    error: z.string().max(2_000).nullable().optional(),
  })
  .strict();

/** 创建工具调用记录的入参 */
export type CreateToolCallInput = z.input<typeof CreateToolCallInputSchema>;

interface ToolCallRow {
  id: string;
  employee_id: string;
  work_item_id: string;
  tool: string;
  input_sha256: string;
  outcome: string;
  duration_ms: number;
  error: string | null;
  created_at: number;
}

const SELECT_COLUMNS = `id, employee_id, work_item_id, tool, input_sha256, outcome,
  duration_ms, error, created_at`;

function fromRow(row: ToolCallRow): ToolCall {
  return ToolCallSchema.parse({
    id: row.id,
    employeeId: row.employee_id,
    workItemId: row.work_item_id,
    tool: row.tool,
    inputSha256: row.input_sha256,
    outcome: row.outcome,
    durationMs: row.duration_ms,
    error: row.error,
    createdAt: row.created_at,
  });
}

/** 工具调用 DAO */
export class ToolCallDao {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 记录一次工具调用；employee/work_item 不存在由外键拒绝 */
  create(rawInput: CreateToolCallInput): ToolCall {
    const input = CreateToolCallInputSchema.parse(rawInput);
    const id = randomUUID();
    const at = this.#now();

    this.#db
      .prepare(
        `INSERT INTO tool_call
           (id, employee_id, work_item_id, tool, input_sha256, outcome,
            duration_ms, error, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.employeeId,
        input.workItemId,
        input.tool,
        input.inputSha256,
        input.outcome,
        input.durationMs,
        input.error ?? null,
        at,
      );

    const created = this.getById(id);
    if (!created) throw new Error(`工具调用创建后无法读回：${id}`);
    return created;
  }

  getById(id: string): ToolCall | null {
    const row = rowOf<ToolCallRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM tool_call WHERE id = ?`),
      id,
    );
    return row ? fromRow(row) : null;
  }

  /** 按发生顺序返回一个任务的全部工具调用 */
  listByWorkItem(workItemId: string): ToolCall[] {
    const rows = rowsOf<ToolCallRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM tool_call
        WHERE work_item_id = ? ORDER BY created_at ASC, rowid ASC`),
      workItemId,
    );
    return rows.map(fromRow);
  }

  /** 统计任务已发生的工具调用次数（预算检查用） */
  countByWorkItem(workItemId: string): number {
    const row = rowOf<{ total: number }>(
      this.#db.prepare(`SELECT COUNT(*) AS total FROM tool_call WHERE work_item_id = ?`),
      workItemId,
    );
    return row?.total ?? 0;
  }

  /** 删除一个任务的工具调用记录；重试开始新尝试时使用，预算流水不受影响 */
  deleteByWorkItem(workItemId: string): number {
    const result = this.#db.prepare("DELETE FROM tool_call WHERE work_item_id = ?").run(workItemId);
    return Number(result.changes);
  }
}
