/**
 * 员工层基础数据模型测试（M4a 阶段 A）
 *
 * 覆盖：
 *   - 迁移 0006 是否建出 role/employee/work_item 及关键约束；
 *   - 三个 DAO 的写入前校验、读取出口解码、默认值与唯一约束；
 *   - 外键与 CHECK 约束是否真的在数据库层生效。
 *
 * 时间全部来自测试内推进的虚拟时钟，不依赖真实时间。
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Db, migrate, openDb } from "./db.js";
import { EmployeeDao } from "./employee-dao.js";
import { RoleDao } from "./role-dao.js";
import { WorkItemDao } from "./work-item-dao.js";

let dir: string;
let db: Db;
let clock: { now: () => number; advance: (ms: number) => void };

/** 测试用可推进时钟 */
function makeClock(start = 1_700_000_000_000): { now: () => number; advance: (ms: number) => void } {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-workforce-"));
  db = openDb({ file: join(dir, "test.db") });
  migrate(db);
  clock = makeClock();
});

afterEach(() => {
  try {
    db.close();
  } catch {
    /* 已关闭 */
  }
  rmSync(dir, { recursive: true, force: true });
});

describe("迁移 0006：员工层核心表", () => {
  it("建出 role / employee / work_item 三张表", () => {
    const rows = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = rows.map((r) => r.name);
    expect(names).toEqual(expect.arrayContaining(["role", "employee", "work_item"]));
  });

  it("工作区唯一索引与工作项状态 CHECK 在数据库层生效", () => {
    const roleDao = new RoleDao(db, clock.now);
    const employeeDao = new EmployeeDao(db, clock.now);
    const workItemDao = new WorkItemDao(db, clock.now);
    const role = roleDao.create({ name: "测试岗位" });
    const employee = employeeDao.create({
      roleId: role.id,
      name: "员工甲",
      workspaceRoot: "/tmp/aegis-ws-a",
    });

    expect(() =>
      employeeDao.create({
        roleId: role.id,
        name: "员工乙",
        workspaceRoot: "/tmp/aegis-ws-a",
      }),
    ).toThrow(/UNIQUE/);

    const item = workItemDao.create({ employeeId: employee.id, title: "任务" });
    expect(() => db.prepare("UPDATE work_item SET state = 'bogus' WHERE id = ?").run(item.id)).toThrow(
      /CHECK/,
    );
    expect(() => db.prepare("UPDATE employee SET status = 'sleeping' WHERE id = ?").run(employee.id)).toThrow(
      /CHECK/,
    );
  });
});

describe("RoleDao", () => {
  it("创建岗位：补默认值、生成时间戳、可读回", () => {
    const dao = new RoleDao(db, clock.now);
    const role = dao.create({
      name: "前端工程师",
      description: "实现界面与交互",
      scope: ["写前端代码", "自测"],
      prohibited: ["不改数据库 schema"],
      defaultTools: ["read_file", "run_tests"],
      defaultDod: ["pnpm build 通过"],
    });

    expect(role).toMatchObject({
      name: "前端工程师",
      description: "实现界面与交互",
      scope: ["写前端代码", "自测"],
      prohibited: ["不改数据库 schema"],
      defaultTools: ["read_file", "run_tests"],
      defaultDod: ["pnpm build 通过"],
      version: 1,
    });
    expect(role.createdAt).toBe(clock.now());
    expect(role.updatedAt).toBe(clock.now());
    expect(dao.getById(role.id)).toEqual(role);
    expect(dao.getByName("前端工程师")).toEqual(role);
  });

  it("只给名称时清单为空、版本为 1", () => {
    const dao = new RoleDao(db, clock.now);
    const role = dao.create({ name: "只读岗位" });
    expect(role).toEqual({
      id: role.id,
      name: "只读岗位",
      description: "",
      scope: [],
      prohibited: [],
      defaultTools: [],
      defaultDod: [],
      version: 1,
      createdAt: clock.now(),
      updatedAt: clock.now(),
    });
  });

  it("非法输入在写库前被拒绝", () => {
    const dao = new RoleDao(db, clock.now);
    expect(() => dao.create({ name: "" })).toThrow();
    expect(() => dao.create({ name: "x", scope: [""] })).toThrow();
    expect(dao.count()).toBe(0);
  });

  it("同名岗位被唯一索引拒绝", () => {
    const dao = new RoleDao(db, clock.now);
    dao.create({ name: "重名岗位" });
    expect(() => dao.create({ name: "重名岗位" })).toThrow(/UNIQUE/);
    expect(dao.count()).toBe(1);
  });

  it("更新内容时版本自增，空 patch 不递增", () => {
    const dao = new RoleDao(db, clock.now);
    const role = dao.create({ name: "岗位", scope: ["旧职责"] });

    clock.advance(1_000);
    const updated = dao.update(role.id, { scope: ["新职责"] });
    expect(updated?.scope).toEqual(["新职责"]);
    expect(updated?.version).toBe(2);
    expect(updated?.updatedAt).toBe(clock.now());

    const untouched = dao.update(role.id, {});
    expect(untouched?.version).toBe(2);
    expect(untouched?.updatedAt).toBe(clock.now());
  });

  it("更新不存在的岗位返回 null", () => {
    const dao = new RoleDao(db, clock.now);
    expect(dao.update("missing", { name: "x" })).toBeNull();
  });

  it("列表按名称升序并遵守 limit", () => {
    const dao = new RoleDao(db, clock.now);
    dao.create({ name: "B 岗位" });
    dao.create({ name: "A 岗位" });
    expect(dao.list().map((r) => r.name)).toEqual(["A 岗位", "B 岗位"]);
    expect(dao.list({ limit: 1 }).map((r) => r.name)).toEqual(["A 岗位"]);
  });
});

describe("EmployeeDao", () => {
  it("创建员工：初始 idle、默认 L2/model、预算缺省为 null 维度", () => {
    const role = new RoleDao(db, clock.now).create({ name: "后端工程师" });
    const dao = new EmployeeDao(db, clock.now);
    const employee = dao.create({
      roleId: role.id,
      name: "后端甲",
      workspaceRoot: "/tmp/aegis-ws-backend-a",
    });

    expect(employee).toMatchObject({
      roleId: role.id,
      name: "后端甲",
      status: "idle",
      model: "default",
      dataClass: "L2",
      budget: {
        maxTokens: null,
        maxCostUsd: null,
        maxDurationS: null,
        maxToolCalls: null,
      },
    });
    expect(employee.createdAt).toBe(clock.now());
    expect(dao.getById(employee.id)).toEqual(employee);
  });

  it("预算按维度保存，未给出的维度补 null", () => {
    const role = new RoleDao(db, clock.now).create({ name: "岗位" });
    const dao = new EmployeeDao(db, clock.now);
    const employee = dao.create({
      roleId: role.id,
      name: "员工",
      workspaceRoot: "/tmp/aegis-ws-budget",
      budget: { maxTokens: 10_000, maxToolCalls: 200 },
    });

    expect(employee.budget).toEqual({
      maxTokens: 10_000,
      maxCostUsd: null,
      maxDurationS: null,
      maxToolCalls: 200,
    });
  });

  it("岗位不存在时外键拒绝创建", () => {
    const dao = new EmployeeDao(db, clock.now);
    expect(() =>
      dao.create({
        roleId: "missing-role",
        name: "孤儿员工",
        workspaceRoot: "/tmp/aegis-ws-orphan",
      }),
    ).toThrow(/FOREIGN KEY/);
    expect(dao.list()).toEqual([]);
  });

  it("按工作区反查员工（工作区唯一）", () => {
    const role = new RoleDao(db, clock.now).create({ name: "岗位" });
    const dao = new EmployeeDao(db, clock.now);
    const employee = dao.create({
      roleId: role.id,
      name: "员工",
      workspaceRoot: "/tmp/aegis-ws-lookup",
    });

    expect(dao.getByWorkspace("/tmp/aegis-ws-lookup")).toEqual(employee);
    expect(dao.getByWorkspace("/tmp/aegis-ws-other")).toBeNull();
  });

  it("更新资料与状态；不存在的员工返回 false/null", () => {
    const role = new RoleDao(db, clock.now).create({ name: "岗位" });
    const dao = new EmployeeDao(db, clock.now);
    const employee = dao.create({
      roleId: role.id,
      name: "员工",
      workspaceRoot: "/tmp/aegis-ws-update",
    });

    clock.advance(500);
    const updated = dao.update(employee.id, { name: "改名员工", model: "strong" });
    expect(updated?.name).toBe("改名员工");
    expect(updated?.model).toBe("strong");
    expect(updated?.updatedAt).toBe(clock.now());

    expect(dao.setStatus(employee.id, "paused")).toBe(true);
    expect(dao.getById(employee.id)?.status).toBe("paused");
    expect(dao.setStatus("missing", "idle")).toBe(false);
    expect(dao.update("missing", { name: "x" })).toBeNull();
  });

  it("列表按岗位/状态过滤", () => {
    const roleA = new RoleDao(db, clock.now).create({ name: "岗位 A" });
    const roleB = new RoleDao(db, clock.now).create({ name: "岗位 B" });
    const dao = new EmployeeDao(db, clock.now);
    const a = dao.create({ roleId: roleA.id, name: "A", workspaceRoot: "/tmp/aegis-ws-a" });
    dao.create({ roleId: roleB.id, name: "B", workspaceRoot: "/tmp/aegis-ws-b" });

    expect(dao.list({ roleId: roleA.id }).map((e) => e.name)).toEqual(["A"]);
    dao.setStatus(a.id, "running");
    expect(dao.list({ status: "running" }).map((e) => e.name)).toEqual(["A"]);
  });
});

describe("WorkItemDao", () => {
  function makeEmployee(): { roleId: string; employeeId: string } {
    const role = new RoleDao(db, clock.now).create({ name: "岗位" });
    const employee = new EmployeeDao(db, clock.now).create({
      roleId: role.id,
      name: "员工",
      workspaceRoot: `/tmp/aegis-ws-${role.id}`,
    });
    return { roleId: role.id, employeeId: employee.id };
  }

  it("创建任务：固定 draft、默认 normal、生命周期时间为 null", () => {
    const { employeeId } = makeEmployee();
    const dao = new WorkItemDao(db, clock.now);
    const item = dao.create({
      employeeId,
      title: "实现登录页",
      brief: "完成表单与校验",
      priority: "high",
      dod: ["单测通过"],
      budget: { maxCostUsd: 1.5, maxDurationS: 1_800 },
    });

    expect(item).toMatchObject({
      employeeId,
      title: "实现登录页",
      brief: "完成表单与校验",
      state: "draft",
      priority: "high",
      dod: ["单测通过"],
      budget: {
        maxTokens: null,
        maxCostUsd: 1.5,
        maxDurationS: 1_800,
        maxToolCalls: null,
      },
      startedAt: null,
      finishedAt: null,
      lastError: null,
    });
    expect(dao.getById(item.id)).toEqual(item);
  });

  it("员工不存在时外键拒绝创建", () => {
    const dao = new WorkItemDao(db, clock.now);
    expect(() => dao.create({ employeeId: "missing", title: "任务" })).toThrow(/FOREIGN KEY/);
    expect(dao.list()).toEqual([]);
  });

  it("非法优先级在写库前被拒绝", () => {
    const { employeeId } = makeEmployee();
    const dao = new WorkItemDao(db, clock.now);
    // 故意绕过 TS 类型，验证运行期 Zod 仍然拦截
    expect(() => dao.create({ employeeId, title: "任务", priority: "urgent" as "normal" })).toThrow();
  });

  it("更新内容不会碰状态与生命周期字段", () => {
    const { employeeId } = makeEmployee();
    const dao = new WorkItemDao(db, clock.now);
    const item = dao.create({ employeeId, title: "旧标题" });

    clock.advance(100);
    const updated = dao.update(item.id, { title: "新标题", priority: "low" });
    expect(updated?.title).toBe("新标题");
    expect(updated?.priority).toBe("low");
    expect(updated?.state).toBe("draft");
    expect(updated?.startedAt).toBeNull();
    expect(updated?.updatedAt).toBe(clock.now());
  });

  it("列表按员工/状态过滤，默认按创建时间倒序", () => {
    const { employeeId } = makeEmployee();
    const dao = new WorkItemDao(db, clock.now);
    const first = dao.create({ employeeId, title: "先创建" });
    clock.advance(100);
    const second = dao.create({ employeeId, title: "后创建" });

    expect(dao.list().map((i) => i.id)).toEqual([second.id, first.id]);
    expect(dao.list({ employeeId }).length).toBe(2);
    expect(dao.list({ state: "draft" }).length).toBe(2);
    expect(dao.list({ state: "done" })).toEqual([]);
  });
});
