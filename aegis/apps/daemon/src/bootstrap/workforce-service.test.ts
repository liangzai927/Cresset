/**
 * WorkforceService 测试（M4a 阶段 B）
 *
 * 覆盖三类行为：
 *   1. 创建入口的业务前置检查（重名岗位、未知岗位、工作区冲突、未知员工）；
 *   2. 工作项与员工的状态迁移，包括非法迁移、失败原因校验与时间戳；
 *   3. 并发裁决：员工已有 running 任务或状态不是 idle 时不能领取，
 *      失败必须整体回滚，不能留下半截状态。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Employee, Role } from "@aegis/contracts";
import { type Db, EmployeeDao, migrate, openDb, WorkItemDao } from "@aegis/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkforceError, type WorkforceErrorCode, WorkforceService } from "./workforce-service.js";
import { canTransitionEmployee, WORK_ITEM_TRANSITIONS } from "./workforce-state.js";

let dir: string;
let db: Db;
let clock: number;
let service: WorkforceService;
let role: Role;
let employee: Employee;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-workforce-"));
  clock = 1_800_000_000_000;
  db = openDb({ file: join(dir, "test.db") });
  migrate(db, () => clock);
  service = new WorkforceService({ db, now: () => clock });
  role = service.createRole({ name: "工程师", description: "写代码并自测" });
  employee = service.createEmployee({
    roleId: role.id,
    name: "小艾",
    workspaceRoot: join(dir, "ws-employee-1"),
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 断言抛出的 WorkforceError 带有指定错误码，避免只匹配中文消息 */
function expectCode(fn: () => unknown, code: WorkforceErrorCode): void {
  try {
    fn();
    throw new Error(`预期抛出 WorkforceError(${code})，但调用成功`);
  } catch (err) {
    expect(err).toBeInstanceOf(WorkforceError);
    expect((err as WorkforceError).code).toBe(code);
  }
}

/** 创建一个 draft 工作项 */
function makeItem(title = "实现登录页"): string {
  return service.createWorkItem({ employeeId: employee.id, title }).id;
}

describe("创建入口的业务检查", () => {
  it("岗位与员工创建后使用预期默认值", () => {
    expect(role.version).toBe(1);
    expect(employee.status).toBe("idle");
    expect(employee.dataClass).toBe("L2");
  });

  it("重名岗位被拒绝，而不是抛 SQLite 原始错误", () => {
    expectCode(() => service.createRole({ name: "工程师" }), "ROLE_NAME_CONFLICT");
  });

  it("岗位改名冲突被映射，正常更新自增版本，未知岗位返回 null", () => {
    const other = service.createRole({ name: "产品经理" });
    expectCode(() => service.updateRole(other.id, { name: "工程师" }), "ROLE_NAME_CONFLICT");

    const updated = service.updateRole(role.id, { description: "写代码、自测并交付" });
    expect(updated?.version).toBe(2);
    expect(updated?.description).toBe("写代码、自测并交付");
    expect(service.updateRole("missing-role", { description: "x" })).toBeNull();
  });

  it("岗位不存在时不能创建员工", () => {
    expectCode(
      () =>
        service.createEmployee({
          roleId: "missing-role",
          name: "孤儿",
          workspaceRoot: join(dir, "ws-orphan"),
        }),
      "ROLE_NOT_FOUND",
    );
  });

  it("同一工作区不能注册第二个员工", () => {
    expectCode(
      () =>
        service.createEmployee({
          roleId: role.id,
          name: "小乙",
          workspaceRoot: employee.workspaceRoot,
        }),
      "EMPLOYEE_WORKSPACE_CONFLICT",
    );
  });

  it("工作项创建后为 draft，未知员工被拒绝", () => {
    const item = service.getWorkItem(makeItem());
    expect(item?.state).toBe("draft");
    expect(item?.startedAt).toBeNull();
    expect(item?.finishedAt).toBeNull();
    expectCode(
      () => service.createWorkItem({ employeeId: "missing-employee", title: "孤儿任务" }),
      "EMPLOYEE_NOT_FOUND",
    );
  });
});

describe("工作项状态机", () => {
  it("draft → queued，并刷新 updated_at", () => {
    const id = makeItem();
    const before = service.getWorkItem(id);
    clock += 1_000;
    const queued = service.queueWorkItem(id);
    expect(queued.state).toBe("queued");
    expect(queued.startedAt).toBeNull();
    expect(queued.finishedAt).toBeNull();
    expect(queued.updatedAt).toBe(clock);
    expect(before?.updatedAt).toBeLessThan(queued.updatedAt);
  });

  it("重复入队是非法迁移", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    expectCode(() => service.queueWorkItem(id), "INVALID_TRANSITION");
  });

  it("领取任务同时把员工置为 running 并记录 started_at", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    clock += 5_000;
    const result = service.startWorkItem(id);

    expect(result.workItem.state).toBe("running");
    expect(result.workItem.startedAt).toBe(clock);
    expect(result.workItem.finishedAt).toBeNull();
    expect(result.employee.status).toBe("running");
    expect(service.getEmployee(employee.id)?.status).toBe("running");
  });

  it("draft 不能直接领取", () => {
    const id = makeItem();
    expectCode(() => service.startWorkItem(id), "INVALID_TRANSITION");
    expect(service.getEmployee(employee.id)?.status).toBe("idle");
  });

  it("员工已暂停时不能领取，任务保持 queued", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    service.pauseEmployee(employee.id);
    expectCode(() => service.startWorkItem(id), "EMPLOYEE_BUSY");
    expect(service.getWorkItem(id)?.state).toBe("queued");
  });

  it("已有 running 任务时拒绝第二个任务，且整体回滚", () => {
    const first = makeItem("第一个任务");
    service.queueWorkItem(first);
    service.startWorkItem(first);

    // 人为把员工改回 idle，模拟"员工状态与任务状态不一致"的脏数据
    const employees = new EmployeeDao(db, () => clock);
    employees.setStatus(employee.id, "idle");

    const second = makeItem("第二个任务");
    service.queueWorkItem(second);
    expectCode(() => service.startWorkItem(second), "EMPLOYEE_BUSY");

    expect(service.getWorkItem(second)?.state).toBe("queued");
    expect(service.getEmployee(employee.id)?.status).toBe("idle");
    expect(service.getWorkItem(first)?.state).toBe("running");
  });

  it("取消 queued 任务：任务进入 cancelled，员工不受影响", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    clock += 2_000;
    const cancelled = service.cancelWorkItem(id);

    expect(cancelled.state).toBe("cancelled");
    expect(cancelled.finishedAt).toBe(clock);
    expect(service.getEmployee(employee.id)?.status).toBe("idle");
  });

  it("取消 running 任务：员工回到 idle", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    service.startWorkItem(id);
    const cancelled = service.cancelWorkItem(id);

    expect(cancelled.state).toBe("cancelled");
    expect(service.getEmployee(employee.id)?.status).toBe("idle");
  });

  it("draft 不能直接取消", () => {
    expectCode(() => service.cancelWorkItem(makeItem()), "INVALID_TRANSITION");
  });

  it("失败任务记录 last_error 与 finished_at，并释放员工", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    service.startWorkItem(id);
    clock += 3_000;

    const failed = service.failWorkItem(id, "  编译失败：缺少依赖  ");
    expect(failed.state).toBe("failed");
    expect(failed.lastError).toBe("编译失败：缺少依赖");
    expect(failed.finishedAt).toBe(clock);
    expect(service.getEmployee(employee.id)?.status).toBe("idle");
  });

  it("verifying 中失败同样释放员工（阶段 D 的验证不通过路径）", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    service.startWorkItem(id);
    // 阶段 B 还没有验证入口，直接改库模拟执行器把任务推进到 verifying
    new WorkItemDao(db, () => clock).transitionState(id, "running", "verifying");

    const failed = service.failWorkItem(id, "验证脚本退出码为 1");
    expect(failed.state).toBe("failed");
    expect(service.getEmployee(employee.id)?.status).toBe("idle");
  });

  it("空失败原因与超长失败原因都被拒绝，任务不变", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    service.startWorkItem(id);

    expectCode(() => service.failWorkItem(id, "   "), "INVALID_INPUT");
    expectCode(() => service.failWorkItem(id, "x".repeat(2_001)), "INVALID_INPUT");
    expect(service.getWorkItem(id)?.state).toBe("running");
  });

  it("终态不能回退；failed 只能走显式重试回到 queued", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    service.startWorkItem(id);
    service.failWorkItem(id, "失败");
    expectCode(() => service.cancelWorkItem(id), "INVALID_TRANSITION");
    expectCode(() => service.queueWorkItem(id), "INVALID_TRANSITION");
    expect(service.retryWorkItem(id).state).toBe("queued");
    expectCode(() => service.queueWorkItem(id), "INVALID_TRANSITION");
  });

  it("不存在的任务在迁移入口返回 WORK_ITEM_NOT_FOUND", () => {
    expectCode(() => service.queueWorkItem("missing"), "WORK_ITEM_NOT_FOUND");
    expectCode(() => service.startWorkItem("missing"), "WORK_ITEM_NOT_FOUND");
    expectCode(() => service.cancelWorkItem("missing"), "WORK_ITEM_NOT_FOUND");
    expectCode(() => service.failWorkItem("missing", "原因"), "WORK_ITEM_NOT_FOUND");
  });
});

describe("员工状态机", () => {
  it("idle → paused → idle", () => {
    expect(service.pauseEmployee(employee.id).status).toBe("paused");
    expect(service.resumeEmployee(employee.id).status).toBe("idle");
  });

  it("running 员工不能暂停（阶段 B 没有暂停执行中任务的能力）", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    service.startWorkItem(id);
    expectCode(() => service.pauseEmployee(employee.id), "INVALID_TRANSITION");
    expect(service.getEmployee(employee.id)?.status).toBe("running");
  });

  it("idle → error → idle，重复恢复是非法迁移", () => {
    expect(service.markEmployeeError(employee.id).status).toBe("error");
    expect(service.recoverEmployee(employee.id).status).toBe("idle");
    expectCode(() => service.recoverEmployee(employee.id), "INVALID_TRANSITION");
  });

  it("暂停中的员工可以恢复到 idle，不存在的员工返回 EMPLOYEE_NOT_FOUND", () => {
    service.pauseEmployee(employee.id);
    expect(service.resumeEmployee(employee.id).status).toBe("idle");
    expectCode(() => service.pauseEmployee("missing"), "EMPLOYEE_NOT_FOUND");
  });

  it("running 员工不能直接标记 error，必须先让任务失败并回到 idle", () => {
    const id = makeItem();
    service.queueWorkItem(id);
    service.startWorkItem(id);
    expectCode(() => service.markEmployeeError(employee.id), "INVALID_TRANSITION");
    expect(service.getWorkItem(id)?.state).toBe("running");
  });

  it("状态表不允许 running → paused，也不允许 done 继续迁移", () => {
    expect(canTransitionEmployee("running", "paused")).toBe(false);
    expect(canTransitionEmployee("running", "error")).toBe(false);
    expect(canTransitionEmployee("idle", "running")).toBe(true);
    expect(WORK_ITEM_TRANSITIONS.done).toEqual([]);
  });
});
