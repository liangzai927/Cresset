/**
 * BudgetService 单元测试（M4a 阶段 D）
 *
 * 覆盖任务级覆盖员工级、从流水汇总、80% 软阈值、>100% 硬阈值与
 * “下一步预检”。不在这里测通知（阶段 E）和审批续跑（阶段 F）。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BudgetLedgerDao, type Db, migrate, openDb } from "@aegis/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BudgetExceededError, BudgetService } from "./budget-service.js";
import { WorkforceService } from "./workforce-service.js";

let dir: string;
let db: Db;
let clock: number;
let budget: BudgetService;
let employeeId: string;
let workItemId: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-budget-"));
  clock = 1_800_000_000_000;
  db = openDb({ file: join(dir, "test.db") });
  migrate(db, () => clock);
  const workforce = new WorkforceService({ db, now: () => clock });
  const role = workforce.createRole({ name: "工程师" });
  const employee = workforce.createEmployee({
    roleId: role.id,
    name: "小艾",
    workspaceRoot: join(dir, "ws"),
    budget: { maxTokens: 100, maxCostUsd: 1, maxDurationS: 60, maxToolCalls: 10 },
  });
  employeeId = employee.id;
  workItemId = workforce.createWorkItem({ employeeId, title: "任务" }).id;
  budget = new BudgetService(new BudgetLedgerDao(db, () => clock));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

const employeeLimits = {
  maxTokens: 100,
  maxCostUsd: 1,
  maxDurationS: 60,
  maxToolCalls: 10,
};

describe("BudgetService 限额合并", () => {
  it("任务级非 null 覆盖员工级，null 继承", () => {
    expect(
      budget.resolveLimits(employeeLimits, {
        maxTokens: 50,
        maxCostUsd: null,
        maxDurationS: null,
        maxToolCalls: 2,
      }),
    ).toEqual({ maxTokens: 50, maxCostUsd: 1, maxDurationS: 60, maxToolCalls: 2 });
  });
});

describe("BudgetService 用量与判定", () => {
  it("从流水按维度汇总", () => {
    budget.record({ employeeId, workItemId, dimension: "tokens", amount: 30 });
    budget.record({ employeeId, workItemId, dimension: "toolCalls", amount: 4 });
    expect(budget.usage(workItemId)).toEqual({
      tokens: 30,
      costUsd: 0,
      durationS: 0,
      toolCalls: 4,
    });
  });

  it("80% 是 warning、正好 100% 不超限、超过才超限", () => {
    const warning = budget.evaluate(employeeLimits, {
      tokens: 80,
      costUsd: 0,
      durationS: 0,
      toolCalls: 0,
    });
    expect(warning.warnings).toContain("tokens");
    expect(warning.exceeded).toEqual([]);

    const full = budget.evaluate(employeeLimits, {
      tokens: 100,
      costUsd: 0,
      durationS: 0,
      toolCalls: 0,
    });
    expect(full.exceeded).toEqual([]);

    const over = budget.evaluate(employeeLimits, {
      tokens: 101,
      costUsd: 0,
      durationS: 0,
      toolCalls: 0,
    });
    expect(over.exceeded).toContain("tokens");
  });

  it("下一步预检超限时抛错并带维度与数值", () => {
    expect(() =>
      budget.assertWithin(
        employeeLimits,
        { tokens: 0, costUsd: 0, durationS: 0, toolCalls: 10 },
        { toolCalls: 1 },
      ),
    ).toThrow(BudgetExceededError);

    try {
      budget.assertWithin(
        employeeLimits,
        { tokens: 0, costUsd: 0, durationS: 0, toolCalls: 10 },
        { toolCalls: 1 },
      );
    } catch (err) {
      const exceeded = err as BudgetExceededError;
      expect(exceeded.dimension).toBe("toolCalls");
      expect(exceeded.limit).toBe(10);
      expect(exceeded.used).toBe(11);
    }
  });

  it("拒绝负数与 NaN 消耗", () => {
    expect(() => budget.record({ employeeId, workItemId, dimension: "tokens", amount: -1 })).toThrow();
    expect(() =>
      budget.record({ employeeId, workItemId, dimension: "tokens", amount: Number.NaN }),
    ).toThrow();
  });
});
