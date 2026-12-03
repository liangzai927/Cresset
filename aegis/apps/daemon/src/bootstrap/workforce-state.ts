/**
 * 员工与工作项状态机（M4a 阶段 B）
 *
 * 这里只放"哪些迁移合法"的静态表与判定函数，不碰数据库、不写时间戳。
 * 真正的写入在 WorkforceService 里通过 DAO 的条件更新完成，两边职责分开：
 *   - 本文件：状态语义的唯一真相源；
 *   - WorkforceService：在事务里先判定、再按前置状态做 compare-and-set。
 *
 * 与《M4a详细设计》§6 的对应关系：
 *   - 员工：idle → running → idle；idle → paused → idle；idle → error → idle。
 *     `running → paused` 与 `running → error` 刻意不允许——阶段 B 还没有暂停/
 *     终止执行中任务的能力，先改员工状态会让"员工 paused/error、任务仍在
 *     running"成为既成事实。执行器要标记错误，必须先把任务落到 failed，
 *     那时员工已经回到 idle，再走 idle → error。
 *   - 工作项：draft → queued → running → verifying → done，
 *     running → needs_approval → running，running/queued → cancelled，
 *     running/verifying → failed。
 *     设计稿里的 `needs_approval → rejected` 没有对应的独立状态（契约枚举里没有
 *     rejected），统一落到 failed，由审批层在阶段 F 决定错误摘要。
 */

import type { EmployeeStatus, WorkItemState } from "@aegis/contracts";

/**
 * 员工状态迁移表。
 *
 * 每个键是当前状态，值是该状态允许进入的下一状态集合。
 * 空数组表示终态（当前员工没有终态，所有状态最终都能回到 idle）。
 */
export const EMPLOYEE_TRANSITIONS: Readonly<Record<EmployeeStatus, readonly EmployeeStatus[]>> = {
  idle: ["running", "paused", "error"],
  running: ["idle"],
  paused: ["idle"],
  error: ["idle"],
};

/**
 * 工作项状态迁移表。
 *
 * `done` / `failed` / `cancelled` 是终态；重试（failed → queued）留给阶段 F
 * 的恢复流程，因为重试必须连同证据与预算流水一起处理，不能在阶段 B 先开一个
 * 会清空 `last_error` 的口子。
 */
export const WORK_ITEM_TRANSITIONS: Readonly<Record<WorkItemState, readonly WorkItemState[]>> = {
  draft: ["queued"],
  queued: ["running", "cancelled"],
  running: ["verifying", "needs_approval", "failed", "cancelled"],
  verifying: ["done", "failed"],
  needs_approval: ["running", "failed", "cancelled"],
  done: [],
  failed: [],
  cancelled: [],
};

/** 判断员工能否从 `from` 迁移到 `to`；不会抛错，供 UI 预判与测试使用 */
export function canTransitionEmployee(from: EmployeeStatus, to: EmployeeStatus): boolean {
  return EMPLOYEE_TRANSITIONS[from].includes(to);
}

/** 判断工作项能否从 `from` 迁移到 `to`；不会抛错，供 UI 预判与测试使用 */
export function canTransitionWorkItem(from: WorkItemState, to: WorkItemState): boolean {
  return WORK_ITEM_TRANSITIONS[from].includes(to);
}
