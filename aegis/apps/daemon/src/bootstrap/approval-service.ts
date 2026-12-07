/**
 * 审批服务（M4a 阶段 F）
 *
 * 职责边界：
 *   - `ApprovalDao` 负责持久化与条件决议；
 *   - 本服务负责“等待/唤醒”：执行器在 pending 上等待，IPC 决议后唤醒；
 *   - 任务状态由 `WorkforceService` 迁移，本服务不直接改 work_item/employee。
 *
 * 等待只存在于当前进程内：进程崩溃后 pending 记录仍在，启动恢复会把它
 * 连同中断的任务一起收口，避免出现“已批准但没人继续执行”的半截状态。
 */
import type { Approval, ApprovalStatus } from "@aegis/contracts";
import type { ApprovalDao, ApprovalDecision, CreateApprovalInput } from "@aegis/storage";

/** 审批领域错误；IPC 层据此返回可读错误码 */
export class ApprovalError extends Error {
  readonly code: "NOT_FOUND" | "ALREADY_RESOLVED" | "INVALID_STATUS";

  constructor(code: ApprovalError["code"], message: string) {
    super(message);
    this.name = "ApprovalError";
    this.code = code;
  }
}

/** 审批服务构造依赖 */
export interface ApprovalServiceOptions {
  approvals: ApprovalDao;
}

/** 审批等待/决议服务 */
export class ApprovalService {
  readonly #approvals: ApprovalDao;
  readonly #waiters = new Map<string, Set<(status: ApprovalStatus) => void>>();

  constructor(options: ApprovalServiceOptions) {
    this.#approvals = options.approvals;
  }

  /** 创建（或复用）待审批记录 */
  request(input: CreateApprovalInput): Approval {
    return this.#approvals.create(input);
  }

  /** 读取审批；不存在返回 null */
  get(id: string): Approval | null {
    return this.#approvals.getById(id);
  }

  /** 列出待审批；`workItemId` 为空时返回全局 pending */
  listPending(workItemId?: string): Approval[] {
    if (workItemId) {
      return this.#approvals.listByWorkItem(workItemId).filter((item) => item.status === "pending");
    }
    return this.#approvals.listPending();
  }

  /** 列出某个任务的全部审批（含历史） */
  listByWorkItem(workItemId: string): Approval[] {
    return this.#approvals.listByWorkItem(workItemId);
  }

  /**
   * 等待审批决议。
   *
   * 已经是终态时立即返回；否则挂起，直到 `resolve` / `expireForWorkItem` 唤醒。
   * 决议与挂起之间存在竞态，因此注册 waiter 后会再读一次数据库，避免
   * “检查时 pending、注册前已被决议”导致的永久等待。
   */
  wait(id: string): Promise<ApprovalStatus> {
    const current = this.#approvals.getById(id);
    if (!current) {
      return Promise.reject(new ApprovalError("NOT_FOUND", `审批不存在：${id}`));
    }
    if (current.status !== "pending") return Promise.resolve(current.status);

    return new Promise<ApprovalStatus>((resolve) => {
      const set = this.#waiters.get(id) ?? new Set();
      this.#waiters.set(id, set);
      set.add(resolve);

      const latest = this.#approvals.getById(id);
      if (!latest || latest.status !== "pending") {
        set.delete(resolve);
        if (set.size === 0) this.#waiters.delete(id);
        resolve(latest?.status ?? "expired");
      }
    });
  }

  /** 决议 pending；重复决议返回错误，不覆盖历史 */
  resolve(id: string, decision: ApprovalDecision, resolvedBy: string): Approval {
    const updated = this.#approvals.resolve(id, decision, resolvedBy);
    if (!updated) {
      const current = this.#approvals.getById(id);
      if (!current) throw new ApprovalError("NOT_FOUND", `审批不存在：${id}`);
      throw new ApprovalError("ALREADY_RESOLVED", `审批已处理：${current.status}`);
    }
    this.#notify(id, updated.status);
    return updated;
  }

  /** 过期一个任务的全部 pending；返回处理条数 */
  expireForWorkItem(workItemId: string): number {
    const pending = this.#approvals.listByWorkItem(workItemId).filter((a) => a.status === "pending");
    const changed = this.#approvals.expirePendingForWorkItem(workItemId);
    for (const approval of pending) this.#notify(approval.id, "expired");
    return changed;
  }

  /** 唤醒 waiter；即使某个 waiter 抛错也不能影响其他 waiter 与数据库状态 */
  #notify(id: string, status: ApprovalStatus): void {
    const set = this.#waiters.get(id);
    if (!set) return;
    this.#waiters.delete(id);
    for (const resolve of set) {
      try {
        resolve(status);
      } catch {
        // waiter 已由调用方处理；这里只负责唤醒，不掩盖决议结果。
      }
    }
  }
}
