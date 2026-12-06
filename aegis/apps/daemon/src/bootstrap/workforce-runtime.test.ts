/**
 * 员工层运行时 + IPC handler 集成测试（M4a 阶段 E）
 *
 * 这里不启动 Electron/daemon：直接用临时数据库装配 WorkforceRuntime，
 * 用一个确定性的 fake planner 跑通"建岗位 → 建员工 → 建任务 → 执行 → done"，
 * 验证 IPC handler 的参数校验、任务详情与失败收口。
 */
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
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
});
