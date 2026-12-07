/**
 * 员工层 RPC handler（M4a 阶段 E）
 *
 * 这一层只做三件事：
 *   1. 用 daemon 侧的 Zod v3 再校验一次参数（IPC 契约是 zod v4，不能直接复用）；
 *   2. 把 `WorkforceRuntime` 的领域错误翻译成带错误码的 RPC 错误；
 *   3. 把领域对象转成 UI 需要的视图字段（不暴露内部表结构）。
 *
 * 所有方法都经过 `createWorkforceMethods` 注册到 `createMethods`，没有通用
 * `invoke` 通道；写操作统一由运行时/服务层做状态 CAS。
 */
import type { BudgetLimits } from "@aegis/contracts";
import { z } from "zod";
import { ApprovalError } from "../bootstrap/approval-service.js";
import type { WorkforceRuntime } from "../bootstrap/workforce-runtime.js";
import { WorkforceError } from "../bootstrap/workforce-service.js";
import { WorkspaceError } from "../bootstrap/workspace-service.js";

/** 与 ipc-contract 的 RpcErrorCode 保持一致（避免循环依赖，本地声明） */
const E_INVALID_PARAMS = -32602;
const E_INTERNAL = -32603;

/** 由 methods.ts 注入的 MethodError 构造器，避免循环 import */
export type MethodFailure = (code: number, message: string) => Error;

const BudgetSchema = z
  .object({
    maxTokens: z.number().int().positive().nullable().optional(),
    maxCostUsd: z.number().nonnegative().nullable().optional(),
    maxDurationS: z.number().int().positive().nullable().optional(),
    maxToolCalls: z.number().int().positive().nullable().optional(),
  })
  .strict();

const RoleCreateSchema = z
  .object({
    name: z.string().min(1).max(100),
    description: z.string().max(2_000).optional(),
    scope: z.array(z.string().min(1).max(500)).max(100).optional(),
    prohibited: z.array(z.string().min(1).max(500)).max(100).optional(),
    defaultTools: z.array(z.string().min(1).max(100)).max(100).optional(),
    defaultDod: z.array(z.string().min(1).max(500)).max(100).optional(),
  })
  .strict();

const RoleUpdateSchema = RoleCreateSchema.partial();

const EmployeeCreateSchema = z
  .object({
    roleId: z.string().min(1),
    name: z.string().min(1).max(100),
    model: z.string().min(1).max(100).optional(),
    dataClass: z.enum(["L0", "L1", "L2", "L3"]).optional(),
    budget: BudgetSchema.optional(),
  })
  .strict();

const WorkItemCreateSchema = z
  .object({
    employeeId: z.string().min(1),
    title: z.string().min(1).max(200),
    brief: z.string().max(20_000).optional(),
    priority: z.enum(["low", "normal", "high"]).optional(),
    dod: z.array(z.string().min(1).max(500)).max(100).optional(),
    budget: BudgetSchema.optional(),
  })
  .strict();

const WorkItemListSchema = z
  .object({
    employeeId: z.string().optional(),
    state: z
      .enum(["draft", "queued", "running", "verifying", "needs_approval", "done", "failed", "cancelled"])
      .optional(),
    limit: z.number().int().min(1).max(500).optional(),
  })
  .strict();

/** 把可选字段补齐成 BudgetLimits；`null` 表示该维度不设限 */
function normalizeBudget(
  budget:
    | {
        maxTokens?: number | null | undefined;
        maxCostUsd?: number | null | undefined;
        maxDurationS?: number | null | undefined;
        maxToolCalls?: number | null | undefined;
      }
    | undefined,
): BudgetLimits | undefined {
  if (!budget) return undefined;
  return {
    maxTokens: budget.maxTokens ?? null,
    maxCostUsd: budget.maxCostUsd ?? null,
    maxDurationS: budget.maxDurationS ?? null,
    maxToolCalls: budget.maxToolCalls ?? null,
  };
}

/** 把 Zod 校验失败转成参数错误；消息只保留字段路径与原因 */
function parse<T>(schema: z.ZodType<T>, params: unknown, fail: MethodFailure): T {
  const result = schema.safeParse(params ?? {});
  if (result.success) return result.data;
  const detail = result.error.issues
    .map((issue) => `${issue.path.join(".") || "(root)"}: ${issue.message}`)
    .join("；");
  throw fail(E_INVALID_PARAMS, `参数不合法：${detail}`);
}

/** 领域错误 → RPC 错误；未知错误保持原样，由 IpcServer 统一转 E_INTERNAL */
function toRpcError(err: unknown, fail: MethodFailure): unknown {
  if (err instanceof WorkforceError) {
    const code =
      err.code === "INVALID_INPUT" || err.code.endsWith("_NOT_FOUND") ? E_INVALID_PARAMS : E_INTERNAL;
    return fail(code, `${err.code}: ${err.message}`);
  }
  if (err instanceof WorkspaceError) {
    return fail(E_INVALID_PARAMS, `${err.code}: ${err.message}`);
  }
  if (err instanceof ApprovalError) {
    return fail(E_INVALID_PARAMS, `${err.code}: ${err.message}`);
  }
  if (err instanceof z.ZodError) {
    return fail(E_INVALID_PARAMS, `参数不合法：${err.issues.map((i) => i.message).join("；")}`);
  }
  return err;
}

/** 包装 handler：所有领域异常都在这里转成 RPC 错误 */
function wrap<T>(
  fn: (params: unknown) => Promise<T> | T,
  fail: MethodFailure,
): (params: unknown) => Promise<T> {
  return async (params) => {
    try {
      return await fn(params);
    } catch (err) {
      throw toRpcError(err, fail);
    }
  };
}

/** 构造员工层方法表；由 `createMethods` 合并进总方法表 */
export function createWorkforceMethods(
  runtime: WorkforceRuntime,
  fail: MethodFailure,
): Record<string, (params: unknown) => Promise<unknown>> {
  return {
    "role.list": wrap(async () => ({ items: runtime.listRoles() }), fail),
    "role.create": wrap(async (params) => {
      const p = parse(RoleCreateSchema, params, fail);
      const role = runtime.createRole(p);
      return { id: role.id };
    }, fail),
    "role.update": wrap(async (params) => {
      const p = parse(RoleUpdateSchema.extend({ id: z.string().min(1) }), params, fail);
      const { id, ...patch } = p;
      runtime.updateRole(id, patch);
      return { ok: true };
    }, fail),
    "employee.list": wrap(async () => ({ items: runtime.listEmployees() }), fail),
    "employee.create": wrap(async (params) => {
      const p = parse(EmployeeCreateSchema, params, fail);
      const budget = normalizeBudget(p.budget);
      const employee = runtime.createEmployee({
        roleId: p.roleId,
        name: p.name,
        ...(p.model !== undefined ? { model: p.model } : {}),
        ...(p.dataClass !== undefined ? { dataClass: p.dataClass } : {}),
        ...(budget ? { budget } : {}),
      });
      return { id: employee.id, workspaceRoot: employee.workspaceRoot };
    }, fail),
    "employee.get": wrap(async (params) => {
      const p = parse(z.object({ id: z.string().min(1) }).strict(), params, fail);
      return runtime.getEmployee(p.id);
    }, fail),
    "employee.pause": wrap(async (params) => {
      const p = parse(z.object({ id: z.string().min(1) }).strict(), params, fail);
      runtime.pauseEmployee(p.id);
      return { ok: true };
    }, fail),
    "employee.resume": wrap(async (params) => {
      const p = parse(z.object({ id: z.string().min(1) }).strict(), params, fail);
      runtime.resumeEmployee(p.id);
      return { ok: true };
    }, fail),
    "workitem.list": wrap(async (params) => {
      const p = parse(WorkItemListSchema, params, fail);
      return {
        items: runtime.listWorkItems({
          ...(p.employeeId !== undefined ? { employeeId: p.employeeId } : {}),
          ...(p.state !== undefined ? { state: p.state } : {}),
          ...(p.limit !== undefined ? { limit: p.limit } : {}),
        }),
      };
    }, fail),
    "workitem.create": wrap(async (params) => {
      const p = parse(WorkItemCreateSchema, params, fail);
      const budget = normalizeBudget(p.budget);
      const item = runtime.createWorkItem({
        employeeId: p.employeeId,
        title: p.title,
        ...(p.brief !== undefined ? { brief: p.brief } : {}),
        ...(p.priority !== undefined ? { priority: p.priority } : {}),
        ...(p.dod !== undefined ? { dod: p.dod } : {}),
        ...(budget ? { budget } : {}),
      });
      return { id: item.id };
    }, fail),
    "workitem.get": wrap(async (params) => {
      const p = parse(z.object({ id: z.string().min(1) }).strict(), params, fail);
      return runtime.getWorkItemDetail(p.id);
    }, fail),
    "workitem.cancel": wrap(async (params) => {
      const p = parse(z.object({ id: z.string().min(1) }).strict(), params, fail);
      runtime.cancelWorkItem(p.id);
      return { ok: true };
    }, fail),
    "workitem.retry": wrap(async (params) => {
      const p = parse(z.object({ id: z.string().min(1) }).strict(), params, fail);
      const item = runtime.retryWorkItem(p.id);
      return { ok: true, state: item.state };
    }, fail),
    "workitem.start": wrap(async (params) => {
      const p = parse(z.object({ id: z.string().min(1) }).strict(), params, fail);
      return runtime.startWorkItem(p.id);
    }, fail),
    "verification.list": wrap(async (params) => {
      const p = parse(z.object({ workItemId: z.string().min(1) }).strict(), params, fail);
      return { items: runtime.verificationList(p.workItemId) };
    }, fail),
    "budget.summary": wrap(async (params) => {
      const p = parse(z.object({ workItemId: z.string().min(1) }).strict(), params, fail);
      return runtime.budgetSummary(p.workItemId);
    }, fail),
    "approval.list": wrap(async (params) => {
      const p = parse(z.object({ workItemId: z.string().min(1).optional() }).strict(), params, fail);
      return { items: runtime.listApprovals(p.workItemId) };
    }, fail),
    "approval.resolve": wrap(async (params) => {
      const p = parse(
        z
          .object({
            id: z.string().min(1),
            decision: z.enum(["approved", "rejected"]),
          })
          .strict(),
        params,
        fail,
      );
      return runtime.resolveApproval(p.id, p.decision);
    }, fail),
  };
}
