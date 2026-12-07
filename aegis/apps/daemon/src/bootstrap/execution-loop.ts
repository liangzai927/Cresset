/**
 * ExecutionLoop（M4a 阶段 D）
 *
 * 一次任务执行的唯一编排入口：
 *   领取任务 → 生成/校验计划 → 逐步调用 ToolBroker → 落 work_step/tool_call/artifact
 *   → 预算检查 → DoD 验证 → done / failed / needs_approval。
 *
 * 设计约束：
 *   - 计划由注入的 `planner` 产生；本模块不直接调模型，便于测试与阶段 E 接 IPC；
 *   - 计划里的工具必须在岗位允许列表内，DoD 不能被计划改写；
 *   - 工具失败不重试（阶段 F 恢复再做重试），失败原因写 `last_error`；
 *   - 需要审批时挂起为 `needs_approval` 并释放员工，审批决议与恢复在阶段 F；
 *   - 任何异常都收口为失败结果，不把半截任务留在 running。
 */
import { createHash } from "node:crypto";
import type { Employee, Role, WorkItem } from "@aegis/contracts";
import type { ArtifactDao, ToolCallDao, WorkStepDao } from "@aegis/storage";
import { type BudgetEvaluation, BudgetExceededError, type BudgetService } from "./budget-service.js";
import type { ToolBroker, ToolOutcome, ToolResult } from "./tool-broker.js";
import type { VerificationService, VerificationSummary } from "./verification-service.js";
import type { WorkforceService } from "./workforce-service.js";
import type { WorkspaceService } from "./workspace-service.js";

/** 计划中的一步工具调用 */
export interface ExecutionPlanStep {
  kind: "tool";
  tool: string;
  args: unknown;
}

/** planner 返回的结构化计划 */
export interface ExecutionPlan {
  steps: ExecutionPlanStep[];
  /**
   * 计划声称的 DoD。若提供，必须与任务自身的 DoD 完全一致；
   * 不允许模型用更弱的验收标准替换任务定义。
   */
  expectedDod?: string[];
  /** 可选的模型用量，由 planner 自己填；阶段 D 只负责记账 */
  usage?: { tokens?: number; costUsd?: number };
}

/** 生成计划时可见的上下文；不包含任何未脱敏的外部数据 */
export interface PlannerContext {
  workItem: WorkItem;
  employee: Employee;
  role: Role;
  allowedTools: string[];
  dod: string[];
  workspaceRoot: string;
}

/** 计划生成器；阶段 E 可把它接到 LLM，测试里用固定计划 */
export type Planner = (context: PlannerContext) => ExecutionPlan | Promise<ExecutionPlan>;

/** 执行状态；needs_approval 是挂起，cancelled 是外部取消，都不是失败 */
export type ExecutionStatus = "done" | "failed" | "needs_approval" | "cancelled";

/** 执行器被外部取消；运行时据此区分“取消”与“异常失败” */
export class ExecutionCancelledError extends Error {
  constructor(message = "任务已被取消") {
    super(message);
    this.name = "ExecutionCancelledError";
  }
}

/** 一次执行的结果；调用方据此刷新 UI / 写通知 */
export interface ExecutionResult {
  status: ExecutionStatus;
  workItem: WorkItem;
  plan: ExecutionPlan | null;
  verification: VerificationSummary | null;
  /** 失败/挂起时的人类可读原因 */
  error: string | null;
}

/** 执行循环依赖的运行时工厂 */
export interface ExecutionRuntime {
  /** 按员工构建工具代理；允许工具来自岗位默认值 */
  brokerFor: (context: PlannerContext) => ToolBroker;
  /** 按员工构建 DoD 验证器；命令注册表由调用方提供 */
  verificationFor: (context: PlannerContext) => VerificationService;
}

/** 执行循环构造依赖 */
export interface ExecutionLoopOptions extends ExecutionRuntime {
  workforce: WorkforceService;
  workspace: WorkspaceService;
  planner: Planner;
  budget: BudgetService;
  workSteps: WorkStepDao;
  toolCalls: ToolCallDao;
  artifacts: ArtifactDao;
  now: () => number;
  /** 单次计划最多步骤数，默认 50 */
  maxSteps?: number;
  /** 软阈值回调（阶段 E 接通知）；不传则只在结果里返回 warnings */
  onBudgetWarning?: (evaluation: BudgetEvaluation) => void;
}

/** 工具结果 → tool_call.outcome 的映射；审批未决按 denied 记录 */
const TOOL_CALL_OUTCOME: Record<ToolOutcome, "success" | "denied" | "timeout" | "error"> = {
  success: "success",
  denied: "denied",
  needs_approval: "denied",
  timeout: "timeout",
  error: "error",
};

/** 稳定序列化，保证同一参数得到同一 input_sha256 */
function stableStringify(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(record[key])}`)
    .join(",")}}`;
}

/** 只保留可安全落库的参数摘要，避免把文件正文写进 work_step */
function summarizeArgs(tool: string, args: unknown): Record<string, unknown> {
  if (args === null || typeof args !== "object" || Array.isArray(args)) {
    return { tool, args: "[非对象参数]" };
  }
  const source = args as Record<string, unknown>;
  const summary: Record<string, unknown> = { tool };
  for (const [key, value] of Object.entries(source)) {
    if (key === "content" || key === "data" || key === "body" || key === "text") {
      summary[key] = typeof value === "string" ? `[${value.length} 字符]` : "[内容已省略]";
      continue;
    }
    summary[key] = typeof value === "string" && value.length > 500 ? `${value.slice(0, 500)}…` : value;
  }
  return summary;
}

function sameList(left: readonly string[], right: readonly string[]): boolean {
  if (left.length !== right.length) return false;
  const a = [...left].sort();
  const b = [...right].sort();
  return a.every((value, index) => value === b[index]);
}

/** 执行循环 */
export class ExecutionLoop {
  readonly #workforce: WorkforceService;
  readonly #workspace: WorkspaceService;
  readonly #planner: Planner;
  readonly #budget: BudgetService;
  readonly #workSteps: WorkStepDao;
  readonly #toolCalls: ToolCallDao;
  readonly #artifacts: ArtifactDao;
  readonly #now: () => number;
  readonly #maxSteps: number;
  readonly #onBudgetWarning: ((evaluation: BudgetEvaluation) => void) | undefined;
  readonly #runtime: ExecutionRuntime;

  constructor(options: ExecutionLoopOptions) {
    this.#workforce = options.workforce;
    this.#workspace = options.workspace;
    this.#planner = options.planner;
    this.#budget = options.budget;
    this.#workSteps = options.workSteps;
    this.#toolCalls = options.toolCalls;
    this.#artifacts = options.artifacts;
    this.#now = options.now;
    this.#maxSteps = options.maxSteps ?? 50;
    this.#onBudgetWarning = options.onBudgetWarning;
    this.#runtime = { brokerFor: options.brokerFor, verificationFor: options.verificationFor };
    if (this.#maxSteps <= 0) throw new Error("maxSteps 必须为正数");
  }

  /**
   * 执行一个 queued 工作项。
   *
   * 进入前必须是 queued；调用方（阶段 E 的 IPC）负责先入队。执行中产生的一切
   * 异常都转成 failed，并把员工放回 idle，绝不留下 running 的半截任务。
   */
  async run(workItemId: string, signal?: AbortSignal): Promise<ExecutionResult> {
    const initial = this.#workforce.getWorkItem(workItemId);
    if (!initial) {
      throw new Error(`工作项不存在：${workItemId}`);
    }

    let plan: ExecutionPlan | null = null;
    let verification: VerificationSummary | null = null;
    let seq = 0;
    let startedAt: number | null = null;
    let employeeId: string | null = null;
    let activeStepId: string | null = null;

    try {
      const start = this.#workforce.startWorkItem(workItemId);
      startedAt = start.workItem.startedAt;
      employeeId = start.employee.id;
      const context = this.#context(start.workItem, start.employee);
      const limits = this.#budget.resolveLimits(start.employee.budget, start.workItem.budget);

      this.#checkBudget(limits, workItemId, undefined);
      this.#throwIfAborted(signal);

      const planStep = this.#workSteps.create({
        workItemId,
        seq: ++seq,
        kind: "plan",
        input: { dod: context.dod, allowedTools: context.allowedTools },
      });
      this.#startStep(planStep.id);
      activeStepId = planStep.id;

      plan = await this.#planner(context);
      this.#validatePlan(plan, context);
      if (plan.usage) this.#recordPlanUsage(workItemId, start.employee.id, plan.usage);

      this.#workSteps.finish(planStep.id, "succeeded", {
        steps: plan.steps.length,
        expectedDod: plan.expectedDod ?? null,
      });
      activeStepId = null;

      const broker = this.#runtime.brokerFor(context);
      for (const [index, step] of plan.steps.entries()) {
        this.#throwIfAborted(signal);
        this.#checkBudget(limits, workItemId, { toolCalls: 1 });
        const stepRecord = this.#workSteps.create({
          workItemId,
          seq: ++seq,
          kind: "tool",
          input: summarizeArgs(step.tool, step.args),
        });
        this.#startStep(stepRecord.id);
        activeStepId = stepRecord.id;

        const result = await broker.execute(step.tool, step.args);
        this.#throwIfAborted(signal);
        this.#recordToolCall(start.employee.id, workItemId, step.tool, step.args, result);
        this.#budget.record({
          employeeId: start.employee.id,
          workItemId,
          dimension: "toolCalls",
          amount: 1,
        });

        if (result.artifact) {
          this.#artifacts.create({
            workItemId,
            path: result.artifact.path,
            sha256: result.artifact.sha256,
            kind: result.artifact.kind,
          });
        }

        const failed = result.outcome !== "success";
        this.#workSteps.finish(stepRecord.id, failed ? "failed" : "succeeded", {
          outcome: result.outcome,
          exitCode: result.exitCode,
          truncated: result.truncated,
          artifact: result.artifact?.path ?? null,
          error: result.error?.message ?? null,
        });
        activeStepId = null;

        if (result.outcome === "needs_approval") {
          const reason = result.error?.message ?? "工具需要人工审批";
          this.#recordDuration(start.workItem.id, start.workItem.startedAt, start.employee.id);
          const paused = this.#workforce.pauseForApproval(workItemId, reason);
          return { status: "needs_approval", workItem: paused, plan, verification, error: reason };
        }
        if (failed) {
          const reason = `第 ${index + 1} 步工具 ${step.tool} 失败：${result.error?.message ?? "未知错误"}`;
          this.#recordDuration(start.workItem.id, start.workItem.startedAt, start.employee.id);
          const failedItem = this.#workforce.failWorkItem(workItemId, reason);
          return { status: "failed", workItem: failedItem, plan, verification, error: reason };
        }
      }

      this.#throwIfAborted(signal);
      this.#checkBudget(limits, workItemId, undefined);
      this.#workforce.beginVerification(workItemId);
      const verifier = this.#runtime.verificationFor(context);
      verification = await verifier.verify(workItemId, context.dod);
      for (const result of verification.results) {
        const verifyStep = this.#workSteps.create({
          workItemId,
          seq: ++seq,
          kind: "verify",
          input: { command: result.command },
        });
        this.#startStep(verifyStep.id);
        activeStepId = verifyStep.id;
        this.#workSteps.finish(verifyStep.id, result.status === "passed" ? "succeeded" : "failed", {
          status: result.status,
          exitCode: result.exitCode,
          truncated: result.truncated,
          durationMs: result.durationMs,
        });
        activeStepId = null;
      }

      this.#recordDuration(start.workItem.id, start.workItem.startedAt, start.employee.id);
      if (!verification.passed) {
        const failedCommands = verification.results
          .filter((result) => result.status === "failed")
          .map((result) => result.command);
        const reason = `DoD 验证未通过：${failedCommands.join("、") || "未知命令"}`;
        const failedItem = this.#workforce.failWorkItem(workItemId, reason);
        return { status: "failed", workItem: failedItem, plan, verification, error: reason };
      }

      const done = this.#workforce.completeWorkItem(workItemId);
      return { status: "done", workItem: done, plan, verification, error: null };
    } catch (err) {
      const reason = err instanceof BudgetExceededError ? err.message : this.#messageOf(err);
      if (employeeId && startedAt !== null) {
        // 失败收口前把已消耗时长记账；记账失败不能掩盖原始失败原因。
        try {
          this.#recordDuration(workItemId, startedAt, employeeId);
        } catch {
          // 预算流水写失败时仍以原始错误为准；WorkforceService.failWorkItem 会落
          // last_error，预算缺口由阶段 F 的对账/恢复处理。
        }
      }
      if (activeStepId) {
        // 失败时把停在 running 的步骤收口为 failed；步骤可能已经完成，
        // 这时 finish 返回 null 是预期的空转，不覆盖已有终态。
        try {
          this.#workSteps.finish(activeStepId, "failed", { error: reason });
        } catch {
          // 步骤收口失败不能掩盖原始失败原因；任务仍会落 failed 并带原因。
        }
      }
      const current = this.#workforce.getWorkItem(workItemId);
      if (current?.state === "cancelled") {
        // 取消是用户/运行时的显式意图，不再把任务改写成 failed。
        return { status: "cancelled", workItem: current, plan, verification, error: null };
      }
      if (current && (current.state === "running" || current.state === "verifying")) {
        try {
          const failedItem = this.#workforce.failWorkItem(workItemId, reason);
          return { status: "failed", workItem: failedItem, plan, verification, error: reason };
        } catch (failErr) {
          return {
            status: "failed",
            workItem: current,
            plan,
            verification,
            error: `${reason}；标记失败也失败：${this.#messageOf(failErr)}`,
          };
        }
      }
      return { status: "failed", workItem: current ?? initial, plan, verification, error: reason };
    }
  }

  /** 取消检查；放在每个可能阻塞的边界，命令/计划本身的阻塞由调用方超时兜底 */
  #throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) throw new ExecutionCancelledError();
  }

  #context(workItem: WorkItem, employee: Employee): PlannerContext {
    const role = this.#workforce.getRole(employee.roleId);
    if (!role) throw new Error(`员工岗位不存在：${employee.roleId}`);
    const workspaceRoot = this.#workspace.resolveWorkspace(employee.workspaceRoot);
    return {
      workItem,
      employee,
      role,
      allowedTools: [...role.defaultTools],
      dod: [...workItem.dod],
      workspaceRoot,
    };
  }

  #validatePlan(plan: ExecutionPlan, context: PlannerContext): void {
    if (!Array.isArray(plan.steps)) throw new Error("计划缺少 steps 数组");
    if (plan.steps.length > this.#maxSteps) {
      throw new Error(`计划步骤数 ${plan.steps.length} 超过上限 ${this.#maxSteps}`);
    }
    if (plan.expectedDod && !sameList(plan.expectedDod, context.dod)) {
      throw new Error("计划里的 expected_dod 与任务 DoD 不一致");
    }
    for (const step of plan.steps) {
      if (step.kind !== "tool") throw new Error(`不支持的计划步骤类型：${String(step.kind)}`);
      if (typeof step.tool !== "string" || step.tool.length === 0) {
        throw new Error("计划步骤缺少工具名");
      }
      if (!context.allowedTools.includes(step.tool)) {
        throw new Error(`工具不在岗位允许列表：${step.tool}`);
      }
    }
  }

  #recordPlanUsage(
    workItemId: string,
    employeeId: string,
    usage: { tokens?: number; costUsd?: number },
  ): void {
    if (usage.tokens !== undefined) {
      this.#budget.record({ employeeId, workItemId, dimension: "tokens", amount: usage.tokens });
    }
    if (usage.costUsd !== undefined) {
      this.#budget.record({ employeeId, workItemId, dimension: "costUsd", amount: usage.costUsd });
    }
  }

  /** 预算预检；同时触发 80% 软阈值回调 */
  #checkBudget(
    limits: ReturnType<BudgetService["resolveLimits"]>,
    workItemId: string,
    next?: Parameters<BudgetService["assertWithin"]>[2],
  ): void {
    const usage = this.#usageWithElapsed(workItemId);
    const evaluation = this.#budget.assertWithin(limits, usage, next);
    if (evaluation.warnings.length > 0) this.#onBudgetWarning?.(evaluation);
  }

  /** 已用量 = 流水 + 当前任务尚未落账的运行秒数，避免重复计时长 */
  #usageWithElapsed(workItemId: string): ReturnType<BudgetService["usage"]> {
    const usage = this.#budget.usage(workItemId);
    const item = this.#workforce.getWorkItem(workItemId);
    if (!item?.startedAt) return usage;
    const elapsedS = Math.max(0, Math.floor((this.#now() - item.startedAt) / 1_000));
    // duration 流水记录的是从 startedAt 起的累计值，不是增量；
    // 因此这里取 max(已记账, 当前经过秒数)，不能再相加。
    return { ...usage, durationS: Math.max(usage.durationS, elapsedS) };
  }

  /** 记录当前任务已消耗的时长；用增量避免重试/恢复时重复记账 */
  #recordDuration(workItemId: string, startedAt: number | null, employeeId: string): void {
    if (startedAt === null) return;
    const elapsedS = Math.max(0, Math.floor((this.#now() - startedAt) / 1_000));
    const recorded = this.#budget.usage(workItemId).durationS;
    const delta = Math.max(0, elapsedS - recorded);
    if (delta === 0) return;
    this.#budget.record({
      employeeId,
      workItemId,
      dimension: "durationS",
      amount: delta,
    });
  }

  #recordToolCall(
    employeeId: string,
    workItemId: string,
    tool: string,
    args: unknown,
    result: ToolResult,
  ): void {
    const inputSha256 = createHash("sha256").update(stableStringify(args), "utf8").digest("hex");
    this.#toolCalls.create({
      employeeId,
      workItemId,
      tool,
      inputSha256,
      outcome: TOOL_CALL_OUTCOME[result.outcome],
      durationMs: Math.max(0, Math.round(result.durationMs)),
      error: result.error?.message.slice(0, 2_000) ?? null,
    });
  }

  #startStep(id: string): void {
    if (!this.#workSteps.start(id)) throw new Error(`执行步骤无法开始：${id}`);
  }

  #messageOf(err: unknown): string {
    if (err instanceof Error) return err.message.length > 2_000 ? err.message.slice(0, 2_000) : err.message;
    return String(err).slice(0, 2_000);
  }
}
