/**
 * 审批记录 DAO（M4a 阶段 F）
 *
 * 审批只持久化“某个高风险动作在等谁、等到什么时候、结果是什么”：
 *   - 同一任务同一动作只允许一个 pending（迁移里的部分唯一索引）；
 *   - 决议用 `WHERE status='pending'` 的条件更新，重复决议不会覆盖历史；
 *   - 审批不保存文件内容，只保存动作描述，避免把敏感正文复制到另一张表。
 */
import { randomUUID } from "node:crypto";
import { type Approval, ApprovalRiskSchema, ApprovalSchema } from "@aegis/contracts";
import { z } from "zod";
import type { Db } from "./db.js";
import { rowOf, rowsOf } from "./rows.js";

/** 创建审批的入参校验 */
export const CreateApprovalInputSchema = z
  .object({
    workItemId: z.string().min(1),
    action: z.string().min(1).max(500),
    risk: ApprovalRiskSchema,
  })
  .strict();

/** 创建审批的入参 */
export type CreateApprovalInput = z.input<typeof CreateApprovalInputSchema>;

/** 终态决议；pending 不是合法参数，避免把“等待”写成决议 */
export const ApprovalDecisionSchema = z.enum(["approved", "rejected", "expired"]);
export type ApprovalDecision = z.infer<typeof ApprovalDecisionSchema>;

interface ApprovalRow {
  id: string;
  work_item_id: string;
  action: string;
  risk: string;
  status: string;
  requested_at: number;
  resolved_at: number | null;
  resolved_by: string | null;
}

const SELECT_COLUMNS = `id, work_item_id, action, risk, status,
  requested_at, resolved_at, resolved_by`;

function fromRow(row: ApprovalRow): Approval {
  return ApprovalSchema.parse({
    id: row.id,
    workItemId: row.work_item_id,
    action: row.action,
    risk: row.risk,
    status: row.status,
    requestedAt: row.requested_at,
    resolvedAt: row.resolved_at,
    resolvedBy: row.resolved_by,
  });
}

/** 审批记录 DAO */
export class ApprovalDao {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /**
   * 创建待审批记录；同一 (task, action) 已有 pending 时复用原记录。
   *
   * 用部分唯一索引兜底并发：两个执行器同时写同一路径，也只会留下一条 pending。
   */
  create(rawInput: CreateApprovalInput): Approval {
    const input = CreateApprovalInputSchema.parse(rawInput);
    const existing = this.findPending(input.workItemId, input.action);
    if (existing) return existing;

    const id = randomUUID();
    this.#db
      .prepare(
        `INSERT INTO approval
           (id, work_item_id, action, risk, status, requested_at, resolved_at, resolved_by)
         VALUES (?, ?, ?, ?, 'pending', ?, NULL, NULL)
         ON CONFLICT DO NOTHING`,
      )
      .run(id, input.workItemId, input.action, input.risk, this.#now());

    const created = this.findPending(input.workItemId, input.action);
    if (!created) throw new Error(`审批创建后无法读回：${input.workItemId}/${input.action}`);
    return created;
  }

  getById(id: string): Approval | null {
    const row = rowOf<ApprovalRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM approval WHERE id = ?`),
      id,
    );
    return row ? fromRow(row) : null;
  }

  /** 按时间顺序返回一个任务的全部审批记录 */
  listByWorkItem(workItemId: string): Approval[] {
    const rows = rowsOf<ApprovalRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM approval
        WHERE work_item_id = ? ORDER BY requested_at ASC, rowid ASC`),
      workItemId,
    );
    return rows.map(fromRow);
  }

  /** 全局待审批列表；按请求时间升序，先来先处理 */
  listPending(limit = 200): Approval[] {
    const rows = rowsOf<ApprovalRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM approval
        WHERE status = 'pending' ORDER BY requested_at ASC, rowid ASC LIMIT ?`),
      limit,
    );
    return rows.map(fromRow);
  }

  /** 查找某个任务/动作的 pending；不存在返回 null */
  findPending(workItemId: string, action: string): Approval | null {
    const row = rowOf<ApprovalRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM approval
        WHERE work_item_id = ? AND action = ? AND status = 'pending' LIMIT 1`),
      workItemId,
      action,
    );
    return row ? fromRow(row) : null;
  }

  /**
   * 决议一个待审批记录；只有 pending 能被决议。
   *
   * 返回 null 表示记录不存在或已被别人决议 —— 调用方必须把它当作
   * “状态已变化”，不能覆盖既有决议。
   */
  resolve(id: string, decision: ApprovalDecision, resolvedBy: string): Approval | null {
    const parsed = ApprovalDecisionSchema.parse(decision);
    const at = this.#now();
    const result = this.#db
      .prepare(
        `UPDATE approval SET status = ?, resolved_at = ?, resolved_by = ?
         WHERE id = ? AND status = 'pending'`,
      )
      .run(parsed, at, resolvedBy.slice(0, 100), id);
    if (Number(result.changes) === 0) return null;
    return this.getById(id);
  }

  /** 过期某个任务的全部 pending（恢复/超时路径使用） */
  expirePendingForWorkItem(workItemId: string): number {
    const at = this.#now();
    const result = this.#db
      .prepare(
        `UPDATE approval SET status = 'expired', resolved_at = ?, resolved_by = 'system'
         WHERE work_item_id = ? AND status = 'pending'`,
      )
      .run(at, workItemId);
    return Number(result.changes);
  }

  /** 统计待审批数量；UI 角标/健康检查用 */
  countPending(): number {
    const row = rowOf<{ n: number }>(
      this.#db.prepare(`SELECT COUNT(*) AS n FROM approval WHERE status = 'pending'`),
    );
    return row?.n ?? 0;
  }
}
