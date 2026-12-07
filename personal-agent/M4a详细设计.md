# M4a 单员工核心闭环详细设计

> 状态：**设计稿，准备实施**
> 目标里程碑：**M4a**（PRD v0.9 §5.2.1）
> 日期：2026-10-26
> 关联文档：
> - `PRD-个人桌面Agent.md` §5.2.1、§7.2–§7.14
> - `技术选型与架构设计.md` §4 数据模型、§5.4 上下文管理
> - `知识库与RAG详细设计.md`（M4b，不在本阶段实现）
> - `M0+M1详细设计.md`（调度、安全、运行时基础）

---

## 1. 目标

让**一个员工**能够：

```text
用户派活
→ 员工理解任务
→ 在隔离工作区里执行
→ 调用允许的工具/软件
→ 自己跑机械验证
→ 给出可核对证据
→ 预算/高风险动作之前停下来找用户
```

M4a 不追求多员工协作，也不实现完整 RAG。

## 2. 非目标

- 多员工并行协作（M5）
- 团队/组织知识隔离（M6）
- 完整 RAG / embedding / 上下文压缩（M4b）
- 无审批的软件安装、部署、外发
- 全自动合并主干
- 跨平台（M8）

---

## 3. 核心原则

1. 员工不是“一个长提示词”，而是**有岗位、有边界、有工作区、有预算的实例**。
2. “我完成了”不算完成；**机械验证通过**才算。
3. 工具调用必须经过白名单与权限检查。
4. 高风险动作必须审批。
5. 任务状态必须持久化，进程崩溃后能恢复。
6. 任何外发必须经过脱敏网关。
7. 没有验证证据的结论必须标记“未验证”。

---

## 4. 总体架构

```text
UI（员工 / 任务看板 / 审批）
  │ JSON-RPC
  ▼
daemon
  ├─ WorkforceService        员工/岗位/状态
  ├─ WorkItemService         任务状态机
  ├─ WorkspaceService        员工工作区
  ├─ ToolBroker              工具白名单/路径隔离/超时
  ├─ SoftwareBroker          M4a 软件调用（只读/CLI）
  ├─ VerificationService     DoD 命令执行与证据
  ├─ BudgetService           token/金额/时长/工具次数
  ├─ ApprovalService         高风险动作审批门
  └─ ExecutionLoop           计划→执行→验证→收敛
        │
        ├─ LLM Gateway（红act/审计）
        ├─ Scheduler（提醒/通知）
        ├─ KnowledgeBase（M3 FTS）
        └─ Storage（SQLite）
```

M4a 只允许**一个员工实例同时运行一个任务**；全局并发默认 1，后续可调。

---

## 5. 数据模型

> 迁移只增不改；M4a 新增迁移，现有表不动。

### 5.1 role（岗位）

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| name | 岗位名 |
| description | 一句话职责 |
| scope | 职责清单 JSON |
| prohibited | 禁止事项 JSON |
| default_tools | 默认工具白名单 JSON |
| default_dod | 默认交付标准 JSON |
| version | 版本 |
| created_at / updated_at | 时间 |

### 5.2 employee（员工实例）

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| role_id | 岗位 |
| name | 员工名 |
| status | idle / running / paused / error |
| workspace_root | 工作区绝对路径 |
| model | 模型档位 |
| data_class | 允许外发上限 L0–L3 |
| budget_json | token/金额/时长/工具调用上限 |
| created_at / updated_at | 时间 |

约束：

- 一个员工一个工作区
- workspace_root 唯一
- 不允许两个员工共享同一工作区（M4a）

### 5.3 employee_permission

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| employee_id | 员工 |
| tool | 工具名 |
| scope | 路径/命令/软件范围 |
| granted_by | user / role-default |
| expires_at | 可空 |

### 5.4 work_item（任务）

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| employee_id | 员工 |
| title | 标题 |
| brief | 需求 |
| state | draft / queued / running / verifying / needs_approval / done / failed / cancelled |
| priority | low / normal / high |
| dod | 验收条件 JSON |
| budget_json | 任务级预算覆盖 |
| created_at / started_at / finished_at | 时间 |
| last_error | 错误摘要 |

### 5.5 work_step

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| work_item_id | 任务 |
| seq | 序号 |
| kind | plan / tool / verify / note |
| status | pending / running / succeeded / failed / skipped |
| input | JSON（可含脱敏后摘要） |
| output | JSON |
| started_at / finished_at | 时间 |

### 5.6 tool_call

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| employee_id / work_item_id | 归属 |
| tool | 工具名 |
| input_sha256 | 输入哈希（不存原文） |
| outcome | success / denied / timeout / error |
| duration_ms | 耗时 |
| error | 安全摘要 |
| created_at | 时间 |

### 5.7 artifact

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| work_item_id | 任务 |
| path | 工作区相对路径 |
| sha256 | 内容哈希 |
| kind | file / diff / report |
| created_at | 时间 |

### 5.8 verification

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| work_item_id | 任务 |
| command | 执行的 DoD 命令 |
| exit_code | 退出码 |
| output_sha256 | 输出哈希 |
| output_excerpt | 截断后的安全摘要 |
| status | passed / failed / skipped |
| created_at | 时间 |

### 5.9 budget_ledger

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| employee_id / work_item_id | 归属 |
| kind | token / cost / duration / tool_call |
| amount | 数值 |
| at | 时间 |

### 5.10 approval

| 字段 | 说明 |
| --- | --- |
| id | UUID |
| work_item_id | 任务 |
| action | 动作描述 |
| risk | low / medium / high |
| status | pending / approved / rejected / expired |
| requested_at / resolved_at | 时间 |
| resolved_by | user / system |

> **阶段 F 实现（2026-12-07）**：`0008_approval.sql` 建表，`resolved_at` / `resolved_by`
> 可空；同一 `(work_item_id, action)` 只允许一个 `pending`（部分唯一索引）。
> 审批只存动作描述（如 `写入 a.txt`），不复制文件正文。等待者只存在于当前进程，
> 决议与状态落库；进程重启后由启动恢复把中断任务收口，不假装还能继续执行。

---

## 6. 状态机

### 6.1 work_item

```text
draft → queued → running → verifying → done
                    ├──────────────→ needs_approval → running / rejected
                    └──────────────→ failed
queued/running → cancelled
```

规则：

- 只有 `queued` 能被员工领取
- 一个员工同时只能有一个 running
- `done` 必须有 verification passed
- `failed` 必须有 last_error + 证据

> 实现说明（2026-12-03，阶段 B）：
> - 契约枚举里没有独立的 `rejected` 状态，审批拒绝统一进入 `failed`，
>   由阶段 F 的审批服务写入 `last_error` 与审批证据；因此 `needs_approval`
>   的出边是 `running / failed / cancelled`。
> - 阶段 B 不允许员工 `running → paused` / `running → error`：还没有暂停或
>   终止执行中任务的能力，先改员工状态会造成“员工已暂停、任务仍 running”。
>   执行器要标记错误，必须先把任务落到 `failed`（员工随之回到 `idle`），
>   再走 `idle → error`。
> - `failed → queued` 的重试留给阶段 F，避免阶段 B 提前开一个会清空
>   `last_error`、丢失失败证据的口子。
>
> 阶段 F 实现（2026-12-07）：`failed → queued` 只由 `retryWorkItem` 使用，
> 普通 `queueWorkItem` 仍只接受 `draft`；`needs_approval → cancelled` 用于等待中取消；
> 审批拒绝统一落 `failed`，并写 `last_error`。

### 6.2 employee

```text
idle → running → idle
  ├────────────→ paused → idle
  └────────────→ error → idle
```

### 6.3 work_step

```text
pending → running → succeeded
                 ├→ failed
                 └→ skipped
```

---

## 7. 工作区隔离

路径：

```text
<dataDir>/employees/<employeeId>/workspace/
```

规则：

- 所有文件操作必须 realpath 后仍在 workspace 内
- 拒绝 `..`、绝对路径逃逸、symlink 逃逸
- 读取项目源目录需显式授权（只读挂载/复制）
- 删除、覆盖、重命名需要审批或白名单
- 工具输出默认截断，避免大文件进上下文
- 不在工作区里放凭据

M4a 不实现容器；进程/目录隔离 + 工具白名单。

**实现说明（阶段 C，2026-12-04）**：`apps/daemon/src/bootstrap/workspace-service.ts` 已落地
上述规则。`ensureWorkspace` 以 0700 创建 `<dataDir>/employees/<id>/workspace`，先 lstat
员工目录拒绝 symlink，再要求工作区 realpath 严格等于约定路径；`resolveRead` /
`resolveWrite` 先拒绝绝对路径、NUL 与 `..` 越界，再 realpath 目标（读）或父目录与已存在
目标（写）。写入要求父目录已存在，阶段 C 不提供删除/重命名工具；`fs.write` 必须经
`ToolBroker` 的审批回调。realpath 检查与真正打开文件之间仍有 TOCTOU 窗口，M4a 接受该
边界；要消除它需要 `openat`/容器，不在本阶段范围。

---

## 8. 工具与权限

### 8.1 工具类型

| 类型 | 示例 | M4a |
| --- | --- | --- |
| 只读文件 | read/list/search | ✅ |
| 写文件 | write/patch | ✅ 需审批 |
| 命令 | build/test/lint | ✅ 白名单 |
| Git | status/diff/log | ✅ 只读 |
| 软件 | Excel/CLI/浏览器 | 只读/CLI，GUI 自动化暂不做 |
| 网络 | fetch | 默认关闭，需审批 |

### 8.2 ToolBroker

每次调用：

```text
工具存在？
→ 员工有权限？
→ 参数在范围内？
→ 路径在工作区？
→ 预算足够？
→ 是否高风险需审批？
→ 执行（超时/输出上限）
→ 记录 tool_call
```

失败必须可见，不能静默降级。

### 8.3 命令白名单

- 只允许配置的命令（如 `pnpm test`、`pnpm build`、`git diff`）
- 禁止 shell 拼接、管道、`;`、`&&`
- 固定工作目录
- 超时（默认 10 分钟）
- 输出上限（如 200KB）
- 退出码 + 输出哈希写 verification

**实现说明（阶段 C，2026-12-04）**：`apps/daemon/src/bootstrap/tool-broker.ts` 已实现
`fs.read/list/search/write`、`cmd.run`、`git.status/diff/log` 八个工具。每次调用按
“工具存在 → `allowedTools` 权限（空集合 fail closed）→ Zod 参数 → 工作区路径 →
写文件审批 → 执行”推进；所有失败返回带 `outcome` 与 `error.code` 的 `ToolResult`，
不向调用方抛错。`allowedTools` 由构造参数注入，阶段 E 从岗位默认工具/员工权限解析，
本阶段不建 `employee_permission` 表。写文件审批只留 `ToolApproval` 回调，阶段 F 接
持久化 `approval` 表。阶段 C 不写 `tool_call`、不做预算与 DoD 验证，留给阶段 D。

命令白名单是“键 → `ToolCommand { executable, args, timeoutMs? }`”，`spawn` 使用
`shell:false`、固定 cwd 与最小环境变量，模型不能传入任意参数；默认超时 10 分钟、
输出上限 200KB，超限或超时立即 SIGKILL。默认只登记只读 Git 命令；`cmd.run` 只执行
调用方显式配置的白名单键。

---

## 9. 执行循环

```text
1. 领取任务
2. 构造上下文：任务 + 岗位 + 权限 + 工作区 + M3 检索片段
3. LLM 产出结构化计划（JSON）
4. 校验计划（步骤数/工具/预算）
5. 逐步执行工具
6. 每步写 work_step/tool_call
7. 运行 DoD 验证
8. 通过 → done
   失败 → 重试（≤3）或 needs_approval / failed
9. 输出交付摘要 + 证据
```

计划格式：

```json
{
  "steps": [
    { "kind": "tool", "tool": "fs.read", "args": { "path": "src/app.ts" } },
    { "kind": "tool", "tool": "cmd.run", "args": { "command": "pnpm test" } }
  ],
  "expected_dod": ["pnpm build", "pnpm test"]
}
```

> **阶段 D 实现（2026-12-05）**：`ExecutionLoop` 只接受 `queued` 任务（入队由阶段 E 的
> IPC 负责），planner 以 `Planner` 接口注入，阶段 D 不绑定具体 LLM。计划校验会拒绝
> 超过 50 步、未授权工具，以及 `expectedDod` 与任务 DoD 不一致的计划——模型不能
> 用更弱的验收标准替换任务 DoD。执行中每步写 `work_step`，工具结果写 `tool_call`
> （只存参数哈希）与 `artifact`；写文件需要审批而审批链路尚未接通时，任务停在
> `needs_approval`，不默认放行。阶段 D 不做重试与交付摘要生成：失败直接 `failed`，
> 重试/恢复/摘要分别留给阶段 F 与阶段 E。
>
> **阶段 F 实现（2026-12-07）**：`run(id, signal?)` 接受取消信号，在规划前、每步前、
> 工具返回后、验证前检查；已取消的任务收敛为 `cancelled`，不会被 catch 改写成
> `failed`。写文件工具在真正执行前创建审批并暂停任务；批准后恢复执行，拒绝则工具
> 返回 denied、任务 `failed`。取消只保证执行器在步骤边界停止，不承诺杀死已启动的
> 命令子进程（这是当前阶段明确边界）。

---

## 10. 验证

DoD 必须是机械可验证的：

```json
["pnpm build", "pnpm test", "pnpm lint"]
```

VerificationService：

- 只允许已登记命令
- 在 workspace 运行
- 记录 exit code/输出哈希
- 失败 → 任务不能 done
- 输出截断，避免日志爆炸
- 验证期间不允许员工修改验证脚本

> **阶段 D 实现（2026-12-05）**：DoD 落成“已登记命令名”而不是设计示例里的 shell
> 字符串。`VerificationService` 只接受 `commands` 映射里的键，命令与参数由配置决定，
> 模型只能选择跑哪条，避免把任意 shell 注入验证环节。每条命令在 workspace 内执行，
> 记录 exit code、完整输出 sha256 与截断摘要；至少一条且全部
> `exitCode===0 && !timedOut && !spawnError` 才算通过。员工仍可能修改测试源码，
> 本阶段只保证命令/参数不可替换，这是设计稿已接受的边界。

---

## 11. 预算与审批

### 11.1 预算

- token / 金额 / 时长 / 工具调用次数
- 任务级可覆盖员工默认
- 超预算 → 停止，`needs_approval` 或 `failed`
- 写 budget_ledger，UI 可见

### 11.2 审批门

必须审批：

- 写工作区外文件
- 删除/覆盖
- 安装软件
- 网络外发
- 执行非白名单命令
- 超预算继续

审批结果持久化，不依赖内存。

> **阶段 D 实现（2026-12-05）**：`BudgetService` 从 `budget_ledger` 按维度 SUM 已用量，
> 任务级非 null 限额覆盖员工级；80% 只产生 warning（UI 通知在阶段 E），严格
> `used > limit` 才超限。执行前用“当前用量 + 下一步预估”做预检，超限抛
> `BudgetExceededError` 并让任务落到 `failed`；长任务用
> `max(已记账时长, 当前 elapsed)` 兜底，避免重复记账。审批门本身在阶段 D 只留
> `ToolApproval` 回调与 `needs_approval` 状态；持久化审批、超预算续跑与恢复在阶段 F。

---

## 12. API / IPC

```text
role.list / role.create / role.update
employee.list / employee.create / employee.get / employee.pause / employee.resume
workitem.create / workitem.list / workitem.get / workitem.cancel
workitem.start / workitem.retry
approval.list / approval.resolve
verification.list
budget.summary
```

所有方法：

- Zod 契约
- 错误码
- 审计
- 权限检查

> **阶段 E 实现（2026-12-06）**：已接 `role.*`、`employee.list/create/get/pause/resume`、
> `workitem.list/create/get/cancel/start`、`verification.list`、`budget.summary`，并新增
> `workforce.changed` 事件。`workitem.retry` 与 `approval.*` 留给阶段 F；阶段 E 不提供
> 运行中取消（执行器中断属于阶段 F）。契约包用 zod 4，而 `@aegis/contracts` 用 zod 3，
> 因此视图 schema 在 `ipc-contract` 内重写，避免跨版本 `_zod` 不兼容。
>
> **阶段 F 实现（2026-12-07）**：补齐 `workitem.retry`、`approval.list`、
> `approval.resolve`；`workitem.get` 的详情增加 `approvals`。运行中取消走
> `workitem.cancel`，取消时同时过期 pending 审批。

---

## 13. UI

员工页：

- 员工卡片：岗位、状态、当前任务、今日消耗
- 新建员工
- 暂停/恢复
- 任务看板：queued/running/verifying/needs_approval/done/failed
- 任务详情：步骤、工具调用、验证证据、预算
- 审批卡片

原则：

- 过程可见
- 失败可见
- 不能显示“完成了”而没有验证证据

> **阶段 E 实现（2026-12-06）**：桌面端新增“员工”页，含岗位/员工创建、员工卡片
> （岗位/状态/当前任务/今日消耗）、任务看板、任务详情（步骤/工具调用/验证证据/产物/预算）、
> 暂停/恢复；任务运行通过事件与 3 秒轮询刷新。审批卡片留到阶段 F。
>
> **阶段 F 实现（2026-12-07）**：详情页新增审批卡片，可批准/拒绝；任务卡片在
> `failed` 时显示“重试”，`running` / `needs_approval` 时可取消；审批决议通过
> `workforce.changed` 与轮询同步。

---

## 14. 测试

### 14.1 单元

- 状态机非法迁移
- 工具权限拒绝
- 路径逃逸拒绝
- 预算停止
- 审批状态
- 验证失败不能 done

### 14.2 集成

- 创建岗位/员工/任务
- 执行只读工具
- 写文件需审批
- DoD 通过/失败
- 进程崩溃后任务恢复
- 重复领取幂等

### 14.3 验收

- 2 个岗位 × 各 3 个真实任务
- 至少 1 个任务调用本地软件/CLI
- 每个任务有验证证据
- 无未验证“完成”
- 预算/审批可见

> **阶段 F 说明（2026-12-07）**：自动化覆盖了审批、取消、重试、启动恢复与执行循环；
> “2 个岗位 × 各 3 个真实任务”的演示需要已配置模型与本地任务目标，尚未执行，
> 不能记作已验收。当前可复现证据是 `workforce-runtime.test.ts` 的 12 例集成测试与
> `pnpm verify` 全绿。

---

## 15. 实施阶段

| 阶段 | 内容 |
| --- | --- |
| A | 迁移 + role/employee/work_item 表（✅ 2026-12-02：`0006_workforce_core.sql` + 三个 DAO） |
| B | WorkforceService / 状态机（✅ 2026-12-03：`workforce-state.ts` + `workforce-service.ts`，26 例测试；阶段 B 将 WorkItemService 的生命周期方法合并进 WorkforceService，保证领取时员工/任务两条 CAS 在同一事务） |
| C | WorkspaceService / ToolBroker（✅ 2026-12-04：`workspace-service.ts` + `tool-broker.ts`，17+21 例测试；工作区 realpath 隔离、8 个工具、写文件审批回调、命令白名单/超时/输出上限） |
| D | ExecutionLoop + 验证 + 预算（✅ 2026-12-05：`execution-loop.ts` + `verification-service.ts` + `budget-service.ts` + `0007` 五张证据表，27 例新增测试） |
| E | IPC / UI（✅ 2026-12-06：`workforce-planner.ts` + `workforce-runtime.ts` + `workforce-methods.ts` + 桌面“员工”页，5 例运行时测试；`workitem.retry` / `approval.*` / 运行中取消留给 F） |
| F | 审批 + 恢复 + 验收（✅ 2026-12-07：`0008_approval.sql` + `approval-dao.ts` + `approval-service.ts`，运行时审批/取消/重试/启动恢复，7 例新增测试；真实双岗位演示待执行） |

每个阶段完成即 `pnpm verify` + 提交。

---

## 16. 风险

| 风险 | 缓解 |
| --- | --- |
| 工具逃逸 | realpath + 白名单 + 审批 |
| 员工“假装完成” | DoD 机械验证 |
| 预算失控 | ledger + 停止 |
| 进程崩溃丢任务 | 状态持久化 + 恢复 |
| LLM 计划非法 | JSON 校验 + 拒绝执行 |
| 软件调用不稳定 | 只读/CLI 优先，超时/输出上限 |

---

## 17. 结论

M4a 的关键不是“让模型多写代码”，而是：

```text
岗位边界
+ 工作区隔离
+ 工具白名单
+ 机械验证
+ 预算/审批
+ 可恢复状态
```

先完成这个闭环，M4b 才有意义。
