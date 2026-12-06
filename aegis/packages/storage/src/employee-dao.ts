/**
 * 员工 DAO（M4a 阶段 A）
 *
 * 员工 = 绑定某个岗位的 Agent 实例，拥有独立工作区、模型与预算。
 * 本 DAO 只做持久化：不创建工作区目录、不做并发裁决、不解释状态迁移；
 * 这些属于阶段 B/C 的 WorkforceService 与 WorkspaceService。
 *
 * 约定：
 *   - `workspace_root` 由唯一索引机械保证"一个员工一个工作区"；
 *   - 状态迁移的合法性不在此层判断，`setStatus` 只负责写入与时间戳；
 *   - 预算以 JSON TEXT 存储，读取时经 `EmployeeSchema` 解码。
 */
import { randomUUID } from "node:crypto";
import {
  BudgetLimitsSchema,
  DataClassSchema,
  type Employee,
  EmployeeSchema,
  EmployeeStatusSchema,
} from "@aegis/contracts";
import { z } from "zod";
import type { Db } from "./db.js";
import { parseJsonColumn, rowOf, rowsOf } from "./rows.js";

/** 创建员工的入参校验；id/时间戳/初始状态由 DAO 决定 */
export const CreateEmployeeInputSchema = z
  .object({
    /** 可选 id：IPC 需要先按员工 id 生成工作区路径，再落库 */
    id: z.string().uuid().optional(),
    roleId: z.string().min(1),
    name: z.string().min(1).max(100),
    workspaceRoot: z.string().min(1).max(4_096),
    model: z.string().min(1).max(100).optional(),
    dataClass: DataClassSchema.optional(),
    budget: BudgetLimitsSchema.optional(),
  })
  .strict();

/** 创建员工的入参（调用方视角） */
export type CreateEmployeeInput = z.input<typeof CreateEmployeeInputSchema>;

/**
 * 员工资料更新的入参校验。
 *
 * 刻意不包含 `roleId` 与 `workspaceRoot`：
 *   - 换岗位等于换一个员工实例，应新建而不是就地改；
 *   - 换工作区需要移动/重建目录，必须走 WorkspaceService（阶段 C）。
 */
export const UpdateEmployeePatchSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    model: z.string().min(1).max(100).optional(),
    dataClass: DataClassSchema.optional(),
    budget: BudgetLimitsSchema.optional(),
  })
  .strict();

/** 员工资料部分更新的入参 */
export type UpdateEmployeePatch = z.input<typeof UpdateEmployeePatchSchema>;

/** 员工列表过滤条件 */
export interface ListEmployeesFilter {
  /** 只看某个岗位下的员工 */
  roleId?: string;
  /** 只看某个状态 */
  status?: Employee["status"];
  /** 最大返回条数，默认 500 */
  limit?: number;
}

interface EmployeeRow {
  id: string;
  role_id: string;
  name: string;
  status: string;
  workspace_root: string;
  model: string;
  data_class: string;
  budget_json: string;
  created_at: number;
  updated_at: number;
}

const SELECT_COLUMNS = `id, role_id, name, status, workspace_root, model,
  data_class, budget_json, created_at, updated_at`;

function fromRow(row: EmployeeRow): Employee {
  return EmployeeSchema.parse({
    id: row.id,
    roleId: row.role_id,
    name: row.name,
    status: row.status,
    workspaceRoot: row.workspace_root,
    model: row.model,
    dataClass: row.data_class,
    budget: parseJsonColumn(row.budget_json, "employee.budget_json"),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

/**
 * 员工 DAO。
 *
 * `create` 依赖 `employee.role_id` 外键：岗位不存在时由 SQLite 拒绝，
 * 不会留下"孤儿员工"。
 */
export class EmployeeDao {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 创建员工，初始状态固定为 idle；岗位不存在或工作区重复都会抛错 */
  create(rawInput: CreateEmployeeInput): Employee {
    const input = CreateEmployeeInputSchema.parse(rawInput);
    const id = input.id ?? randomUUID();
    const at = this.#now();

    this.#db
      .prepare(
        `INSERT INTO employee
           (id, role_id, name, status, workspace_root, model,
            data_class, budget_json, created_at, updated_at)
         VALUES (?, ?, ?, 'idle', ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.roleId,
        input.name,
        input.workspaceRoot,
        input.model ?? "default",
        input.dataClass ?? "L2",
        JSON.stringify(input.budget ?? {}),
        at,
        at,
      );

    const created = this.getById(id);
    if (!created) throw new Error(`员工创建后无法读回：${id}`);
    return created;
  }

  getById(id: string): Employee | null {
    const row = rowOf<EmployeeRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM employee WHERE id = ?`),
      id,
    );
    return row ? fromRow(row) : null;
  }

  /** 按工作区反查员工；工作区唯一，因此最多一条 */
  getByWorkspace(workspaceRoot: string): Employee | null {
    const row = rowOf<EmployeeRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM employee WHERE workspace_root = ?`),
      workspaceRoot,
    );
    return row ? fromRow(row) : null;
  }

  list(filter: ListEmployeesFilter = {}): Employee[] {
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (filter.roleId !== undefined) {
      where.push("role_id = ?");
      args.push(filter.roleId);
    }
    if (filter.status !== undefined) {
      where.push("status = ?");
      args.push(filter.status);
    }
    args.push(filter.limit ?? 500);

    const rows = rowsOf<EmployeeRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM employee
        ${where.length > 0 ? `WHERE ${where.join(" AND ")}` : ""}
        ORDER BY created_at ASC LIMIT ?`),
      ...args,
    );
    return rows.map(fromRow);
  }

  /** 部分更新员工资料；员工不存在返回 null */
  update(id: string, rawPatch: UpdateEmployeePatch): Employee | null {
    const patch = UpdateEmployeePatchSchema.parse(rawPatch);
    const current = this.getById(id);
    if (!current) return null;

    const sets: string[] = [];
    const args: Array<string | number> = [];
    const push = (col: string, value: string | number): void => {
      sets.push(`${col} = ?`);
      args.push(value);
    };

    if (patch.name !== undefined) push("name", patch.name);
    if (patch.model !== undefined) push("model", patch.model);
    if (patch.dataClass !== undefined) push("data_class", patch.dataClass);
    if (patch.budget !== undefined) push("budget_json", JSON.stringify(patch.budget));

    if (sets.length === 0) return current;

    push("updated_at", this.#now());
    args.push(id);
    this.#db.prepare(`UPDATE employee SET ${sets.join(", ")} WHERE id = ?`).run(...args);
    return this.getById(id);
  }

  /**
   * 写入员工状态与更新时间（无条件）。
   *
   * 只做持久化，**不校验状态迁移是否合法**：允许从 running 直接到 idle 之类
   * 的规则属于阶段 B 的 WorkforceService；在 DAO 里重复一份只会产生两个真相源。
   * 需要防止并发覆盖时用 `transitionStatus`。
   */
  setStatus(id: string, status: Employee["status"]): boolean {
    const parsed = EmployeeStatusSchema.parse(status);
    const res = this.#db
      .prepare("UPDATE employee SET status = ?, updated_at = ? WHERE id = ?")
      .run(parsed, this.#now(), id);
    return Number(res.changes) > 0;
  }

  /**
   * 带前置状态的条件更新（compare-and-set）。
   *
   * 用于"只有 idle 员工才能被任务领取"这类并发裁决：数据库当前状态不等于
   * `from` 时返回 null，调用方据此判定冲突，避免两个任务同时把员工置为 running。
   */
  transitionStatus(id: string, from: Employee["status"], to: Employee["status"]): Employee | null {
    const expected = EmployeeStatusSchema.parse(from);
    const next = EmployeeStatusSchema.parse(to);
    const res = this.#db
      .prepare("UPDATE employee SET status = ?, updated_at = ? WHERE id = ? AND status = ?")
      .run(next, this.#now(), id, expected);
    return Number(res.changes) > 0 ? this.getById(id) : null;
  }
}
