/**
 * 产物 DAO（M4a 阶段 D）
 *
 * 记录任务在工作区里真正产出的文件/补丁/报告。`path` 必须是工作区相对路径，
 * `sha256` 是内容哈希：二者一起构成"交付物未被替换"的机械证据。
 */
import { randomUUID } from "node:crypto";
import { type Artifact, ArtifactKindSchema, ArtifactSchema } from "@aegis/contracts";
import { z } from "zod";
import type { Db } from "./db.js";
import { rowOf, rowsOf } from "./rows.js";

/** 创建产物记录的入参校验 */
export const CreateArtifactInputSchema = z
  .object({
    workItemId: z.string().min(1),
    path: z.string().min(1).max(4_096),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    kind: ArtifactKindSchema,
  })
  .strict();

/** 创建产物记录的入参 */
export type CreateArtifactInput = z.input<typeof CreateArtifactInputSchema>;

interface ArtifactRow {
  id: string;
  work_item_id: string;
  path: string;
  sha256: string;
  kind: string;
  created_at: number;
}

const SELECT_COLUMNS = "id, work_item_id, path, sha256, kind, created_at";

function fromRow(row: ArtifactRow): Artifact {
  return ArtifactSchema.parse({
    id: row.id,
    workItemId: row.work_item_id,
    path: row.path,
    sha256: row.sha256,
    kind: row.kind,
    createdAt: row.created_at,
  });
}

/** 产物 DAO */
export class ArtifactDao {
  readonly #db: Db;
  readonly #now: () => number;

  constructor(db: Db, now: () => number = Date.now) {
    this.#db = db;
    this.#now = now;
  }

  /** 记录一个产物；work_item 不存在由外键拒绝 */
  create(rawInput: CreateArtifactInput): Artifact {
    const input = CreateArtifactInputSchema.parse(rawInput);
    const id = randomUUID();
    const at = this.#now();

    this.#db
      .prepare(
        `INSERT INTO artifact (id, work_item_id, path, sha256, kind, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(id, input.workItemId, input.path, input.sha256, input.kind, at);

    const created = this.getById(id);
    if (!created) throw new Error(`产物创建后无法读回：${id}`);
    return created;
  }

  getById(id: string): Artifact | null {
    const row = rowOf<ArtifactRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM artifact WHERE id = ?`),
      id,
    );
    return row ? fromRow(row) : null;
  }

  /** 按产生顺序返回一个任务的全部产物 */
  listByWorkItem(workItemId: string): Artifact[] {
    const rows = rowsOf<ArtifactRow>(
      this.#db.prepare(`SELECT ${SELECT_COLUMNS} FROM artifact
        WHERE work_item_id = ? ORDER BY created_at ASC, rowid ASC`),
      workItemId,
    );
    return rows.map(fromRow);
  }
}
