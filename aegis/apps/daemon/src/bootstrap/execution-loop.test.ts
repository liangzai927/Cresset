/**
 * ExecutionLoop 集成测试（M4a 阶段 D）
 *
 * 用固定的 planner 与真实 ToolBroker / VerificationService，验证一次任务从
 * queued 到 done/failed/needs_approval 的完整收口，以及预算预检、DoD 证据、
 * 员工释放和 work_step/tool_call/artifact 的落库。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { BudgetLimits, WorkItem } from "@aegis/contracts";
import {
  ArtifactDao,
  BudgetLedgerDao,
  type Db,
  migrate,
  openDb,
  ToolCallDao,
  VerificationDao,
  WorkStepDao,
} from "@aegis/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { BudgetService } from "./budget-service.js";
import { ExecutionLoop, type ExecutionPlan, type PlannerContext } from "./execution-loop.js";
import { ToolBroker, type ToolCommand } from "./tool-broker.js";
import { VerificationService } from "./verification-service.js";
import { WorkforceError, WorkforceService } from "./workforce-service.js";
import { WorkspaceService } from "./workspace-service.js";

let dataDir: string;
let db: Db;
let clock: number;
let workspace: WorkspaceService;

beforeEach(() => {
  dataDir = mkdtempSync(join(tmpdir(), "aegis-execution-loop-"));
  clock = 1_800_000_000_000;
  db = openDb({ file: join(dataDir, "test.db") });
  migrate(db, () => clock);
  workspace = new WorkspaceService({ dataDir });
});

afterEach(() => {
  db.close();
  rmSync(dataDir, { recursive: true, force: true });
});

const commands: Record<string, ToolCommand> = {
  ok: { executable: process.execPath, args: ["-e", "process.stdout.write('ok')"] },
  bad: { executable: process.execPath, args: ["-e", "process.exit(3)"] },
};

interface Fixture {
  workforce: WorkforceService;
  employeeId: string;
  workItem: WorkItem;
  root: string;
  loop: ExecutionLoop;
  workSteps: WorkStepDao;
  toolCalls: ToolCallDao;
  artifacts: ArtifactDao;
  verifications: VerificationDao;
  budget: BudgetService;
}

/**
 * 建一个岗位/员工/任务与执行循环。
 *
 * 阶段 D 还没有“创建员工时同时创建托管工作区”的入口，这里先建员工，
 * 再用 WorkspaceService 建出 `employees/<id>/workspace`，最后直接改
 * workspace_root；阶段 E 接 IPC 时应把这一步收进 WorkforceService。
 */
function fixture(options: {
  tools: string[];
  dod?: string[];
  employeeBudget?: BudgetLimits;
  approval?: boolean;
  planner: (context: PlannerContext) => ExecutionPlan;
}): Fixture {
  const workforce = new WorkforceService({ db, now: () => clock });
  const role = workforce.createRole({ name: `岗位-${Math.random()}`, defaultTools: options.tools });
  const employee = workforce.createEmployee({
    roleId: role.id,
    name: "小艾",
    workspaceRoot: join(dataDir, "placeholder"),
    budget: options.employeeBudget,
  });
  const root = workspace.ensureWorkspace(employee.id);
  db.prepare("UPDATE employee SET workspace_root = ? WHERE id = ?").run(root, employee.id);
  const workItem = workforce.createWorkItem({
    employeeId: employee.id,
    title: "测试任务",
    dod: options.dod ?? ["ok"],
  });
  // ExecutionLoop 只接受 queued；入队是调用方（阶段 E 的 IPC）的职责。
  workforce.queueWorkItem(workItem.id);

  const workSteps = new WorkStepDao(db, () => clock);
  const toolCalls = new ToolCallDao(db, () => clock);
  const artifacts = new ArtifactDao(db, () => clock);
  const verifications = new VerificationDao(db, () => clock);
  const ledger = new BudgetLedgerDao(db, () => clock);
  const budget = new BudgetService(ledger);

  const brokerFor = (context: PlannerContext): ToolBroker =>
    new ToolBroker({
      workspace,
      workspaceRoot: context.workspaceRoot,
      allowedTools: context.allowedTools,
      commands,
      now: () => clock,
      ...(options.approval === undefined ? {} : { approval: () => options.approval === true }),
    });
  const verificationFor = (context: PlannerContext): VerificationService =>
    new VerificationService({
      workspace,
      workspaceRoot: context.workspaceRoot,
      commands,
      verifications,
      now: () => clock,
      defaultTimeoutMs: 1_000,
    });

  const loop = new ExecutionLoop({
    workforce,
    workspace,
    planner: options.planner,
    budget,
    workSteps,
    toolCalls,
    artifacts,
    now: () => clock,
    brokerFor,
    verificationFor,
  });

  return {
    workforce,
    employeeId: employee.id,
    workItem,
    root,
    loop,
    workSteps,
    toolCalls,
    artifacts,
    verifications,
    budget,
  };
}

describe("ExecutionLoop 成功路径", () => {
  it("写文件 + DoD 通过后把任务收口为 done，并留下证据", async () => {
    const f = fixture({
      tools: ["fs.write"],
      approval: true,
      planner: () => ({
        steps: [{ kind: "tool", tool: "fs.write", args: { path: "notes.txt", content: "hello" } }],
      }),
    });

    const result = await f.loop.run(f.workItem.id);

    expect(result.status).toBe("done");
    expect(result.workItem.state).toBe("done");
    expect(f.workforce.getEmployee(f.employeeId)?.status).toBe("idle");
    expect(readFileSync(join(f.root, "notes.txt"), "utf8")).toBe("hello");
    expect(f.artifacts.listByWorkItem(f.workItem.id)).toHaveLength(1);
    expect(f.toolCalls.countByWorkItem(f.workItem.id)).toBe(1);
    expect(f.verifications.hasCompletePass(f.workItem.id)).toBe(true);
    expect(f.workSteps.listByWorkItem(f.workItem.id).map((step) => step.status)).toEqual([
      "succeeded",
      "succeeded",
      "succeeded",
    ]);
  });

  it("计划没有工具步骤时也能只靠 DoD 验证完成", async () => {
    const f = fixture({ tools: [], planner: () => ({ steps: [] }) });
    const result = await f.loop.run(f.workItem.id);
    expect(result.status).toBe("done");
    expect(result.verification?.passed).toBe(true);
  });
});

describe("ExecutionLoop 失败路径", () => {
  it("工具失败时任务落 failed、员工回到 idle、步骤与工具调用可见", async () => {
    const f = fixture({
      tools: ["fs.read"],
      planner: () => ({ steps: [{ kind: "tool", tool: "fs.read", args: { path: "missing.txt" } }] }),
    });

    const result = await f.loop.run(f.workItem.id);

    expect(result.status).toBe("failed");
    expect(result.workItem.state).toBe("failed");
    expect(result.workItem.lastError).toContain("第 1 步工具 fs.read 失败");
    expect(f.workforce.getEmployee(f.employeeId)?.status).toBe("idle");
    const steps = f.workSteps.listByWorkItem(f.workItem.id);
    expect(steps.map((step) => step.status)).toEqual(["succeeded", "failed"]);
    expect(f.toolCalls.listByWorkItem(f.workItem.id)[0]?.outcome).toBe("error");
  });

  it("DoD 命令失败时任务不能 done，并保留失败验证记录", async () => {
    const f = fixture({ tools: [], dod: ["bad"], planner: () => ({ steps: [] }) });

    const result = await f.loop.run(f.workItem.id);

    expect(result.status).toBe("failed");
    expect(result.workItem.state).toBe("failed");
    expect(result.workItem.lastError).toContain("DoD 验证未通过");
    expect(f.verifications.hasCompletePass(f.workItem.id)).toBe(false);
    expect(f.verifications.listByWorkItem(f.workItem.id)[0]?.status).toBe("failed");
  });

  it("计划改写 DoD 被拒绝", async () => {
    const f = fixture({
      tools: [],
      planner: () => ({ steps: [], expectedDod: ["更弱的命令"] }),
    });

    const result = await f.loop.run(f.workItem.id);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("expected_dod 与任务 DoD 不一致");
    expect(f.workforce.getEmployee(f.employeeId)?.status).toBe("idle");
  });

  it("任务没有 DoD 时不能完成", async () => {
    const f = fixture({ tools: [], dod: [], planner: () => ({ steps: [] }) });
    const result = await f.loop.run(f.workItem.id);
    expect(result.status).toBe("failed");
    expect(result.error).toContain("DoD");
    expect(result.workItem.state).toBe("failed");
  });

  it("工具调用次数超预算时停止，不执行第二步", async () => {
    const f = fixture({
      tools: ["fs.read"],
      employeeBudget: {
        maxTokens: null,
        maxCostUsd: null,
        maxDurationS: null,
        maxToolCalls: 1,
      },
      planner: () => ({
        steps: [
          { kind: "tool", tool: "fs.read", args: { path: "a.txt" } },
          { kind: "tool", tool: "fs.read", args: { path: "a.txt" } },
        ],
      }),
    });
    writeFileSync(join(f.root, "a.txt"), "content");

    const result = await f.loop.run(f.workItem.id);

    expect(result.status).toBe("failed");
    expect(result.error).toContain("预算超限");
    expect(f.toolCalls.countByWorkItem(f.workItem.id)).toBe(1);
    expect(f.workforce.getEmployee(f.employeeId)?.status).toBe("idle");
  });
});

describe("ExecutionLoop 审批挂起", () => {
  it("写文件没有审批回调时挂起为 needs_approval，不默认放行", async () => {
    const f = fixture({
      tools: ["fs.write"],
      planner: () => ({
        steps: [{ kind: "tool", tool: "fs.write", args: { path: "notes.txt", content: "hello" } }],
      }),
    });

    const result = await f.loop.run(f.workItem.id);

    expect(result.status).toBe("needs_approval");
    expect(result.workItem.state).toBe("needs_approval");
    expect(result.workItem.lastError).toContain("审批");
    expect(f.workforce.getEmployee(f.employeeId)?.status).toBe("idle");
    expect(existsSync(join(f.root, "notes.txt"))).toBe(false);
  });
});

describe("WorkforceService 阶段 D 状态入口", () => {
  it("没有完整验证记录时不能标记 done", () => {
    const workforce = new WorkforceService({ db, now: () => clock });
    const role = workforce.createRole({ name: "验证岗位" });
    const employee = workforce.createEmployee({
      roleId: role.id,
      name: "小乙",
      workspaceRoot: join(dataDir, "ws-verify"),
    });
    const item = workforce.createWorkItem({ employeeId: employee.id, title: "待验证", dod: ["ok"] });
    workforce.queueWorkItem(item.id);
    workforce.startWorkItem(item.id);
    workforce.beginVerification(item.id);

    try {
      workforce.completeWorkItem(item.id);
      throw new Error("预期抛出 MISSING_VERIFICATION");
    } catch (err) {
      expect(err).toBeInstanceOf(WorkforceError);
      expect((err as WorkforceError).code).toBe("MISSING_VERIFICATION");
    }
    expect(workforce.getWorkItem(item.id)?.state).toBe("verifying");
  });
});
