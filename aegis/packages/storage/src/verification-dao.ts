/**
 * 验证记录 DAO（M4a 阶段 D）
 *
 * 每条 DoD 命令一条记录：命令登记名、退出码、输出哈希、截断摘要与状态。
 * "任务是否完成"必须由这些记录机械判定（至少一条且全部 passed），
 * 不能由执行器口头声明。
 */
import { randomUUID } from "node:crypto";
import { type Verification, VerificationSchema, VerificationStatusSchema } from "@aegis/contracts";
import { z } from "zod";
import type { Db } from "./db.js";
import { rowOf, rowsOf } from "./rows.js";

/** 创建验证记录的入参校验 */
export const CreateVerificationInputSchema = z
  .object({
    workItemId: z.string().min(1),
    command: z.string().min(1).max(500),
    exitCode: z.number().int().nullable().optional(),
    outputSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .optional(),
    outputExcerpt: z.string().max(8_000).optional(),
    status: VerificationStatusSchema,
  })
  .strict();

/** 创建验证记录的入参 */
export type CreateVerificationInput = z.input<typeof CreateVerificationInputSchema>;

interface VerificationRow {
  id: string;
  work_item_id: string;
  command: string;
  exit_code: number | null;
  output_sha256: string | null;
  output_excerpt: string;
  status: string;
  created_at: number;
}

const SELECT_COLUMNS = `id, work_item_id, command, exit_code, output_sha256,
  output_excerpt, status, created_at`;

function fromRow(row: VerificationRow): Verification {
  return VerificationSchema.parse({
    id: row.id,
    workItemId: row.work_item_id,
    command: row.command,
    exitCode: row.exit_code,
    outputSha256: row.output_sha256,
    outputExcerpt: row.output_excerpt,
    status: row.status,
    createdAt: row.created_at,
  });
}

/** 验证记录 DAO */
export class VerificationDao {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 记录一条验证结果；work_item 不存在由外键拒绝 */
  create(rawInput: CreateVerificationInput): Verification {
    const input = CreateVerificationInputSchema.parse(rawInput);
    const id = randomUUID();
    const at = this.#now();

    this.#db
      .prepare(
        `INSERT INTO verification
           (id, work_item_id, command, exit_code, output_sha256, output_excerpt,
            status, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        input.workItemId,
        input.command,
        input.exitCode ?? null,
        input.outputSha256 ?? null,
        input.outputExcerpt ?? "",
        input.status,
        at,
      );

    const created = this.getById(id);
    if (!created) throw new Error(`验证记录创建后无法读回：${id}`);
    return created;
  }

  getById(id: string): Verification | null {
    const row = rowOf<VerificationRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM verification WHERE id = ?`),
      id,
    );
    return row ? fromRow(row) : null;
  }

  /** 按发生顺序返回一个任务的全部验证记录 */
  listByWorkItem(workItemId: string): Verification[] {
    const rows = rowsOf<VerificationRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM verification
        WHERE work_item_id = ? ORDER BY created_at ASC, rowid ASC`),
      workItemId,
    );
    return rows.map(fromRow);
  }

  /**
   * 任务是否拥有完整的通过证据：至少一条记录，且不存在非 passed 记录。
   *
   * 重试会先删除旧尝试的验证记录（`deleteByWorkItem`），因此这里仍按
   * 全部记录判定；预算流水跨尝试累计，不受影响。
   */
  hasCompletePass(workItemId: string): boolean {
    const rows = this.listByWorkItem(workItemId);
    return rows.length > 0 && rows.every((row) => row.status === "passed");
  }

  /** 删除一个任务的验证记录；重试开始新尝试时使用 */
  deleteByWorkItem(workItemId: string): number {
    const result = this.#db.prepare("DELETE FROM verification WHERE work_item_id = ?").run(workItemId);
    return Number(result.changes);
  }
}
