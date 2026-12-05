/**
 * 阶段 D 数据模型测试
 *
 * 只验证 DAO 与迁移的机械行为：work_step 的状态机、verification 的
 * “全部通过”判定、预算流水汇总、tool_call/artifact 的落库。执行循环的
 * 组合行为在 execution-loop.test.ts 里验证。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ArtifactDao,
  BudgetLedgerDao,
  type Db,
  MIGRATIONS,
  migrate,
  openDb,
  ToolCallDao,
  VerificationDao,
  WorkStepDao,
} from "@aegis/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkforceService } from "./workforce-service.js";

let dir: string;
let db: Db;
let clock: number;
let workItemId: string;
let employeeId: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-execution-dao-"));
  clock = 1_800_000_000_000;
  db = openDb({ file: join(dir, "test.db") });
  migrate(db, () => clock);
  const workforce = new WorkforceService({ db, now: () => clock });
  const role = workforce.createRole({ name: "工程师" });
  const employee = workforce.createEmployee({
    roleId: role.id,
    name: "小艾",
    workspaceRoot: join(dir, "ws"),
  });
  employeeId = employee.id;
  workItemId = workforce.createWorkItem({
    employeeId,
    title: "实现功能",
    dod: ["test"],
  }).id;
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("迁移 0007", () => {
  it("记录五张执行与证据表", () => {
    expect(MIGRATIONS.some((migration) => migration.id === 7)).toBe(true);
    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((table) => table.name);
    for (const table of ["work_step", "tool_call", "artifact", "verification", "budget_ledger"]) {
      expect(names).toContain(table);
    }
  });
});

describe("WorkStepDao", () => {
  it("pending → running → succeeded，并记录输出", () => {
    const dao = new WorkStepDao(db, () => clock);
    const step = dao.create({ workItemId, seq: 1, kind: "tool", input: { tool: "fs.read" } });
    expect(step.status).toBe("pending");
    expect(dao.start(step.id)?.status).toBe("running");
    clock += 1_000;
    const done = dao.finish(step.id, "succeeded", { ok: true });
    expect(done?.status).toBe("succeeded");
    expect(done?.output).toEqual({ ok: true });
    expect(done?.finishedAt).toBe(clock);
  });

  it("同一任务内 seq 不能重复", () => {
    const dao = new WorkStepDao(db, () => clock);
    dao.create({ workItemId, seq: 1, kind: "plan" });
    expect(() => dao.create({ workItemId, seq: 1, kind: "tool" })).toThrow();
  });

  it("未开始的步骤不能被标记成功", () => {
    const dao = new WorkStepDao(db, () => clock);
    const step = dao.create({ workItemId, seq: 1, kind: "tool" });
    expect(dao.finish(step.id, "succeeded")).toBeNull();
  });
});

describe("VerificationDao", () => {
  it("至少一条且全部 passed 才算完整通过", () => {
    const dao = new VerificationDao(db, () => clock);
    expect(dao.hasCompletePass(workItemId)).toBe(false);
    dao.create({
      workItemId,
      command: "test",
      exitCode: 0,
      outputSha256: "a".repeat(64),
      outputExcerpt: "ok",
      status: "passed",
    });
    expect(dao.hasCompletePass(workItemId)).toBe(true);
    dao.create({
      workItemId,
      command: "test",
      exitCode: 1,
      outputSha256: "b".repeat(64),
      outputExcerpt: "bad",
      status: "failed",
    });
    expect(dao.hasCompletePass(workItemId)).toBe(false);
  });
});

describe("预算、工具调用与产物", () => {
  it("按维度汇总预算流水", () => {
    const dao = new BudgetLedgerDao(db, () => clock);
    dao.create({ employeeId, workItemId, kind: "token", amount: 100 });
    dao.create({ employeeId, workItemId, kind: "token", amount: 50 });
    dao.create({ employeeId, workItemId, kind: "tool_call", amount: 2 });
    const usage = dao.usageByWorkItem(workItemId);
    expect(usage.token).toBe(150);
    expect(usage.tool_call).toBe(2);
    expect(usage.cost).toBe(0);
  });

  it("工具调用只存输入哈希，产物按任务列出", () => {
    const calls = new ToolCallDao(db, () => clock);
    const call = calls.create({
      employeeId,
      workItemId,
      tool: "fs.read",
      inputSha256: "c".repeat(64),
      outcome: "success",
      durationMs: 3,
    });
    expect(call.inputSha256).toBe("c".repeat(64));
    expect(calls.countByWorkItem(workItemId)).toBe(1);
    expect(call.error).toBeNull();

    const artifacts = new ArtifactDao(db, () => clock);
    artifacts.create({ workItemId, path: "notes.txt", sha256: "d".repeat(64), kind: "file" });
    expect(artifacts.listByWorkItem(workItemId).map((a) => a.path)).toEqual(["notes.txt"]);
  });
});
