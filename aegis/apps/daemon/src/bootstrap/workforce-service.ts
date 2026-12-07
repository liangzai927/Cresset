/**
 * WorkforceService（M4a 阶段 B）
 *
 * 员工层唯一的业务入口：岗位/员工/工作项的基本操作，以及**唯一合法的状态迁移**。
 * 阶段 A 的三个 DAO 只做持久化，不判断"能不能从 queued 变成 running"；
 * 这里把状态表、并发裁决与生命周期时间戳收拢到一处，避免 UI/IPC 各自实现一套。
 *
 * 关键约束：
 *   - 一个员工同时只能有一个 running 工作项：先 CAS 员工 idle → running，
 *     再 CAS 工作项 queued → running，两者在同一事务里，失败一起回滚；
 *   - `done` 没有公开入口：按设计 §6.1，进入 done 必须先有 verification passed，
 *     而验证表在阶段 D 才落地，阶段 B 不能提供绕过验证的路径；
 *   - 所有时间戳来自注入的 `now`，禁止直接调用 `Date.now()`。
 */

import type { Employee, Role, WorkItem } from "@aegis/contracts";
import {
  type CreateEmployeeInput,
  type CreateRoleInput,
  type CreateWorkItemInput,
  type Db,
  EmployeeDao,
  type ListEmployeesFilter,
  type ListRolesFilter,
  type ListWorkItemsFilter,
  RoleDao,
  type UpdateRolePatch,
  VerificationDao,
  WorkItemDao,
} from "@aegis/storage";
import { canTransitionEmployee, canTransitionWorkItem } from "./workforce-state.js";

/** 员工层可区分的失败原因；IPC 层在阶段 E 把它映射成错误码 */
export type WorkforceErrorCode =
  | "ROLE_NOT_FOUND"
  | "ROLE_NAME_CONFLICT"
  | "EMPLOYEE_NOT_FOUND"
  | "EMPLOYEE_WORKSPACE_CONFLICT"
  | "WORK_ITEM_NOT_FOUND"
  | "INVALID_TRANSITION"
  | "EMPLOYEE_BUSY"
  | "CONFLICT"
  | "INVALID_INPUT"
  | "MISSING_VERIFICATION";

/**
 * 员工层业务错误。
 *
 * 为什么不用通用的 Error：调用方（IPC/UI）需要按 `code` 区分"任务不存在"与
 * "员工正忙"，只靠中文消息匹配字符串会在改文案时悄悄坏掉。
 */
export class WorkforceError extends Error {
  /** 稳定的机器可读错误码 */
  readonly code: WorkforceErrorCode;

  constructor(code: WorkforceErrorCode, message: string) {
    super(message);
    this.name = "WorkforceError";
    this.code = code;
  }
}

/** 构造 WorkforceService 的依赖；`now` 必须由调用方注入（测试用虚拟时钟） */
export interface WorkforceServiceOptions {
  /** 已迁移的数据库句柄 */
  db: Db;
  /** 当前时间（UTC 毫秒） */
  now: () => number;
}

/** 领取任务成功后的结果：任务与员工的新状态一起返回，便于调用方直接刷新界面 */
export interface WorkItemStartResult {
  /** 已进入 running 的工作项 */
  workItem: WorkItem;
  /** 已进入 running 的员工 */
  employee: Employee;
}

/** 员工层服务：岗位/员工/工作项的查询、创建与状态迁移 */
export class WorkforceService {
  readonly #db: Db;
  readonly #now: () => number;
  readonly #roles: RoleDao;
  readonly #employees: EmployeeDao;
  readonly #workItems: WorkItemDao;
  readonly #verifications: VerificationDao;

  constructor(options: WorkforceServiceOptions) {
    this.#db = options.db;
    this.#now = options.now;
    this.#roles = new RoleDao(options.db, options.now);
    this.#employees = new EmployeeDao(options.db, options.now);
    this.#workItems = new WorkItemDao(options.db, options.now);
    this.#verifications = new VerificationDao(options.db, options.now);
  }

  // ── 岗位 ──────────────────────────────────────────────────────────────

  /** 创建岗位；同名岗位会以 `ROLE_NAME_CONFLICT` 拒绝，而不是抛 SQLite 原始错误 */
  createRole(input: CreateRoleInput): Role {
    if (this.#roles.getByName(input.name)) {
      throw new WorkforceError("ROLE_NAME_CONFLICT", `岗位名已存在：${input.name}`);
    }
    return this.#roles.create(input);
  }

  /**
   * 部分更新岗位。
   *
   * 改名与创建走同一套重名检查：岗位名是唯一索引，提前映射成
   * `ROLE_NAME_CONFLICT` 比把 SQLite 原始约束错误抛给 UI 更可控。
   * 岗位不存在返回 null，版本号由 DAO 自增。
   */
  updateRole(id: string, patch: UpdateRolePatch): Role | null {
    return this.#db.transaction(() => {
      const current = this.#roles.getById(id);
      if (!current) return null;
      if (patch.name !== undefined && patch.name !== current.name && this.#roles.getByName(patch.name)) {
        throw new WorkforceError("ROLE_NAME_CONFLICT", `岗位名已存在：${patch.name}`);
      }
      return this.#roles.update(id, patch);
    });
  }

  /** 列出岗位（按名称升序） */
  listRoles(filter: ListRolesFilter = {}): Role[] {
    return this.#roles.list(filter);
  }

  /** 按 id 读取岗位；不存在返回 null */
  getRole(id: string): Role | null {
    return this.#roles.getById(id);
  }

  // ── 员工 ──────────────────────────────────────────────────────────────

  /**
   * 创建员工。
   *
   * 工作区目录的创建与 realpath 校验属于阶段 C 的 WorkspaceService；
   * 这里只做"岗位存在"与"工作区未被占用"两项业务前置检查。
   */
  createEmployee(input: CreateEmployeeInput): Employee {
    this.#requireRole(input.roleId);
    if (this.#employees.getByWorkspace(input.workspaceRoot)) {
      throw new WorkforceError(
        "EMPLOYEE_WORKSPACE_CONFLICT",
        `工作区已被其他员工占用：${input.workspaceRoot}`,
      );
    }
    return this.#employees.create(input);
  }

  /** 按 id 读取员工；不存在返回 null */
  getEmployee(id: string): Employee | null {
    return this.#employees.getById(id);
  }

  /** 列出员工（按创建时间升序） */
  listEmployees(filter: ListEmployeesFilter = {}): Employee[] {
    return this.#employees.list(filter);
  }

  /**
   * 暂停员工。
   *
   * 只允许 idle → paused：阶段 B 无法暂停正在执行的任务，先暂停员工会让
   * "员工 paused、任务仍 running"变成不一致状态。running 员工请先取消任务。
   */
  pauseEmployee(id: string): Employee {
    return this.#db.transaction(() => {
      const employee = this.#requireEmployee(id);
      this.#assertEmployeeTransition(employee.status, "paused");
      const moved = this.#employees.transitionStatus(id, employee.status, "paused");
      if (!moved) throw this.#conflict("员工状态已被其他操作改变，暂停失败");
      return moved;
    });
  }

  /** 恢复被暂停的员工（paused → idle）；恢复后仍需重新领取任务 */
  resumeEmployee(id: string): Employee {
    return this.#db.transaction(() => {
      const employee = this.#requireEmployee(id);
      this.#assertEmployeeTransition(employee.status, "idle");
      const moved = this.#employees.transitionStatus(id, employee.status, "idle");
      if (!moved) throw this.#conflict("员工状态已被其他操作改变，恢复失败");
      return moved;
    });
  }

  /** 把员工标记为 error（仅 idle → error），表示需要人工处理；running 员工必须先失败任务 */
  markEmployeeError(id: string): Employee {
    return this.#db.transaction(() => {
      const employee = this.#requireEmployee(id);
      this.#assertEmployeeTransition(employee.status, "error");
      const moved = this.#employees.transitionStatus(id, employee.status, "error");
      if (!moved) throw this.#conflict("员工状态已被其他操作改变，标记失败状态失败");
      return moved;
    });
  }

  /** 从 error 恢复到 idle；不自动重跑失败任务，重试由用户显式发起 */
  recoverEmployee(id: string): Employee {
    return this.#db.transaction(() => {
      const employee = this.#requireEmployee(id);
      this.#assertEmployeeTransition(employee.status, "idle");
      const moved = this.#employees.transitionStatus(id, employee.status, "idle");
      if (!moved) throw this.#conflict("员工状态已被其他操作改变，恢复失败");
      return moved;
    });
  }

  // ── 工作项 ────────────────────────────────────────────────────────────

  /** 创建 draft 工作项；员工不存在时以 `EMPLOYEE_NOT_FOUND` 拒绝 */
  createWorkItem(input: CreateWorkItemInput): WorkItem {
    if (!this.#employees.getById(input.employeeId)) {
      throw new WorkforceError("EMPLOYEE_NOT_FOUND", `员工不存在：${input.employeeId}`);
    }
    return this.#workItems.create(input);
  }

  /** 按 id 读取工作项；不存在返回 null */
  getWorkItem(id: string): WorkItem | null {
    return this.#workItems.getById(id);
  }

  /** 列出工作项（按创建时间倒序） */
  listWorkItems(filter: ListWorkItemsFilter = {}): WorkItem[] {
    return this.#workItems.list(filter);
  }

  /** 把 draft 工作项放入队列（draft → queued），等待员工领取 */
  queueWorkItem(id: string): WorkItem {
    return this.#db.transaction(() => {
      const item = this.#requireWorkItem(id);
      // failed → queued 只属于显式重试；普通入队仍只接受 draft。
      if (item.state !== "draft") {
        throw new WorkforceError(
          "INVALID_TRANSITION",
          `工作项不能从 ${item.state} 迁移到 queued（重试请走 retryWorkItem）`,
        );
      }
      this.#assertWorkItemTransition(item.state, "queued");
      const moved = this.#workItems.transitionState(id, item.state, "queued");
      if (!moved) throw this.#conflict("工作项状态已被其他操作改变，入队失败");
      return moved;
    });
  }

  /**
   * 员工领取任务（queued → running）。
   *
   * 同一事务里完成三件事：确认工作项仍是 queued、确认员工 idle 且没有其他
   * running 任务、把员工与工作项分别 CAS 到 running。任一步失败整体回滚，
   * 不会出现"员工 running 但任务还 queued"的半截状态。
   */
  startWorkItem(id: string): WorkItemStartResult {
    return this.#db.transaction(() => {
      const item = this.#requireWorkItem(id);
      this.#assertWorkItemTransition(item.state, "running");

      const employee = this.#requireEmployee(item.employeeId);
      if (employee.status !== "idle") {
        throw new WorkforceError("EMPLOYEE_BUSY", `员工当前状态为 ${employee.status}，不能领取任务`);
      }
      const running = this.#workItems.list({
        employeeId: employee.id,
        state: "running",
        limit: 1,
      });
      if (running.length > 0) {
        throw new WorkforceError("EMPLOYEE_BUSY", `员工已有运行中的任务：${running[0]?.id ?? "unknown"}`);
      }

      const movedEmployee = this.#employees.transitionStatus(employee.id, "idle", "running");
      if (!movedEmployee) {
        throw new WorkforceError("EMPLOYEE_BUSY", "员工已被其他任务领取");
      }

      const at = this.#now();
      const movedItem = this.#workItems.transitionState(id, "queued", "running", {
        startedAt: at,
        finishedAt: null,
        lastError: null,
      });
      if (!movedItem) throw this.#conflict("工作项状态已被其他操作改变，领取失败");

      return { workItem: movedItem, employee: movedEmployee };
    });
  }

  /**
   * 取消工作项（queued/running → cancelled）。
   *
   * 如果取消的是 running 任务，同时把员工从 running 放回 idle；
   * 员工若已因其他原因不在 running，则只取消任务，不强行覆盖员工状态。
   */
  cancelWorkItem(id: string): WorkItem {
    return this.#db.transaction(() => {
      const item = this.#requireWorkItem(id);
      this.#assertWorkItemTransition(item.state, "cancelled");
      const at = this.#now();
      const moved = this.#workItems.transitionState(id, item.state, "cancelled", {
        finishedAt: at,
      });
      if (!moved) throw this.#conflict("工作项状态已被其他操作改变，取消失败");

      // 取消只发生在 queued/running；queued 时员工本来就是 idle，
      // 这次 CAS 自然空转，不需要按状态分支。
      this.#employees.transitionStatus(item.employeeId, "running", "idle");
      return moved;
    });
  }

  /**
   * 标记工作项失败（running/verifying → failed）。
   *
   * `last_error` 是设计要求的"失败必须有证据"的入口；空原因或超长原因直接拒绝，
   * 不写入一条无法解释的失败记录。成功后把员工放回 idle。
   */
  failWorkItem(id: string, rawReason: string): WorkItem {
    const reason = rawReason.trim();
    if (reason.length === 0) {
      throw new WorkforceError("INVALID_INPUT", "失败原因不能为空");
    }
    if (reason.length > 2_000) {
      throw new WorkforceError("INVALID_INPUT", "失败原因不能超过 2000 字");
    }

    return this.#db.transaction(() => {
      const item = this.#requireWorkItem(id);
      this.#assertWorkItemTransition(item.state, "failed");
      const at = this.#now();
      const moved = this.#workItems.transitionState(id, item.state, "failed", {
        finishedAt: at,
        lastError: reason,
      });
      if (!moved) throw this.#conflict("工作项状态已被其他操作改变，标记失败失败");

      // 失败可能从 running / verifying 进入；needs_approval 在阶段 F 才有
      // 恢复路径。统一尝试 running → idle，员工已不在 running 就空转。
      this.#employees.transitionStatus(item.employeeId, "running", "idle");
      return moved;
    });
  }

  /**
   * 进入验证阶段（running → verifying）。
   *
   * 员工保持 running：验证仍是该任务的工作时间，不能让另一个任务抢进来。
   * 验证失败由 `failWorkItem` 收口，验证通过由 `completeWorkItem` 收口。
   */
  beginVerification(id: string): WorkItem {
    return this.#db.transaction(() => {
      const item = this.#requireWorkItem(id);
      this.#assertWorkItemTransition(item.state, "verifying");
      const moved = this.#workItems.transitionState(id, item.state, "verifying");
      if (!moved) throw this.#conflict("工作项状态已被其他操作改变，进入验证失败");
      return moved;
    });
  }

  /**
   * 验证通过后完成任务（verifying → done）。
   *
   * `done` 的唯一入口：必须存在完整通过的 verification 记录（至少一条且全部
   * passed）。这条检查放在服务层而不是调用方，是为了让任何未来的 IPC/脚本
   * 都无法绕过"没验证不能 done"。
   */
  completeWorkItem(id: string): WorkItem {
    return this.#db.transaction(() => {
      const item = this.#requireWorkItem(id);
      this.#assertWorkItemTransition(item.state, "done");
      if (!this.#verifications.hasCompletePass(id)) {
        throw new WorkforceError("MISSING_VERIFICATION", "没有完整通过的验证记录，不能标记完成");
      }

      const moved = this.#workItems.transitionState(id, item.state, "done", {
        finishedAt: this.#now(),
      });
      if (!moved) throw this.#conflict("工作项状态已被其他操作改变，完成任务失败");

      this.#employees.transitionStatus(item.employeeId, "running", "idle");
      return moved;
    });
  }

  /**
   * 因等待人工审批挂起（running → needs_approval）。
   *
   * 审批决议与恢复由阶段 F 的 ApprovalService/运行时负责。
   * 原因写进 `last_error` 仅作为界面可见说明，不代表任务失败。
   */
  pauseForApproval(id: string, rawReason: string): WorkItem {
    const reason = rawReason.trim();
    if (reason.length === 0) {
      throw new WorkforceError("INVALID_INPUT", "审批原因不能为空");
    }
    if (reason.length > 2_000) {
      throw new WorkforceError("INVALID_INPUT", "审批原因不能超过 2000 字");
    }

    return this.#db.transaction(() => {
      const item = this.#requireWorkItem(id);
      this.#assertWorkItemTransition(item.state, "needs_approval");
      const moved = this.#workItems.transitionState(id, item.state, "needs_approval", {
        lastError: reason,
      });
      if (!moved) throw this.#conflict("工作项状态已被其他操作改变，挂起审批失败");

      this.#employees.transitionStatus(item.employeeId, "running", "idle");
      return moved;
    });
  }

  /**
   * 审批通过后从 needs_approval 恢复到 running。
   *
   * 员工必须仍在 idle 才能恢复；如果用户在等待审批期间暂停了员工，
   * 本次恢复失败，任务保持 needs_approval，由用户先恢复员工再审批。
   * 审批等待本身不消耗员工配额，恢复后才继续执行。
   */
  resumeForApproval(id: string): WorkItem {
    return this.#db.transaction(() => {
      const item = this.#requireWorkItem(id);
      this.#assertWorkItemTransition(item.state, "running");
      const employeeMoved = this.#employees.transitionStatus(item.employeeId, "idle", "running");
      if (!employeeMoved) {
        throw new WorkforceError("INVALID_TRANSITION", "员工不在 idle，无法恢复审批任务");
      }
      const moved = this.#workItems.transitionState(id, item.state, "running", {
        lastError: null,
      });
      if (!moved) throw this.#conflict("工作项状态已被其他操作改变，恢复审批任务失败");
      return moved;
    });
  }

  /**
   * 失败任务重试：failed → queued。
   *
   * 只做状态迁移；旧步骤/工具调用/验证记录由运行时在同一个事务里清理。
   * 预算流水与产物保留：预算必须跨尝试累计，产物是已经发生的副作用，
   * 不能假装没发生。
   */
  retryWorkItem(id: string, clearEvidence?: () => void): WorkItem {
    return this.#db.transaction(() => {
      const item = this.#requireWorkItem(id);
      this.#assertWorkItemTransition(item.state, "queued");
      const moved = this.#workItems.transitionState(id, item.state, "queued", {
        startedAt: null,
        finishedAt: null,
        lastError: null,
      });
      if (!moved) throw this.#conflict("工作项状态已被其他操作改变，重试失败");
      // 清理旧过程证据与旧 pending 审批必须和状态迁移同事务；回调由运行时提供，
      // 避免 storage 反向依赖 daemon 的 DAO 组合。
      clearEvidence?.();
      return moved;
    });
  }

  // ── 内部工具 ──────────────────────────────────────────────────────────

  #requireRole(id: string): Role {
    const role = this.#roles.getById(id);
    if (!role) throw new WorkforceError("ROLE_NOT_FOUND", `岗位不存在：${id}`);
    return role;
  }

  #requireEmployee(id: string): Employee {
    const employee = this.#employees.getById(id);
    if (!employee) throw new WorkforceError("EMPLOYEE_NOT_FOUND", `员工不存在：${id}`);
    return employee;
  }

  #requireWorkItem(id: string): WorkItem {
    const item = this.#workItems.getById(id);
    if (!item) throw new WorkforceError("WORK_ITEM_NOT_FOUND", `工作项不存在：${id}`);
    return item;
  }

  #assertEmployeeTransition(from: Employee["status"], to: Employee["status"]): void {
    if (!canTransitionEmployee(from, to)) {
      throw new WorkforceError("INVALID_TRANSITION", `员工不能从 ${from} 迁移到 ${to}`);
    }
  }

  #assertWorkItemTransition(from: WorkItem["state"], to: WorkItem["state"]): void {
    if (!canTransitionWorkItem(from, to)) {
      throw new WorkforceError("INVALID_TRANSITION", `工作项不能从 ${from} 迁移到 ${to}`);
    }
  }

  #conflict(message: string): WorkforceError {
    return new WorkforceError("CONFLICT", message);
  }
}
