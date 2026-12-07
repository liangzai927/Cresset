/**
 * 领域契约 —— 单一真相源（Zod → TypeScript 类型 + 运行时校验 + JSON Schema）。
 *
 * 本文件在 R0 只落地 M1 所需的三个核心契约：
 *   Task / RecurrenceRule / Notification
 * 目的是把"格式带版本、变更需同步快照测试"的机制先立起来（详细设计 §10.2）。
 */
import { z } from "zod";

/** 契约版本：Skill/岗位/流程等格式变更时递增，并配套迁移提示 */
export const CONTRACT_VERSION = 1;

/** 本地墙钟时间字符串（不带时区），语义 = "在某时区的这个墙上时间" */
export const WallClockSchema = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/, "墙钟格式应为 YYYY-MM-DDTHH:mm[:ss]");
export type WallClock = z.infer<typeof WallClockSchema>;

/** IANA 时区，如 Asia/Shanghai；'system' 表示跟随系统时区（I1 决策） */
export const TzidSchema = z.union([z.literal("system"), z.string().min(1)]);

/**
 * 重复规则：墙钟语义 + 时区（详细设计 §5.1）。
 * M1 支持 RRULE 子集：FREQ / INTERVAL / BYDAY / BYMONTHDAY / BYMONTH / COUNT / UNTIL
 */
export const RecurrenceRuleSchema = z
  .object({
    /** null = 一次性任务 */
    rrule: z.string().nullable(),
    dtstartWall: WallClockSchema,
    tzid: TzidSchema.default("system"),
    untilWall: WallClockSchema.nullable().default(null),
    countLimit: z.number().int().positive().nullable().default(null),
  })
  .strict();
export type RecurrenceRule = z.infer<typeof RecurrenceRuleSchema>;

/** 提醒优先级：important 可穿透免打扰（FR-A7） */
export const PrioritySchema = z.enum(["normal", "important"]);
export type Priority = z.infer<typeof PrioritySchema>;

/** 单条任务对全局免打扰的覆盖策略：inherit 继承 / allow 强制放行 / block 强制抑制 */
export const DndOverrideSchema = z.enum(["inherit", "allow", "block"]);
export type DndOverride = z.infer<typeof DndOverrideSchema>;

/**
 * 提醒任务契约。
 *
 * 注意：`dtstartWall + tzid` 采用**墙钟语义** —— 语义是"在该时区的这个墙上时间"，
 * 因此"每天 9:00"跨夏令时仍固定在本地 9:00（I1 决策），而不是固定 UTC 间隔。
 */
export const TaskSchema = z
  .object({
    id: z.string().min(1),
    title: z.string().min(1).max(200),
    notes: z.string().max(4_000).nullable().default(null),
    priority: PrioritySchema.default("normal"),
    enabled: z.boolean().default(true),
    recurrence: RecurrenceRuleSchema,
    /** 错过补偿窗口（秒）；默认 12h（PRD FR-A3） */
    catchupWindowS: z.number().int().nonnegative().default(43_200),
    snoozeDefaultS: z.number().int().positive().default(600),
    dndOverride: DndOverrideSchema.default("inherit"),
    firedCount: z.number().int().nonnegative().default(0),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
    deletedAt: z.number().int().nonnegative().nullable().default(null),
  })
  .strict();
export type Task = z.infer<typeof TaskSchema>;

/** 触发实例状态机（详细设计 §6.5） */
export const OccurrenceStateSchema = z.enum([
  "pending",
  "claimed",
  "delivered",
  "failed",
  "skipped",
  "unknown",
]);
export type OccurrenceState = z.infer<typeof OccurrenceStateSchema>;

/**
 * 一次具体的触发实例。
 *
 * `state` 是幂等状态机的核心；`unknown` 表示"已领取但结果未知"（领取后进程崩溃），
 * 上层必须为它生成一次性询问，而不是自动重发或静默丢弃（详细设计 §6.5）。
 */
export const OccurrenceSchema = z
  .object({
    id: z.string().min(1),
    taskId: z.string().min(1),
    scheduledAt: z.number().int().nonnegative(),
    scheduledWall: WallClockSchema,
    state: OccurrenceStateSchema.default("pending"),
    claimToken: z.string().nullable().default(null),
    claimExpiresAt: z.number().int().nonnegative().nullable().default(null),
    attemptCount: z.number().int().nonnegative().default(0),
    deliveredAt: z.number().int().nonnegative().nullable().default(null),
    lastError: z.string().nullable().default(null),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type Occurrence = z.infer<typeof OccurrenceSchema>;

/** 通知类型：reminder 正常触发 / catchup_batch 补偿摘要 / system_gap 运行缺口 / failure 失败告知 / digest 汇总 */
export const NotificationKindSchema = z.enum([
  "reminder",
  "catchup_batch",
  "system_gap",
  "failure",
  "digest",
  "monitor",
]);
export type NotificationKind = z.infer<typeof NotificationKindSchema>;

/** 通知优先级：high/urgent 可穿透免打扰 */
export const NotificationPrioritySchema = z.enum(["low", "normal", "high", "urgent"]);
export type NotificationPriority = z.infer<typeof NotificationPrioritySchema>;

/** 通知投递状态：suppressed 表示被策略抑制（如免打扰期间的非重要通知） */
export const NotificationStateSchema = z.enum(["pending", "delivering", "delivered", "failed", "suppressed"]);
export type NotificationState = z.infer<typeof NotificationStateSchema>;

/** 待投递的通知；`dedupeKey` 非空时受唯一索引约束，保证同类系统通知只出现一次 */
export const NotificationSchema = z
  .object({
    id: z.string().min(1),
    occurrenceId: z.string().nullable().default(null),
    kind: NotificationKindSchema,
    title: z.string().min(1),
    body: z.string().nullable().default(null),
    priority: NotificationPrioritySchema.default("normal"),
    scheduledFor: z.number().int().nonnegative(),
    state: NotificationStateSchema.default("pending"),
    dedupeKey: z.string().nullable().default(null),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type Notification = z.infer<typeof NotificationSchema>;

/** 通知渠道（D5：CLI 兜底为必做项） */
export const ChannelSchema = z.enum(["os_notification", "cli_fallback", "inapp"]);
export type Channel = z.infer<typeof ChannelSchema>;

/** 数据分级（M0 骨架；默认保守：未知 → L2） */
export const DataClassSchema = z.enum(["L0", "L1", "L2", "L3"]);
export type DataClass = z.infer<typeof DataClassSchema>;

/**
 * 未知来源数据的默认分级。
 *
 * 刻意取 **L2（敏感）** 而不是 L0 —— 安全问题的默认值必须保守：
 * 过度脱敏只是体验问题，漏脱敏是事故（PRD FR-S1）。
 */
export const DEFAULT_DATA_CLASS: DataClass = "L2";

// ─── M4a 员工层：岗位 / 员工 / 任务（《M4a详细设计》§5）─────────────────

/**
 * 岗位里的文本清单（职责、禁止事项、交付物标准）。
 *
 * 单条上限 500 字、清单最多 100 条：这些内容会进入提示词，必须有界；
 * 无界输入会同时放大 token 成本与提示词注入面。
 */
const RoleTextListSchema = z.array(z.string().min(1).max(500)).max(100);

/** 岗位契约：一个可复用的角色定义（职责 + 禁止事项 + 默认工具/DoD） */
export const RoleSchema = z
  .object({
    id: z.string().min(1),
    name: z.string().min(1).max(100),
    description: z.string().max(2_000).default(""),
    /** 正向职责清单：做什么 */
    scope: RoleTextListSchema.default([]),
    /** 禁止事项清单：明确不能做什么；只写"能做什么"的岗位等于没有边界 */
    prohibited: RoleTextListSchema.default([]),
    /** 默认允许的工具名（具体白名单在员工权限表里再细化） */
    defaultTools: z.array(z.string().min(1).max(100)).max(100).default([]),
    /** 默认交付物标准（可机械验证的命令/检查项） */
    defaultDod: RoleTextListSchema.default([]),
    /** 岗位定义版本号：修改提示词/职责时递增，供 UI 回滚（PRD FR-G3） */
    version: z.number().int().positive().default(1),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type Role = z.infer<typeof RoleSchema>;

/**
 * 员工状态。
 *
 * M4a 同一员工同时只运行一个任务；`paused` 是用户主动暂停，
 * `error` 需要人工介入，不能自动当作 idle 重新领取任务。
 */
export const EmployeeStatusSchema = z.enum(["idle", "running", "paused", "error"]);
export type EmployeeStatus = z.infer<typeof EmployeeStatusSchema>;

/**
 * 预算上限（token / 美元 / 秒 / 工具调用次数）。
 *
 * `null` 表示该维度不设限。任务级 `budget` 复用同一结构，
 * 其中 `null` 表示"不覆盖员工级上限"（继承语义，见《M4a详细设计》§11）。
 */
export const BudgetLimitsSchema = z
  .object({
    maxTokens: z.number().int().positive().nullable().default(null),
    maxCostUsd: z.number().nonnegative().nullable().default(null),
    maxDurationS: z.number().int().positive().nullable().default(null),
    maxToolCalls: z.number().int().positive().nullable().default(null),
  })
  .strict();
export type BudgetLimits = z.infer<typeof BudgetLimitsSchema>;

/** 员工契约：绑定一个岗位的 Agent 实例，拥有独立工作区、模型与预算 */
export const EmployeeSchema = z
  .object({
    id: z.string().min(1),
    roleId: z.string().min(1),
    name: z.string().min(1).max(100),
    status: EmployeeStatusSchema.default("idle"),
    /** 工作区绝对路径；全局唯一，保证员工之间不共享目录（PRD FR-G6） */
    workspaceRoot: z.string().min(1).max(4_096),
    /** 模型档位/标识；M4a 只记录，具体路由在员工执行阶段解析 */
    model: z.string().min(1).max(100).default("default"),
    /** 允许外发的数据上限；默认 L2，实际外发仍受脱敏网关约束 */
    dataClass: DataClassSchema.default("L2"),
    budget: BudgetLimitsSchema.default({
      maxTokens: null,
      maxCostUsd: null,
      maxDurationS: null,
      maxToolCalls: null,
    }),
    createdAt: z.number().int().nonnegative(),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type Employee = z.infer<typeof EmployeeSchema>;

/**
 * 任务状态机（《M4a详细设计》§5.4）。
 *
 * 状态迁移规则不放在契约里：它需要与并发控制、审批门一起实现（阶段 B），
 * 契约只保证"库里不会出现非法状态值"。
 */
export const WorkItemStateSchema = z.enum([
  "draft",
  "queued",
  "running",
  "verifying",
  "needs_approval",
  "done",
  "failed",
  "cancelled",
]);
export type WorkItemState = z.infer<typeof WorkItemStateSchema>;

/** 任务优先级：高优先级可优先领取，但不改变并发上限 */
export const WorkItemPrioritySchema = z.enum(["low", "normal", "high"]);
export type WorkItemPriority = z.infer<typeof WorkItemPrioritySchema>;

/** 工作项契约：派给某个员工的一项具体任务 */
export const WorkItemSchema = z
  .object({
    id: z.string().min(1),
    employeeId: z.string().min(1),
    title: z.string().min(1).max(200),
    /** 任务说明/上下文；限制 20KB，避免把整份文档塞进单条任务 */
    brief: z.string().max(20_000).default(""),
    state: WorkItemStateSchema.default("draft"),
    priority: WorkItemPrioritySchema.default("normal"),
    /** 本任务的验收标准（可机械验证的检查项） */
    dod: RoleTextListSchema.default([]),
    /** 任务级预算覆盖；各维度为 null 时继承员工预算 */
    budget: BudgetLimitsSchema.default({
      maxTokens: null,
      maxCostUsd: null,
      maxDurationS: null,
      maxToolCalls: null,
    }),
    createdAt: z.number().int().nonnegative(),
    /** 首次进入 running 的时间；未开始为 null */
    startedAt: z.number().int().nonnegative().nullable().default(null),
    /** 进入 done/failed/cancelled 的时间；未结束为 null */
    finishedAt: z.number().int().nonnegative().nullable().default(null),
    /** 最近一次失败原因；成功后清空 */
    lastError: z.string().max(4_000).nullable().default(null),
    updatedAt: z.number().int().nonnegative(),
  })
  .strict();
export type WorkItem = z.infer<typeof WorkItemSchema>;

// ─── M4a 阶段 D：执行证据链（《M4a详细设计》§5.5–§5.9）───────────────

/** 执行步骤类型：计划、工具调用、验证、备注 */
export const WorkStepKindSchema = z.enum(["plan", "tool", "verify", "note"]);
export type WorkStepKind = z.infer<typeof WorkStepKindSchema>;

/**
 * 执行步骤状态。
 *
 * `pending → running → succeeded / failed / skipped`；跳过必须写明原因，
 * 不能把"没执行"伪装成"成功"。
 */
export const WorkStepStatusSchema = z.enum(["pending", "running", "succeeded", "failed", "skipped"]);
export type WorkStepStatus = z.infer<typeof WorkStepStatusSchema>;

/** 执行步骤契约：UI 可按 seq 重放任务过程 */
export const WorkStepSchema = z
  .object({
    id: z.string().min(1),
    workItemId: z.string().min(1),
    seq: z.number().int().positive(),
    kind: WorkStepKindSchema,
    status: WorkStepStatusSchema.default("pending"),
    /** 步骤输入摘要（工具名、参数摘要等），不存大段文件内容 */
    input: z.record(z.unknown()).default({}),
    /** 步骤输出摘要（结果码、错误摘要等） */
    output: z.record(z.unknown()).default({}),
    createdAt: z.number().int().nonnegative(),
    startedAt: z.number().int().nonnegative().nullable().default(null),
    finishedAt: z.number().int().nonnegative().nullable().default(null),
  })
  .strict();
export type WorkStep = z.infer<typeof WorkStepSchema>;

/** 工具调用结果；与 ToolBroker 的 outcome 对齐，审批挂起不算执行结果 */
export const ToolCallOutcomeSchema = z.enum(["success", "denied", "timeout", "error"]);
export type ToolCallOutcome = z.infer<typeof ToolCallOutcomeSchema>;

/**
 * 工具调用摘要。
 *
 * 只记录输入哈希而不记录原文：文件内容、命令参数与 brief 都可能含敏感数据，
 * 证据链只需要证明"用同一输入调用过"，不需要复述输入。
 */
export const ToolCallSchema = z
  .object({
    id: z.string().min(1),
    employeeId: z.string().min(1),
    workItemId: z.string().min(1),
    tool: z.string().min(1).max(100),
    inputSha256: z.string().regex(/^[a-f0-9]{64}$/),
    outcome: ToolCallOutcomeSchema,
    durationMs: z.number().int().nonnegative(),
    /** 安全错误摘要；成功时为 null */
    error: z.string().max(2_000).nullable().default(null),
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type ToolCall = z.infer<typeof ToolCallSchema>;

/** 产物类型：文件、补丁、报告 */
export const ArtifactKindSchema = z.enum(["file", "diff", "report"]);
export type ArtifactKind = z.infer<typeof ArtifactKindSchema>;

/** 产物契约：路径必须是工作区相对路径，sha256 用于证明内容未被替换 */
export const ArtifactSchema = z
  .object({
    id: z.string().min(1),
    workItemId: z.string().min(1),
    path: z.string().min(1).max(4_096),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    kind: ArtifactKindSchema,
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type Artifact = z.infer<typeof ArtifactSchema>;

/** 验证结果状态；未执行/不适用用 skipped，不能当作通过 */
export const VerificationStatusSchema = z.enum(["passed", "failed", "skipped"]);
export type VerificationStatus = z.infer<typeof VerificationStatusSchema>;

/** 单条 DoD 验证记录：命令登记名、退出码、输出哈希与截断摘要 */
export const VerificationSchema = z
  .object({
    id: z.string().min(1),
    workItemId: z.string().min(1),
    command: z.string().min(1).max(500),
    exitCode: z.number().int().nullable().default(null),
    outputSha256: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .nullable()
      .default(null),
    outputExcerpt: z.string().max(8_000).default(""),
    status: VerificationStatusSchema,
    createdAt: z.number().int().nonnegative(),
  })
  .strict();
export type Verification = z.infer<typeof VerificationSchema>;

/** 审批风险级别；用于 UI 排序与提示，不改变工具权限 */
export const ApprovalRiskSchema = z.enum(["low", "medium", "high"]);
export type ApprovalRisk = z.infer<typeof ApprovalRiskSchema>;

/** 审批状态；只有 pending 会被等待，其余都是终态 */
export const ApprovalStatusSchema = z.enum(["pending", "approved", "rejected", "expired"]);
export type ApprovalStatus = z.infer<typeof ApprovalStatusSchema>;

/** 写文件等高风险动作的待审批记录 */
export const ApprovalSchema = z
  .object({
    id: z.string().min(1),
    workItemId: z.string().min(1),
    action: z.string().min(1).max(500),
    risk: ApprovalRiskSchema,
    status: ApprovalStatusSchema,
    requestedAt: z.number().int().nonnegative(),
    resolvedAt: z.number().int().nonnegative().nullable().default(null),
    resolvedBy: z.string().max(100).nullable().default(null),
  })
  .strict();
export type Approval = z.infer<typeof ApprovalSchema>;

/** 预算流水类型：token、金额、时长、工具调用次数 */
export const BudgetLedgerKindSchema = z.enum(["token", "cost", "duration", "tool_call"]);
export type BudgetLedgerKind = z.infer<typeof BudgetLedgerKindSchema>;

/** 预算流水：一条记录只增加一个维度，汇总由 BudgetService 负责 */
export const BudgetLedgerSchema = z
  .object({
    id: z.string().min(1),
    employeeId: z.string().min(1),
    workItemId: z.string().min(1),
    kind: BudgetLedgerKindSchema,
    amount: z.number().nonnegative(),
    at: z.number().int().nonnegative(),
  })
  .strict();
export type BudgetLedger = z.infer<typeof BudgetLedgerSchema>;
