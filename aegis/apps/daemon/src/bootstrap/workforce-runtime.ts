/**
 * 员工层运行时装配（M4a 阶段 E）
 *
 * 把阶段 A–D 的数据模型、状态机、工作区、工具代理、预算与执行循环装成一个
 * 生命周期对象，供 IPC 层调用。这里刻意不实现 HTTP/RPC：
 *   - `WorkforceRuntime` 只返回领域对象与视图，错误原样抛出；
 *   - IPC 层负责参数校验、错误码与广播，UI 层不直接接触数据库。
 *
 * 并发：M4a 只允许一个员工同时运行一个任务；本类额外用 `#running` 防止同一
 * 任务被 `workitem.start` 重复触发。真正的状态竞争由 WorkforceService 的
 * CAS 兜底。
 */
import { randomUUID } from "node:crypto";
import type { Artifact, Employee, Role, ToolCall, Verification, WorkItem, WorkStep } from "@aegis/contracts";
import type { Db } from "@aegis/storage";
import { ArtifactDao, BudgetLedgerDao, ToolCallDao, VerificationDao, WorkStepDao } from "@aegis/storage";
import type { BudgetDimensionState } from "./budget-service.js";
import { BudgetService, type BudgetUsage } from "./budget-service.js";
import { ExecutionLoop, type ExecutionResult, type Planner, type PlannerContext } from "./execution-loop.js";
import type { ToolCommand } from "./tool-broker.js";
import { ToolBroker } from "./tool-broker.js";
import { VerificationService } from "./verification-service.js";
import { WorkforceService } from "./workforce-service.js";
import { WorkspaceService } from "./workspace-service.js";

/** 员工页可用的 DoD/命令注册表；名字是稳定契约，参数固定，不接受模型改写 */
export const WORKSPACE_COMMANDS: Readonly<Record<string, ToolCommand>> = {
  "pnpm.build": { executable: "pnpm", args: ["build"], timeoutMs: 600_000 },
  "pnpm.test": { executable: "pnpm", args: ["test"], timeoutMs: 600_000 },
  "pnpm.lint": { executable: "pnpm", args: ["lint"], timeoutMs: 600_000 },
  "node.version": { executable: "node", args: ["--version"], timeoutMs: 30_000 },
};

/** 创建员工所需的字段；id/工作区由运行时生成 */
export interface CreateEmployeeRuntimeInput {
  roleId: string;
  name: string;
  model?: string;
  dataClass?: "L0" | "L1" | "L2" | "L3";
  budget?: Employee["budget"];
}

/** 任务详情视图所需数据 */
export interface WorkItemDetail {
  workItem: WorkItem;
  steps: WorkStep[];
  toolCalls: ToolCall[];
  artifacts: Artifact[];
  verifications: Verification[];
  budget: BudgetUsage;
}

/** 员工卡片视图；与 ipc-contract 的 EmployeeView 结构一致 */
export interface EmployeeView {
  id: string;
  roleId: string;
  roleName: string;
  name: string;
  status: Employee["status"];
  workspaceRoot: string;
  model: string;
  dataClass: Employee["dataClass"];
  budget: Employee["budget"];
  currentWorkItem: WorkItem | null;
  todayUsage: BudgetUsage;
  createdAt: number;
  updatedAt: number;
}

/** 预算摘要 */
export interface BudgetSummary {
  usage: BudgetUsage;
  warnings: string[];
}

/** 状态变化事件；IPC 层原样放进 `workforce.changed` */
export interface WorkforceChanged {
  employeeId: string | null;
  workItemId: string | null;
  reason: "role" | "employee" | "workitem" | "execution";
}

/** 运行时构造依赖 */
export interface WorkforceRuntimeOptions {
  db: Db;
  dataDir: string;
  now: () => number;
  planner: Planner;
  log?: (event: string, detail?: Record<string, unknown>) => void;
}

/** 启动结果；`state` 是返回瞬间数据库里的状态 */
export interface StartWorkItemResult {
  ok: boolean;
  state: WorkItem["state"];
}

/** 阶段 E 员工层运行时 */
export class WorkforceRuntime {
  readonly workforce: WorkforceService;
  readonly workspace: WorkspaceService;
  readonly budget: BudgetService;
  readonly execution: ExecutionLoop;
  readonly #db: Db;
  readonly #now: () => number;
  readonly #workSteps: WorkStepDao;
  readonly #toolCalls: ToolCallDao;
  readonly #artifacts: ArtifactDao;
  readonly #verifications: VerificationDao;
  readonly #log: (event: string, detail?: Record<string, unknown>) => void;
  readonly #running = new Map<string, Promise<void>>();
  readonly #listeners = new Set<(event: WorkforceChanged) => void>();

  constructor(options: WorkforceRuntimeOptions) {
    this.#db = options.db;
    this.#now = options.now;
    this.#log = options.log ?? (() => {});
    this.workforce = new WorkforceService({ db: options.db, now: options.now });
    this.workspace = new WorkspaceService({ dataDir: options.dataDir });
    this.#verifications = new VerificationDao(options.db, options.now);
    this.#workSteps = new WorkStepDao(options.db, options.now);
    this.#toolCalls = new ToolCallDao(options.db, options.now);
    this.#artifacts = new ArtifactDao(options.db, options.now);
    this.budget = new BudgetService(new BudgetLedgerDao(options.db, options.now));
    this.execution = new ExecutionLoop({
      workforce: this.workforce,
      workspace: this.workspace,
      planner: options.planner,
      budget: this.budget,
      workSteps: this.#workSteps,
      toolCalls: this.#toolCalls,
      artifacts: this.#artifacts,
      now: options.now,
      brokerFor: (context) => this.#brokerFor(context),
      verificationFor: (context) => this.#verificationFor(context),
      onBudgetWarning: (evaluation) => {
        const warnings = evaluation.warnings.join("；");
        this.#log("workforce.budget_warning", { warnings });
      },
    });
  }

  /** 订阅状态变化；返回取消订阅函数 */
  onChanged(listener: (event: WorkforceChanged) => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  // ── 岗位 ──────────────────────────────────────────────────────────────

  listRoles(): Role[] {
    return this.workforce.listRoles();
  }

  createRole(input: Parameters<WorkforceService["createRole"]>[0]): Role {
    const role = this.workforce.createRole(input);
    this.#emit({ employeeId: null, workItemId: null, reason: "role" });
    return role;
  }

  updateRole(id: string, patch: Parameters<WorkforceService["updateRole"]>[1]): Role {
    const role = this.workforce.updateRole(id, patch);
    if (!role) throw new Error(`岗位不存在：${id}`);
    this.#emit({ employeeId: null, workItemId: null, reason: "role" });
    return role;
  }

  // ── 员工 ──────────────────────────────────────────────────────────────

  listEmployees(): EmployeeView[] {
    return this.workforce.listEmployees().map((employee) => this.#employeeView(employee));
  }

  getEmployee(id: string): EmployeeView | null {
    const employee = this.workforce.getEmployee(id);
    return employee ? this.#employeeView(employee) : null;
  }

  /**
   * 创建员工并准备工作区。
   *
   * 先生成 id、再按约定路径建目录、最后落库：工作区路径必须由员工 id 决定，
   * 否则“一个员工一个工作区”的约束无法从数据库反查。落库失败时目录会留下，
   * 但没有员工引用它，不会造成数据错配；后续可做孤儿目录清理。
   */
  createEmployee(input: CreateEmployeeRuntimeInput): Employee {
    // 先确认岗位存在，避免为非法岗位留下无引用的工作区目录。
    const role = this.workforce.getRole(input.roleId);
    if (!role) throw new Error(`岗位不存在：${input.roleId}`);
    const id = randomUUID();
    const workspaceRoot = this.workspace.ensureWorkspace(id);
    const employee = this.workforce.createEmployee({
      id,
      roleId: input.roleId,
      name: input.name,
      workspaceRoot,
      ...(input.model !== undefined ? { model: input.model } : {}),
      ...(input.dataClass !== undefined ? { dataClass: input.dataClass } : {}),
      ...(input.budget !== undefined ? { budget: input.budget } : {}),
    });
    this.#emit({ employeeId: employee.id, workItemId: null, reason: "employee" });
    return employee;
  }

  pauseEmployee(id: string): Employee {
    const employee = this.workforce.pauseEmployee(id);
    this.#emit({ employeeId: id, workItemId: null, reason: "employee" });
    return employee;
  }

  resumeEmployee(id: string): Employee {
    const employee = this.workforce.resumeEmployee(id);
    this.#emit({ employeeId: id, workItemId: null, reason: "employee" });
    return employee;
  }

  // ── 工作项 ────────────────────────────────────────────────────────────

  listWorkItems(filter: Parameters<WorkforceService["listWorkItems"]>[0]): WorkItem[] {
    return this.workforce.listWorkItems(filter);
  }

  createWorkItem(input: Parameters<WorkforceService["createWorkItem"]>[0]): WorkItem {
    const employee = this.workforce.getEmployee(input.employeeId);
    if (!employee) throw new Error(`员工不存在：${input.employeeId}`);
    const role = this.workforce.getRole(employee.roleId);
    // 任务没写 DoD 时继承岗位默认 DoD；这是"岗位定义验收标准"的落地点。
    const dod = input.dod ?? role?.defaultDod ?? [];
    const workItem = this.workforce.createWorkItem({ ...input, dod });
    this.#emit({ employeeId: workItem.employeeId, workItemId: workItem.id, reason: "workitem" });
    return workItem;
  }

  getWorkItemDetail(id: string): WorkItemDetail | null {
    const workItem = this.workforce.getWorkItem(id);
    if (!workItem) return null;
    return {
      workItem,
      steps: this.#workSteps.listByWorkItem(id),
      toolCalls: this.#toolCalls.listByWorkItem(id),
      artifacts: this.#artifacts.listByWorkItem(id),
      verifications: this.#verifications.listByWorkItem(id),
      budget: this.budget.usage(id),
    };
  }

  cancelWorkItem(id: string): WorkItem {
    if (this.#running.has(id)) {
      throw new Error("运行中的任务暂不支持取消（阶段 F 接执行器中断）");
    }
    const item = this.workforce.cancelWorkItem(id);
    this.#emit({ employeeId: item.employeeId, workItemId: id, reason: "workitem" });
    return item;
  }

  /**
   * 启动任务：draft 先入队，再交给 ExecutionLoop 异步执行。
   *
   * 返回时 `ExecutionLoop.run` 已同步执行到首个 await（任务通常已 running）；
   * 后续完成/失败通过 `workforce.changed` 通知 UI 重新拉取。
   */
  startWorkItem(id: string): StartWorkItemResult {
    const current = this.workforce.getWorkItem(id);
    if (!current) throw new Error(`工作项不存在：${id}`);
    if (this.#running.has(id)) return { ok: true, state: current.state };
    if (current.state === "draft") this.workforce.queueWorkItem(id);
    const queued = this.workforce.getWorkItem(id);
    if (!queued) throw new Error(`工作项不存在：${id}`);
    if (queued.state !== "queued") {
      throw new Error(`任务当前状态是 ${queued.state}，只有 draft/queued 可以启动`);
    }

    this.#emit({ employeeId: queued.employeeId, workItemId: id, reason: "workitem" });
    const tracked = this.#run(id, queued.employeeId);
    this.#running.set(id, tracked);
    return { ok: true, state: this.workforce.getWorkItem(id)?.state ?? "queued" };
  }

  /** DoD 验证记录；阶段 E 的任务详情也用它，单独暴露便于后续 UI 折叠 */
  verificationList(workItemId: string): Verification[] {
    return this.#verifications.listByWorkItem(workItemId);
  }

  /** 预算摘要：按任务上限判定，返回人类可读的软阈值告警 */
  budgetSummary(workItemId: string): BudgetSummary {
    const workItem = this.workforce.getWorkItem(workItemId);
    if (!workItem) throw new Error(`工作项不存在：${workItemId}`);
    const employee = this.workforce.getEmployee(workItem.employeeId);
    if (!employee) throw new Error(`员工不存在：${workItem.employeeId}`);
    const limits = this.budget.resolveLimits(employee.budget, workItem.budget);
    const usage = this.budget.usage(workItemId);
    const evaluation = this.budget.evaluate(limits, usage);
    return { usage, warnings: evaluation.dimensions.filter((d) => d.warning).map(describeDimension) };
  }

  // ── 内部 ──────────────────────────────────────────────────────────────

  #run(id: string, employeeId: string): Promise<void> {
    return (async () => {
      try {
        const result: ExecutionResult = await this.execution.run(id);
        if (result.status === "failed") {
          this.#log("workforce.execution_failed", { workItemId: id, error: result.error ?? "" });
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.#log("workforce.execution_crashed", { workItemId: id, error: message });
        try {
          this.workforce.failWorkItem(id, `执行器异常：${message.slice(0, 500)}`);
        } catch (failErr) {
          // 任务可能已被取消/完成；不能让收口异常吞掉原始错误。
          this.#log("workforce.execution_finalize_failed", {
            workItemId: id,
            error: failErr instanceof Error ? failErr.message : String(failErr),
          });
        }
      } finally {
        this.#running.delete(id);
        this.#emit({ employeeId, workItemId: id, reason: "execution" });
      }
    })();
  }

  #brokerFor(context: PlannerContext): ToolBroker {
    return new ToolBroker({
      workspace: this.workspace,
      workspaceRoot: context.workspaceRoot,
      allowedTools: context.allowedTools,
      commands: WORKSPACE_COMMANDS,
      now: this.#now,
    });
  }

  #verificationFor(context: PlannerContext): VerificationService {
    return new VerificationService({
      workspace: this.workspace,
      workspaceRoot: context.workspaceRoot,
      commands: WORKSPACE_COMMANDS,
      verifications: this.#verifications,
      now: this.#now,
    });
  }

  #employeeView(employee: Employee): EmployeeView {
    const role = this.workforce.getRole(employee.roleId);
    const items = this.workforce.listWorkItems({ employeeId: employee.id, limit: 100 });
    const current =
      items.find((item) => item.state === "running") ??
      items.find((item) => item.state === "verifying") ??
      items.find((item) => item.state === "needs_approval") ??
      null;
    const dayStart = Math.floor(this.#now() / 86_400_000) * 86_400_000;
    return {
      id: employee.id,
      roleId: employee.roleId,
      roleName: role?.name ?? "未知岗位",
      name: employee.name,
      status: employee.status,
      workspaceRoot: employee.workspaceRoot,
      model: employee.model,
      dataClass: employee.dataClass,
      budget: employee.budget,
      currentWorkItem: current,
      todayUsage: this.budget.usageForEmployee(employee.id, dayStart),
      createdAt: employee.createdAt,
      updatedAt: employee.updatedAt,
    };
  }

  #emit(event: WorkforceChanged): void {
    for (const listener of this.#listeners) {
      try {
        listener(event);
      } catch (err) {
        this.#log("workforce.listener_failed", {
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }
  }
}

/** 把预算维度翻译成界面可读的告警 */
function describeDimension(dimension: BudgetDimensionState): string {
  const label: Record<BudgetDimensionState["dimension"], string> = {
    tokens: "token",
    costUsd: "金额",
    durationS: "时长",
    toolCalls: "工具调用次数",
  };
  const used = dimension.used.toFixed(dimension.dimension === "costUsd" ? 2 : 0);
  return `${label[dimension.dimension]}已用 ${used}（上限 ${dimension.limit ?? "不限"}）`;
}
