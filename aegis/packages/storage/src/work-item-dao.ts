/**
 * 工作项 DAO（M4a 阶段 A）
 *
 * 工作项是派给某个员工的一项具体任务。本 DAO 只负责持久化与查询；
 * 状态迁移规则、并发领取、预算扣减属于阶段 B/D，不在此层实现。
 *
 * 约定：
 *   - 新建工作项一律 `draft`；进入 `queued` 必须经阶段 B 的状态机；
 *   - `started_at` / `finished_at` / `last_error` 由后续状态迁移方法维护，
 *     本阶段的 `update` 不碰它们，避免"改了内容顺手把生命周期改坏"；
 *   - `employee_id` 外键 ON DELETE CASCADE：员工被删除时任务历史一并清理。
 */
import { randomUUID } from "node:crypto";
import {
  BudgetLimitsSchema,
  type WorkItem,
  WorkItemPrioritySchema,
  WorkItemSchema,
  WorkItemStateSchema,
} from "@aegis/contracts";
import { z } from "zod";
import type { Db } from "./db.js";
import { parseJsonColumn, rowOf, rowsOf } from "./rows.js";

/** 创建工作项的入参校验；id/时间戳/初始状态由 DAO 决定 */
export const CreateWorkItemInputSchema = z
  .object({
    employeeId: z.string().min(1),
    title: z.string().min(1).max(200),
    brief: z.string().max(20_000).optional(),
    priority: WorkItemPrioritySchema.optional(),
    dod: z.array(z.string().min(1).max(500)).max(100).optional(),
    budget: BudgetLimitsSchema.optional(),
  })
  .strict();

/** 创建工作项的入参（调用方视角） */
export type CreateWorkItemInput = z.input<typeof CreateWorkItemInputSchema>;

/** 工作项内容更新的入参校验；不包含 state 与生命周期时间戳 */
export const UpdateWorkItemPatchSchema = z
  .object({
    title: z.string().min(1).max(200).optional(),
    brief: z.string().max(20_000).optional(),
    priority: WorkItemPrioritySchema.optional(),
    dod: z.array(z.string().min(1).max(500)).max(100).optional(),
    budget: BudgetLimitsSchema.optional(),
  })
  .strict();

/** 工作项内容部分更新的入参 */
export type UpdateWorkItemPatch = z.input<typeof UpdateWorkItemPatchSchema>;

/**
 * 工作项状态迁移时允许一并写入的生命周期字段。
 *
 * 只包含由状态机维护的列，工作项内容仍走 `update`，两条写入路径互不覆盖。
 */
export interface WorkItemLifecyclePatch {
  /** 首次进入 running 的时间；重试时由状态机决定是否清空 */
  startedAt?: number | null;
  /** 进入终态（done/failed/cancelled）的时间 */
  finishedAt?: number | null;
  /** 失败摘要；进入 failed 时必须非空，清空用 null */
  lastError?: string | null;
}

/** 工作项列表过滤条件 */
export interface ListWorkItemsFilter {
  /** 只看某个员工的任务 */
  employeeId?: string;
  /** 只看某个状态 */
  state?: WorkItem["state"];
  /** 最大返回条数，默认 200 */
  limit?: number;
}

interface WorkItemRow {
  id: string;
  employee_id: string;
  title: string;
  brief: string;
  state: string;
  priority: string;
  dod_json: string;
  budget_json: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
  last_error: string | null;
  updated_at: number;
}

const SELECT_COLUMNS = `id, employee_id, title, brief, state, priority, dod_json,
  budget_json, created_at, started_at, finished_at, last_error, updated_at`;

function fromRow(row: WorkItemRow): WorkItem {
  return WorkItemSchema.parse({
    id: row.id,
    employeeId: row.employee_id,
    title: row.title,
    brief: row.brief,
    state: row.state,
    priority: row.priority,
    dod: parseJsonColumn(row.dod_json, "work_item.dod_json"),
    budget: parseJsonColumn(row.budget_json, "work_item.budget_json"),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
    lastError: row.last_error,
    updatedAt: row.updated_at,
  });
}

/**
 * 工作项 DAO。
 *
 * `create` 依赖 `work_item.employee_id` 外键：员工不存在时由 SQLite 拒绝。
 */
export class WorkItemDao {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 创建 draft 工作项；员工不存在会抛错 */
  create(rawInput: CreateWorkItemInput): WorkItem {
    const input = CreateWorkItemInputSchema.parse(rawInput);
    const id = randomUUID();
    const at = this.#now();

    this.#db
      .prepare(
        `INSERT INTO work_item
           (id, employee_id, title, brief, state, priority, dod_json,
            budget_json, created_at, started_at, finished_at, last_error, updated_at)
         VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, NULL, NULL, NULL, ?)`,
      )
      .run(
        id,
        input.employeeId,
        input.title,
        input.brief ?? "",
        input.priority ?? "normal",
        JSON.stringify(input.dod ?? []),
        JSON.stringify(input.budget ?? {}),
        at,
        at,
      );

    const created = this.getById(id);
    if (!created) throw new Error(`工作项创建后无法读回：${id}`);
    return created;
  }

  getById(id: string): WorkItem | null {
    const row = rowOf<WorkItemRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM work_item WHERE id = ?`),
      id,
    );
    return row ? fromRow(row) : null;
  }

  /** 列表默认按创建时间倒序，与看板"最新的在上面"一致 */
  list(filter: ListWorkItemsFilter = {}): WorkItem[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.employeeId !== undefined) {
      where.push("employee_id = ?");
      args.push(filter.employeeId);
    }
    if (filter.state !== undefined) {
      where.push("state = ?");
      args.push(filter.state);
    }
    args.push(filter.limit ?? 200);

    const rows = rowsOf<WorkItemRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM work_item
        ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY created_at DESC LIMIT ?`),
      ...args,
    );
    return rows.map(fromRow);
  }

  /**
   * 带前置状态的条件更新（compare-and-set）。
   *
   * 只在数据库当前状态仍等于 `from` 时写入 `to` 与生命周期字段：
   * 返回 null 表示状态已被其他操作改变，调用方必须按冲突处理，不能当成成功。
   * 合法迁移规则不在这里判断（属于 WorkforceService），DAO 只保证写入原子。
   */
  transitionState(
    id: string,
    from: WorkItem["state"],
    to: WorkItem["state"],
    patch: WorkItemLifecyclePatch = {},
  ): WorkItem | null {
    const expected = WorkItemStateSchema.parse(from);
    const next = WorkItemStateSchema.parse(to);

    const sets: string[] = ["state = ?", "updated_at = ?"];
    const args: Array<string | number | null> = [next, this.#now()];
    if (patch.startedAt !== undefined) {
      sets.push("started_at = ?");
      args.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      args.push(patch.finishedAt);
    }
    if (patch.lastError !== undefined) {
      sets.push("last_error = ?");
      args.push(patch.lastError);
    }
    args.push(id, expected);

    const res = this.#db
      .prepare(`UPDATE work_item SET ${sets.join(", ")} WHERE id = ? AND state = ?`)
      .run(...args);
    return Number(res.changes) > 0 ? this.getById(id) : null;
  }

  /** 部分更新工作项内容；工作项不存在返回 null */
  update(id: string, rawPatch: UpdateWorkItemPatch): WorkItem | null {
    const patch = UpdateWorkItemPatchSchema.parse(rawPatch);
    const current = this.getById(id);
    if (!current) return null;

    const sets: string[] = [];
    const args: Array<string | number> = [];
    const push = (col: string, value: string | number): void => {
      sets.push(`${col} = ?`);
      args.push(value);
    };

    if (patch.title !== undefined) push("title", patch.title);
    if (patch.brief !== undefined) push("brief", patch.brief);
    if (patch.priority !== undefined) push("priority", patch.priority);
    if (patch.dod !== undefined) push("dod_json", JSON.stringify(patch.dod));
    if (patch.budget !== undefined) push("budget_json", JSON.stringify(patch.budget));

    if (sets.length === 0) return current;

    push("updated_at", this.#now());
    args.push(id);
    this.#db.prepare(`UPDATE work_item SET ${sets.join(", ")} WHERE id = ?`).run(...args);
    return this.getById(id);
  }
}
