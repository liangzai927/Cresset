/**
 * BudgetService（M4a 阶段 D）
 *
 * 预算四维：token、金额、时长、工具调用次数。任务级预算按维度覆盖员工预算，
 * `null` 表示继承；员工级 `null` 表示该维度不设限（《M4a详细设计》§11）。
 *
 * 已用量永远从 `budget_ledger` 汇总，不在内存里累加：
 *   - daemon 崩溃重启后不会把已花的钱忘掉；
 *   - 同一条任务被重复结算也能从流水看出来，而不是被一个计数器吞掉。
 *
 * 阶段 D 只负责"算账 + 超限判定"；80% 软阈值只返回 warnings，真正通知在
 * 阶段 E 的 UI/通知层做，审批续跑在阶段 F。
 */
import type { BudgetLedgerKind, BudgetLimits } from "@aegis/contracts";
import type { BudgetLedgerDao, BudgetUsage as LedgerUsage } from "@aegis/storage";

/** 预算维度（与 BudgetLimits 字段同名，便于 UI 直接展示） */
export type BudgetDimension = "tokens" | "costUsd" | "durationS" | "toolCalls";

/** 对外展示的已用量 */
export interface BudgetUsage {
  tokens: number;
  costUsd: number;
  durationS: number;
  toolCalls: number;
}

/** 单个维度的判定结果；limit 为 null 表示不设限 */
export interface BudgetDimensionState {
  dimension: BudgetDimension;
  limit: number | null;
  used: number;
  /** used / limit；不设限时为 null */
  ratio: number | null;
  warning: boolean;
  exceeded: boolean;
}

/** 一次预算判定 */
export interface BudgetEvaluation {
  limits: BudgetLimits;
  usage: BudgetUsage;
  dimensions: BudgetDimensionState[];
  /** 达到 80% 软阈值的维度 */
  warnings: BudgetDimension[];
  /** 已超限的维度 */
  exceeded: BudgetDimension[];
}

/** 预算超限错误：带维度与数值，调用方据此写可见失败原因 */
export class BudgetExceededError extends Error {
  readonly dimension: BudgetDimension;
  readonly limit: number;
  readonly used: number;

  constructor(dimension: BudgetDimension, limit: number, used: number) {
    super(`预算超限：${dimension} 已用 ${used}，上限 ${limit}`);
    this.name = "BudgetExceededError";
    this.dimension = dimension;
    this.limit = limit;
    this.used = used;
  }
}

/** 写入流水时的维度 → ledger kind 映射 */
const LEDGER_KIND: Record<BudgetDimension, BudgetLedgerKind> = {
  tokens: "token",
  costUsd: "cost",
  durationS: "duration",
  toolCalls: "tool_call",
};

/** 预算计算与流水写入 */
export class BudgetService {
  readonly #ledger: BudgetLedgerDao;

  constructor(ledger: BudgetLedgerDao) {
    this.#ledger = ledger;
  }

  /**
   * 合并员工级与任务级预算：任务级非 null 覆盖，null/undefined 继承。
   *
   * 注意任务级 `null` 的语义是"继承"而不是"不设限"；要显式取消员工上限，
   * 目前没有入口（设计稿也不允许任务放宽员工的安全上限）。
   */
  resolveLimits(employee: BudgetLimits, workItem: BudgetLimits): BudgetLimits {
    return {
      maxTokens: workItem.maxTokens ?? employee.maxTokens,
      maxCostUsd: workItem.maxCostUsd ?? employee.maxCostUsd,
      maxDurationS: workItem.maxDurationS ?? employee.maxDurationS,
      maxToolCalls: workItem.maxToolCalls ?? employee.maxToolCalls,
    };
  }

  /** 从流水汇总已用量 */
  usage(workItemId: string): BudgetUsage {
    const ledger: LedgerUsage = this.#ledger.usageByWorkItem(workItemId);
    return {
      tokens: ledger.token,
      costUsd: ledger.cost,
      durationS: ledger.duration,
      toolCalls: ledger.tool_call,
    };
  }

  /** 按员工汇总某时间点之后的消耗；员工卡片的“今日消耗”用它 */
  usageForEmployee(employeeId: string, since: number): BudgetUsage {
    const ledger: LedgerUsage = this.#ledger.usageByEmployeeSince(employeeId, since);
    return {
      tokens: ledger.token,
      costUsd: ledger.cost,
      durationS: ledger.duration,
      toolCalls: ledger.tool_call,
    };
  }

  /** 记录一笔消耗；金额与时长允许小数，token/次数调用方应传整数 */
  record(input: {
    employeeId: string;
    workItemId: string;
    dimension: BudgetDimension;
    amount: number;
  }): void {
    if (!Number.isFinite(input.amount) || input.amount < 0) {
      throw new Error(`预算消耗必须是非负有限数：${input.amount}`);
    }
    this.#ledger.create({
      employeeId: input.employeeId,
      workItemId: input.workItemId,
      kind: LEDGER_KIND[input.dimension],
      amount: input.amount,
    });
  }

  /**
   * 判定当前用量；80% 为软阈值，>100% 为超限。
   *
   * 边界取 `>=` 软阈值、`>` 硬阈值：正好 80% 应提醒，正好 100% 仍可继续
   * 最后一点额度，超过才停。
   */
  evaluate(limits: BudgetLimits, usage: BudgetUsage): BudgetEvaluation {
    const pairs: Array<[BudgetDimension, number | null, number]> = [
      ["tokens", limits.maxTokens, usage.tokens],
      ["costUsd", limits.maxCostUsd, usage.costUsd],
      ["durationS", limits.maxDurationS, usage.durationS],
      ["toolCalls", limits.maxToolCalls, usage.toolCalls],
    ];
    const dimensions = pairs.map(([dimension, limit, used]) => {
      const ratio = limit === null ? null : used / limit;
      return {
        dimension,
        limit,
        used,
        ratio,
        warning: ratio !== null && ratio >= 0.8,
        exceeded: limit !== null && used > limit,
      } satisfies BudgetDimensionState;
    });

    return {
      limits,
      usage,
      dimensions,
      warnings: dimensions.filter((item) => item.warning).map((item) => item.dimension),
      exceeded: dimensions.filter((item) => item.exceeded).map((item) => item.dimension),
    };
  }

  /**
   * 在执行下一步前检查预算；超限抛 `BudgetExceededError`。
   *
   * `next` 用于"这次还要再花多少"的预检：工具调用应先按 1 次预检，
   * 避免已经超了还继续调用。
   */
  assertWithin(
    limits: BudgetLimits,
    usage: BudgetUsage,
    next?: Partial<Record<BudgetDimension, number>>,
  ): BudgetEvaluation {
    const projected: BudgetUsage = {
      tokens: usage.tokens + (next?.tokens ?? 0),
      costUsd: usage.costUsd + (next?.costUsd ?? 0),
      durationS: usage.durationS + (next?.durationS ?? 0),
      toolCalls: usage.toolCalls + (next?.toolCalls ?? 0),
    };
    const evaluation = this.evaluate(limits, projected);
    const exceeded = evaluation.dimensions.find((item) => item.exceeded);
    if (exceeded && exceeded.limit !== null) {
      throw new BudgetExceededError(exceeded.dimension, exceeded.limit, exceeded.used);
    }
    return evaluation;
  }
}
