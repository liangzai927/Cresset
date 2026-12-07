/**
 * 执行步骤 DAO（M4a 阶段 D）
 *
 * 一个 work_item 的执行过程按 `seq` 递增记录成 work_step：
 * 计划、每次工具调用、每次 DoD 验证、人工/系统备注。本 DAO 只负责持久化；
 * "什么状态能迁移到哪"由 ExecutionLoop 决定。
 *
 * 约定：
 *   - 同一任务内 `seq` 唯一（数据库唯一索引兜底），避免重放写出两个同序号步骤；
 *   - `start` 只接受 pending → running，`finish` 只接受 running → 终态；
 *   - input/output 只存摘要，不存大段文件内容或完整日志。
 */
import { randomUUID } from "node:crypto";
import { type WorkStep, WorkStepKindSchema, WorkStepSchema, WorkStepStatusSchema } from "@aegis/contracts";
import { z } from "zod";
import type { Db } from "./db.js";
import { parseJsonColumn, rowOf, rowsOf } from "./rows.js";

/** 创建执行步骤的入参校验；id/状态/时间戳由 DAO 决定 */
export const CreateWorkStepInputSchema = z
  .object({
    workItemId: z.string().min(1),
    seq: z.number().int().positive(),
    kind: WorkStepKindSchema,
    input: z.record(z.unknown()).optional(),
  })
  .strict();

/** 创建执行步骤的入参 */
export type CreateWorkStepInput = z.input<typeof CreateWorkStepInputSchema>;

interface WorkStepRow {
  id: string;
  work_item_id: string;
  seq: number;
  kind: string;
  status: string;
  input_json: string;
  output_json: string;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

const SELECT_COLUMNS = `id, work_item_id, seq, kind, status, input_json, output_json,
  created_at, started_at, finished_at`;

function fromRow(row: WorkStepRow): WorkStep {
  return WorkStepSchema.parse({
    id: row.id,
    workItemId: row.work_item_id,
    seq: row.seq,
    kind: row.kind,
    status: row.status,
    input: parseJsonColumn(row.input_json, "work_step.input_json"),
    output: parseJsonColumn(row.output_json, "work_step.output_json"),
    createdAt: row.created_at,
    startedAt: row.started_at,
    finishedAt: row.finished_at,
  });
}

/** 执行步骤 DAO；所有时间戳走注入时钟 */
export class WorkStepDao {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 创建 pending 步骤；work_item 不存在由外键拒绝 */
  create(rawInput: CreateWorkStepInput): WorkStep {
    const input = CreateWorkStepInputSchema.parse(rawInput);
    const id = randomUUID();
    const at = this.#now();

    this.#db
      .prepare(
        `INSERT INTO work_step
           (id, work_item_id, seq, kind, status, input_json, output_json,
            created_at, started_at, finished_at)
         VALUES (?, ?, ?, ?, 'pending', ?, '{}', ?, NULL, NULL)`,
      )
      .run(id, input.workItemId, input.seq, input.kind, JSON.stringify(input.input ?? {}), at);

    const created = this.getById(id);
    if (!created) throw new Error(`执行步骤创建后无法读回：${id}`);
    return created;
  }

  getById(id: string): WorkStep | null {
    const row = rowOf<WorkStepRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM work_step WHERE id = ?`),
      id,
    );
    return row ? fromRow(row) : null;
  }

  /** 按 seq 升序返回一个任务的全部步骤，供 UI 重放 */
  listByWorkItem(workItemId: string): WorkStep[] {
    const rows = rowsOf<WorkStepRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM work_step
        WHERE work_item_id = ? ORDER BY seq ASC`),
      workItemId,
    );
    return rows.map(fromRow);
  }

  /**
   * pending → running。
   *
   * 返回 null 表示步骤不存在或状态已不是 pending；调用方必须按冲突处理。
   */
  start(id: string): WorkStep | null {
    const at = this.#now();
    const changes = this.#db
      .prepare(
        `UPDATE work_step SET status = 'running', started_at = COALESCE(started_at, ?)
         WHERE id = ? AND status = 'pending'`,
      )
      .run(at, id).changes;
    return changes === 0 ? null : this.getById(id);
  }

  /**
   * running → succeeded / failed / skipped。
   *
   * `skipped` 允许从 pending 直接进入（例如计划里声明不做），但必须带原因；
   * 其余终态只允许 running，避免把没执行的步骤标成成功。
   */
  finish(
    id: string,
    status: "succeeded" | "failed" | "skipped",
    output: Record<string, unknown> = {},
  ): WorkStep | null {
    const next = WorkStepStatusSchema.parse(status);
    if (next === "pending" || next === "running") {
      throw new Error(`finish 不接受中间状态：${next}`);
    }
    const at = this.#now();
    const fromClause = next === "skipped" ? "('pending','running')" : "('running')";
    const changes = this.#db
      .prepare(
        `UPDATE work_step
         SET status = ?, output_json = ?, finished_at = ?
         WHERE id = ? AND status IN ${fromClause}`,
      )
      .run(next, JSON.stringify(output), at, id).changes;
    return changes === 0 ? null : this.getById(id);
  }

  /**
   * 删除一个任务的全部步骤；只用于“重试开始新尝试”。
   *
   * 步骤是过程证据，不参与预算汇总；旧尝试的证据在重试时清空，
   * 避免 `work_step` 里两次尝试的 seq 交叉，也避免 UI 把旧失败步骤
   * 当成本次执行的一部分。
   */
  deleteByWorkItem(workItemId: string): number {
    const result = this.#db.prepare("DELETE FROM work_step WHERE work_item_id = ?").run(workItemId);
    return Number(result.changes);
  }
}
