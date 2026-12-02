/**
 * 岗位 DAO（M4a 阶段 A）
 *
 * 岗位是"可复用的角色定义"：职责、禁止事项、默认工具、默认交付物标准。
 * 本 DAO 只负责持久化，不解释岗位语义（提示词拼装、权限合并属于阶段 B 之后）。
 *
 * 约定：
 *   - 写入前用 Zod 校验，非法输入不落库；
 *   - 读取出口用 `RoleSchema` 解码，格式漂移在边界暴露；
 *   - 清单列存 JSON TEXT，读取时带列名解析；
 *   - 时间一律通过注入的 `now` 获取，禁止直接调用 `Date.now()`。
 */
import { randomUUID } from "node:crypto";
import { type Role, RoleSchema } from "@aegis/contracts";
import { z } from "zod";
import type { Db } from "./db.js";
import { parseJsonColumn, rowOf, rowsOf } from "./rows.js";

/** 创建岗位的入参校验；id 与时间戳由 DAO 生成，version 缺省为 1 */
export const CreateRoleInputSchema = z
  .object({
    name: z.string().min(1).max(100),
    description: z.string().max(2_000).optional(),
    scope: z.array(z.string().min(1).max(500)).max(100).optional(),
    prohibited: z.array(z.string().min(1).max(500)).max(100).optional(),
    defaultTools: z.array(z.string().min(1).max(100)).max(100).optional(),
    defaultDod: z.array(z.string().min(1).max(500)).max(100).optional(),
    version: z.number().int().positive().optional(),
  })
  .strict();

/** 创建岗位的入参（调用方视角） */
export type CreateRoleInput = z.input<typeof CreateRoleInputSchema>;

/**
 * 岗位更新的入参校验；字段可选，未提供的字段不会被覆盖。
 *
 * `version` 不在 patch 里：任何一次内容修改都会由 DAO 自增版本号，
 * 避免调用方忘记递增导致"改了内容但版本没变"。
 */
export const UpdateRolePatchSchema = z
  .object({
    name: z.string().min(1).max(100).optional(),
    description: z.string().max(2_000).optional(),
    scope: z.array(z.string().min(1).max(500)).max(100).optional(),
    prohibited: z.array(z.string().min(1).max(500)).max(100).optional(),
    defaultTools: z.array(z.string().min(1).max(100)).max(100).optional(),
    defaultDod: z.array(z.string().min(1).max(500)).max(100).optional(),
  })
  .strict();

/** 岗位部分更新的入参 */
export type UpdateRolePatch = z.input<typeof UpdateRolePatchSchema>;

/** 岗位列表过滤条件 */
export interface ListRolesFilter {
  /** 最大返回条数，默认 500 */
  limit?: number;
}

interface RoleRow {
  id: string;
  name: string;
  description: string;
  scope_json: string;
  prohibited_json: string;
  default_tools_json: string;
  default_dod_json: string;
  version: number;
  created_at: number;
  updated_at: number;
}

const SELECT_COLUMNS = `id, name, description, scope_json, prohibited_json,
  default_tools_json, default_dod_json, version, created_at, updated_at`;

function fromRow(row: RoleRow): Role {
  // 清单列经 JSON 解析后再由 RoleSchema 校验形状；任一步失败都在这里抛错
  return RoleSchema.parse({
    id: row.id,
    name: row.name,
    description: row.description,
    scope: parseJsonColumn(row.scope_json, "role.scope_json"),
    prohibited: parseJsonColumn(row.prohibited_json, "role.prohibited_json"),
    defaultTools: parseJsonColumn(row.default_tools_json, "role.default_tools_json"),
    defaultDod: parseJsonColumn(row.default_dod_json, "role.default_dod_json"),
    version: row.version,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

/**
 * 岗位 DAO。
 *
 * 写入前校验 + 读取出口解码 + 注入时钟，三条约定与 TaskDao 保持一致。
 * 同名岗位由唯一索引 `uq_role_name` 机械拒绝；DAO 不吞掉该错误。
 */
export class RoleDao {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 创建岗位；同名冲突会抛出 SQLite UNIQUE 约束错误 */
  create(rawInput: CreateRoleInput): Role {
    const input = CreateRoleInputSchema.parse(rawInput);
    const id = randomUUID();
    const at = this.#now();

    this.#db
      .prepare(
        `INSERT INTO role
           (id, name, description, scope_json, prohibited_json,
            default_tools_json, default_dod_json, version, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.name,
        input.description ?? "",
        JSON.stringify(input.scope ?? []),
        JSON.stringify(input.prohibited ?? []),
        JSON.stringify(input.defaultTools ?? []),
        JSON.stringify(input.defaultDod ?? []),
        input.version ?? 1,
        at,
        at,
      );

    const created = this.getById(id);
    if (!created) throw new Error(`岗位创建后无法读回：${id}`);
    return created;
  }

  getById(id: string): Role | null {
    const row = rowOf<RoleRow>(this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM role WHERE id = ?`), id);
    return row ? fromRow(row) : null;
  }

  /** 按名称查找；岗位名由唯一索引保证最多一条 */
  getByName(name: string): Role | null {
    const row = rowOf<RoleRow>(this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM role WHERE name = ?`), name);
    return row ? fromRow(row) : null;
  }

  /** 列出岗位，按名称升序，便于 UI 稳定展示 */
  list(filter: ListRolesFilter = {}): Role[] {
    const rows = rowsOf<RoleRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM role ORDER BY name ASC LIMIT ?`),
      filter.limit ?? 500,
    );
    return rows.map(fromRow);
  }

  /**
   * 部分更新岗位。
   *
   * 有任何字段变化时 `version` 自增 1，作为"岗位定义改过"的可追溯标记；
   * 空 patch 直接返回当前值，不产生无意义的版本递增。
   */
  update(id: string, rawPatch: UpdateRolePatch): Role | null {
    const patch = UpdateRolePatchSchema.parse(rawPatch);
    const current = this.getById(id);
    if (!current) return null;

    const sets: string[] = [];
    const args: Array<string | number> = [];
    const push = (col: string, value: string | number): void => {
      sets.push(`${col} = ?`);
      args.push(value);
    };

    if (patch.name !== undefined) push("name", patch.name);
    if (patch.description !== undefined) push("description", patch.description);
    if (patch.scope !== undefined) push("scope_json", JSON.stringify(patch.scope));
    if (patch.prohibited !== undefined) push("prohibited_json", JSON.stringify(patch.prohibited));
    if (patch.defaultTools !== undefined) push("default_tools_json", JSON.stringify(patch.defaultTools));
    if (patch.defaultDod !== undefined) push("default_dod_json", JSON.stringify(patch.defaultDod));

    if (sets.length === 0) return current;

    sets.push("version = version + 1");
    push("updated_at", this.#now());
    args.push(id);

    this.#db.prepare(`UPDATE role SET ${sets.join(", ")} WHERE id = ?`).run(...args);
    return this.getById(id);
  }

  /** 岗位总数（UI 概览/测试使用） */
  count(): number {
    const row = rowOf<{ n: number }>(this.#db.prepare("SELECT COUNT(*) AS n FROM role"));
    return row?.n ?? 0;
  }
}
