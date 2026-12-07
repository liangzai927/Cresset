/**
 * 员工层运行时 + IPC handler 集成测试（M4a 阶段 E）
 *
 * 这里不启动 Electron/daemon：直接用临时数据库装配 WorkforceRuntime，
 * 用一个确定性的 fake planner 跑通"建岗位 → 建员工 → 建任务 → 执行 → done"，
 * 验证 IPC handler 的参数校验、任务详情与失败收口。
 */
import { mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, migrate, openDb } from "@aegis/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createWorkforceMethods } from "../ipc/workforce-methods.js";
import type { ExecutionPlan, PlannerContext } from "./execution-loop.js";
import { WorkforceRuntime } from "./workforce-runtime.js";

let dir: string;
let db: Db;
let runtime: WorkforceRuntime;
let clock: number;

/** 与 methods.ts 一致的 RPC 错误构造器；测试里只关心 code/message */
function fail(code: number, message: string): Error {
  const error = new Error(message) as Error & { code: number };
  error.code = code;
  return error;
}

function makeRuntime(
  planner: (context: PlannerContext) => ExecutionPlan | Promise<ExecutionPlan>,
): WorkforceRuntime {
  return new WorkforceRuntime({
    db,
    dataDir: dir,
    now: () => clock,
    planner,
  });
}

/** 轮询到任务进入终态；执行器是异步的，测试不用 fake timer 以免卡住子进程 */
async function waitForTerminal(id: string): Promise<string> {
  for (let i = 0; i < 200; i += 1) {
    const item = runtime.workforce.getWorkItem(id);
    if (item && ["done", "failed", "cancelled", "needs_approval"].includes(item.state)) return item.state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`任务没有在预期时间内结束：${id}`);
}

/** 等到真正的终态；needs_approval 还会恢复，不能当终态 */
async function waitForSettled(id: string): Promise<string> {
  for (let i = 0; i < 200; i += 1) {
    const item = runtime.workforce.getWorkItem(id);
    if (item && ["done", "failed", "cancelled"].includes(item.state)) return item.state;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`任务没有在预期时间内收敛：${id}`);
}

async function createRoleAndEmployee(): Promise<{ roleId: string; employeeId: string }> {
  const role = runtime.createRole({
    name: "测试工程师",
    description: "在当前工作区执行只读检查",
    defaultTools: ["fs.list", "fs.read"],
    defaultDod: ["node.version"],
  });
  const employee = runtime.createEmployee({ roleId: role.id, name: "小测" });
  return { roleId: role.id, employeeId: employee.id };
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "aegis-workforce-")));
  db = openDb({ file: join(dir, "test.db") });
  migrate(db);
  clock = 1_800_000_000_000;
  runtime = makeRuntime(() => ({ steps: [{ kind: "tool", tool: "fs.list", args: { path: "." } }] }));
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("WorkforceRuntime + IPC", () => {
  it("创建岗位/员工时按员工 id 建工作区，并能生成任务视图", async () => {
    const { employeeId } = await createRoleAndEmployee();
    const employee = runtime.getEmployee(employeeId);
    expect(employee?.roleName).toBe("测试工程师");
    expect(employee?.workspaceRoot).toBe(join(dir, "employees", employeeId, "workspace"));
    expect(employee?.todayUsage.toolCalls).toBe(0);

    const item = runtime.createWorkItem({ employeeId, title: "列一下工作区" });
    expect(item.state).toBe("draft");
    expect(item.dod).toEqual(["node.version"]);

    const detail = runtime.getWorkItemDetail(item.id);
    expect(detail?.steps).toEqual([]);
    expect(detail?.budget.toolCalls).toBe(0);
  });

  it("start 走 ExecutionLoop 完成 DoD 验证并进入 done", async () => {
    const { employeeId } = await createRoleAndEmployee();
    const item = runtime.createWorkItem({ employeeId, title: "列出文件" });
    const started = runtime.startWorkItem(item.id);
    expect(started.ok).toBe(true);
    expect(["running", "queued"]).toContain(started.state);

    expect(await waitForTerminal(item.id)).toBe("done");
    const detail = runtime.getWorkItemDetail(item.id);
    expect(detail?.workItem.state).toBe("done");
    expect(detail?.steps.length).toBeGreaterThanOrEqual(3);
    expect(detail?.verifications.at(-1)?.status).toBe("passed");
    expect(detail?.budget.toolCalls).toBe(1);
  });

  it("planner 失败时任务落到 failed 并保留可读原因", async () => {
    runtime = makeRuntime(() => {
      throw new Error("模型没有返回 JSON 计划");
    });
    const { employeeId } = await createRoleAndEmployee();
    const item = runtime.createWorkItem({ employeeId, title: "会失败的任务" });
    runtime.startWorkItem(item.id);

    expect(await waitForTerminal(item.id)).toBe("failed");
    expect(runtime.workforce.getWorkItem(item.id)?.lastError).toContain("模型没有返回 JSON 计划");
  });

  it("IPC 参数校验拒绝非法输入，合法输入返回 id", async () => {
    const methods = createWorkforceMethods(runtime, fail);
    const call = (name: string) => {
      const fn = methods[name];
      if (!fn) throw new Error(`缺少 IPC 方法：${name}`);
      return fn;
    };
    await expect(call("role.create")({ name: "" })).rejects.toThrow("参数不合法");
    const created = (await call("role.create")({ name: "只读岗位" })) as { id: string };
    expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
    await expect(call("employee.create")({ roleId: created.id, name: "" })).rejects.toThrow("参数不合法");
    const employee = (await call("employee.create")({
      roleId: created.id,
      name: "员工甲",
    })) as { id: string; workspaceRoot: string };
    expect(employee.workspaceRoot).toContain(employee.id);
  });

  it("执行状态通过 workforce.changed 事件广播", async () => {
    const { employeeId } = await createRoleAndEmployee();
    const events: string[] = [];
    runtime.onChanged((event) => events.push(event.reason));
    const item = runtime.createWorkItem({ employeeId, title: "事件任务" });
    runtime.startWorkItem(item.id);
    await waitForTerminal(item.id);
    expect(events).toContain("workitem");
    expect(events).toContain("execution");
  });

  it("fs.write 挂起为 needs_approval，批准后写入并完成", async () => {
    runtime = makeRuntime(() => ({
      steps: [{ kind: "tool", tool: "fs.write", args: { path: "note.txt", content: "hello" } }],
    }));
    const role = runtime.createRole({
      name: "写作岗",
      defaultTools: ["fs.write"],
      defaultDod: ["node.version"],
    });
    const employee = runtime.createEmployee({ roleId: role.id, name: "小写" });
    const item = runtime.createWorkItem({ employeeId: employee.id, title: "写一个文件" });
    runtime.startWorkItem(item.id);

    expect(await waitForTerminal(item.id)).toBe("needs_approval");
    const detail = runtime.getWorkItemDetail(item.id);
    expect(detail?.approvals).toHaveLength(1);
    expect(detail?.approvals[0]?.status).toBe("pending");
    expect(detail?.approvals[0]?.action).toBe("写入 note.txt");
    const approval = detail?.approvals[0];
    if (!approval) throw new Error("缺少审批记录");
    runtime.resolveApproval(approval.id, "approved");
    expect(await waitForSettled(item.id)).toBe("done");
    expect(readFileSync(join(employee.workspaceRoot, "note.txt"), "utf8")).toBe("hello");
  });

  it("拒绝审批后任务落 failed，错误可见", async () => {
    runtime = makeRuntime(() => ({
      steps: [{ kind: "tool", tool: "fs.write", args: { path: "no.txt", content: "x" } }],
    }));
    const role = runtime.createRole({
      name: "写作岗",
      defaultTools: ["fs.write"],
      defaultDod: ["node.version"],
    });
    const employee = runtime.createEmployee({ roleId: role.id, name: "小拒" });
    const item = runtime.createWorkItem({ employeeId: employee.id, title: "会被拒绝" });
    runtime.startWorkItem(item.id);

    expect(await waitForTerminal(item.id)).toBe("needs_approval");
    const approval = runtime.getWorkItemDetail(item.id)?.approvals[0];
    expect(approval).toBeTruthy();
    if (!approval) throw new Error("缺少审批记录");
    runtime.resolveApproval(approval.id, "rejected");
    expect(await waitForSettled(item.id)).toBe("failed");
    expect(runtime.workforce.getWorkItem(item.id)?.lastError).toContain("拒绝");
  });

  it("运行中取消后执行器收敛为 cancelled，不改成 failed", async () => {
    runtime = makeRuntime(async () => {
      await new Promise((resolve) => setTimeout(resolve, 40));
      return { steps: [{ kind: "tool", tool: "fs.list", args: { path: "." } }] };
    });
    const { employeeId } = await createRoleAndEmployee();
    const item = runtime.createWorkItem({ employeeId, title: "取消任务" });
    runtime.startWorkItem(item.id);
    expect(runtime.workforce.getWorkItem(item.id)?.state).toBe("running");

    runtime.cancelWorkItem(item.id);
    expect(runtime.workforce.getWorkItem(item.id)?.state).toBe("cancelled");
    await new Promise((resolve) => setTimeout(resolve, 80));
    expect(runtime.workforce.getWorkItem(item.id)?.state).toBe("cancelled");
  });

  it("失败任务重试会清空旧证据并允许再次执行", async () => {
    let calls = 0;
    runtime = makeRuntime(() => {
      calls += 1;
      if (calls === 1) throw new Error("第一次计划失败");
      return { steps: [{ kind: "tool", tool: "fs.list", args: { path: "." } }] };
    });
    const { employeeId } = await createRoleAndEmployee();
    const item = runtime.createWorkItem({ employeeId, title: "重试任务" });
    runtime.startWorkItem(item.id);
    expect(await waitForTerminal(item.id)).toBe("failed");

    const queued = runtime.retryWorkItem(item.id);
    expect(queued.state).toBe("queued");
    expect(queued.lastError).toBeNull();
    const detail = runtime.getWorkItemDetail(item.id);
    expect(detail?.steps).toEqual([]);
    expect(detail?.verifications).toEqual([]);

    runtime.startWorkItem(item.id);
    expect(await waitForTerminal(item.id)).toBe("done");
    expect(calls).toBe(2);
  });

  it("审批在等待前已决议时 wait 立即返回，不丢决议", async () => {
    const { employeeId } = await createRoleAndEmployee();
    const item = runtime.createWorkItem({ employeeId, title: "审批竞态" });
    const approval = runtime.approvals.request({
      workItemId: item.id,
      action: "写入 race.txt",
      risk: "medium",
    });
    runtime.approvals.resolve(approval.id, "rejected", "user");
    await expect(runtime.approvals.wait(approval.id)).resolves.toBe("rejected");
  });

  it("审批等待中取消任务会过期审批并收敛为 cancelled", async () => {
    runtime = makeRuntime(() => ({
      steps: [{ kind: "tool", tool: "fs.write", args: { path: "cancel.txt", content: "x" } }],
    }));
    const role = runtime.createRole({
      name: "写作岗",
      defaultTools: ["fs.write"],
      defaultDod: ["node.version"],
    });
    const employee = runtime.createEmployee({ roleId: role.id, name: "小取" });
    const item = runtime.createWorkItem({ employeeId: employee.id, title: "等待中取消" });
    runtime.startWorkItem(item.id);
    expect(await waitForTerminal(item.id)).toBe("needs_approval");
    const approval = runtime.getWorkItemDetail(item.id)?.approvals[0];
    if (!approval) throw new Error("缺少审批记录");

    runtime.cancelWorkItem(item.id);
    expect(runtime.workforce.getWorkItem(item.id)?.state).toBe("cancelled");
    expect(runtime.approvals.get(approval.id)?.status).toBe("expired");
    expect(await waitForSettled(item.id)).toBe("cancelled");
  });

  it("启动恢复把 running/verifying/needs_approval 收口为 failed", async () => {
    const first = await createRoleAndEmployee();
    const running = runtime.createWorkItem({ employeeId: first.employeeId, title: "中断的 running" });
    runtime.workforce.queueWorkItem(running.id);
    runtime.workforce.startWorkItem(running.id);

    const second = runtime.createEmployee({ roleId: first.roleId, name: "小测二" });
    const waiting = runtime.createWorkItem({ employeeId: second.id, title: "中断的审批" });
    runtime.workforce.queueWorkItem(waiting.id);
    runtime.workforce.startWorkItem(waiting.id);
    runtime.workforce.pauseForApproval(waiting.id, "等待审批");
    const approval = runtime.approvals.request({
      workItemId: waiting.id,
      action: "写入 a.txt",
      risk: "medium",
    });

    expect(runtime.recoverInterrupted()).toBe(2);
    expect(runtime.workforce.getWorkItem(running.id)?.state).toBe("failed");
    expect(runtime.workforce.getWorkItem(waiting.id)?.state).toBe("failed");
    expect(runtime.approvals.get(approval.id)?.status).toBe("expired");
    expect(runtime.workforce.getEmployee(first.employeeId)?.status).toBe("idle");
    expect(runtime.workforce.getEmployee(second.id)?.status).toBe("idle");
  });
});
