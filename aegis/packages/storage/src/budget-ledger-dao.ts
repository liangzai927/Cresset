/**
 * 预算流水 DAO（M4a 阶段 D）
 *
 * 每次 token 消耗、金额消耗、时长结算、工具调用都写一条不可变的流水；
 * 汇总值由 SQL `SUM` 算，不在内存里维护"当前已用"，避免重启/并发后对不上。
 */
import { randomUUID } from "node:crypto";
import {
  type BudgetLedger,
  type BudgetLedgerKind,
  BudgetLedgerKindSchema,
  BudgetLedgerSchema,
} from "@aegis/contracts";
import { z } from "zod";
import type { Db } from "./db.js";
import { rowOf, rowsOf } from "./rows.js";

/** 创建预算流水的入参校验 */
export const CreateBudgetLedgerInputSchema = z
  .object({
    employeeId: z.string().min(1),
    workItemId: z.string().min(1),
    kind: BudgetLedgerKindSchema,
    amount: z.number().nonnegative(),
  })
  .strict();

/** 创建预算流水的入参 */
export type CreateBudgetLedgerInput = z.input<typeof CreateBudgetLedgerInputSchema>;

/** 四类预算的汇总值；未发生的维度为 0 */
export type BudgetUsage = Record<BudgetLedgerKind, number>;

interface BudgetLedgerRow {
  id: string;
  employee_id: string;
  work_item_id: string;
  kind: string;
  amount: number;
  at: number;
}

const SELECT_COLUMNS = "id, employee_id, work_item_id, kind, amount, at";

function fromRow(row: BudgetLedgerRow): BudgetLedger {
  return BudgetLedgerSchema.parse({
    id: row.id,
    employeeId: row.employee_id,
    workItemId: row.work_item_id,
    kind: row.kind,
    amount: row.amount,
    at: row.at,
  });
}

/** 预算流水 DAO */
export class BudgetLedgerDao {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 追加一条预算流水；employee/work_item 不存在由外键拒绝 */
  create(rawInput: CreateBudgetLedgerInput): BudgetLedger {
    const input = CreateBudgetLedgerInputSchema.parse(rawInput);
    const id = randomUUID();
    const at = this.#now();

    this.#db
      .prepare(
        `INSERT INTO budget_ledger (id, employee_id, work_item_id, kind, amount, at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.employeeId, input.workItemId, input.kind, input.amount, at);

    const created = this.getById(id);
    if (!created) throw new Error(`预算流水创建后无法读回：${id}`);
    return created;
  }

  getById(id: string): BudgetLedger | null {
    const row = rowOf<BudgetLedgerRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM budget_ledger WHERE id = ?`),
      id,
    );
    return row ? fromRow(row) : null;
  }

  /** 按任务汇总四类预算；没有流水的维度补 0 */
  usageByWorkItem(workItemId: string): BudgetUsage {
    const rows = rowsOf<{ kind: string; total: number }>(
      this.#db.prepare(`SELECT kind, SUM(amount) AS total FROM budget_ledger
        WHERE work_item_id = ? GROUP BY kind`),
      workItemId,
    );
    const usage: BudgetUsage = { token: 0, cost: 0, duration: 0, tool_call: 0 };
    for (const row of rows) {
      const kind = BudgetLedgerKindSchema.parse(row.kind);
      usage[kind] = row.total;
    }
    return usage;
  }

  /** 按员工与起始时间汇总四类预算；用于员工卡片的今日消耗 */
  usageByEmployeeSince(employeeId: string, since: number): BudgetUsage {
    const rows = rowsOf<{ kind: string; total: number }>(
      this.#db.prepare(`SELECT kind, SUM(amount) AS total FROM budget_ledger
        WHERE employee_id = ? AND at >= ? GROUP BY kind`),
      employeeId,
      since,
    );
    const usage: BudgetUsage = { token: 0, cost: 0, duration: 0, tool_call: 0 };
    for (const row of rows) {
      const kind = BudgetLedgerKindSchema.parse(row.kind);
      usage[kind] = row.total;
    }
    return usage;
  }

  /** 按发生顺序返回一个任务的预算流水 */
  listByWorkItem(workItemId: string): BudgetLedger[] {
    const rows = rowsOf<BudgetLedgerRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM budget_ledger
        WHERE work_item_id = ? ORDER BY at ASC, rowid ASC`),
      workItemId,
    );
    return rows.map(fromRow);
  }
}
