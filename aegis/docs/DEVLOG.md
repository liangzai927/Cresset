# 开发流水账（DEVLOG）

> **这个文件是本项目的"开发记忆"。**
>
> **规矩（由 git pre-commit hook 强制）：**
> 1. **动手改代码之前**：读一遍下面「当前状态快照」+ 最近 3 条记录。
> 2. **改完代码之后**：在顶部追加一条记录（`pnpm devlog:add` 可以帮你填模板）。
> 3. 提交时若改了代码却没更新本文件，**提交会被拒绝**。
>
> 为什么这么做：这个项目跨了很多个会话、很多"接下来做什么"的决定。
> 靠记忆保存上下文必然出错 —— 上一次会话的"临时决定"到了下一次就变成了
> 无从解释的既成事实。把决策与验证写在这里，任何人（包括未来的我、或另一个
> AI/开发者）接手时都能在 5 分钟内恢复到可继续工作的状态。

---

## 当前状态快照

> 这一节是"现在在哪"。每次里程碑变化时更新，不必每次提交都改。

| 项 | 内容 |
| --- | --- |
| 阶段 | **M4a 实现完成**：阶段 A（员工层三表）→ B（WorkforceService / 状态机）→ C（工作区 / 工具代理）→ D（ExecutionLoop / 验证 / 预算）→ E（员工层 IPC / 员工页）→ F（审批 / 恢复 / 重试）全部落地；真实双岗位验收演示待执行，之后进入 M4b |
| 版本 | daemon `0.2.0-r2` ／ 桌面 `0.3.0-r3` |
| 校验 | `pnpm verify` 全绿（562 通过 / 9 跳过，49 个测试文件）；`pnpm verify:desktop` 11/11（2026-12-07，DSH 沙箱下需 `AEGIS_E2E_NO_SANDBOX=1`） |
| 启动 | `pnpm dev`（智能增量构建后启动；打包产物为 `dist/Aegis.app`） |
| 数据目录 | `~/Library/Application Support/Aegis`（含 `desktop.log`） |
| 已实现 | 提醒创建/重复规则/到点投递/补偿/免打扰/历史/托盘/自启/首次向导/崩溃自恢复/启动看门狗/打包（ad-hoc）/备份导出；M4a 员工层三表、状态机、工作区 realpath 隔离、ToolBroker、ExecutionLoop、DoD 验证、预算账本、员工层 IPC 与桌面员工页、持久化审批、启动恢复与失败重试 |
| **未实现** | 系统通知（macOS 拒绝未签名应用，用窗口提醒兜底）、正式签名/公证/DMG、M4b（完整 RAG + 上下文压缩）、M5（团队协作） |
| 已知坑 | 见 README 的 F1–F27 与 C-1–C-11 |

### 接手时先看这三处

1. `README.md` —— 技术事实（F 编号）、约束（C 编号）、当前进度
2. `docs/ADR-R3-01-原生通知接通方案.md` —— 通知为什么这么设计
3. 本文件最近的 3 条记录 —— 上一次到底在干什么、为什么

### 当前的"悬而未决"

- **系统通知需要正式签名**：需 Apple Developer 账号；否则只能用窗口提醒兜底（已实现）
- **R4 打包已落地 ad-hoc `.app`**：`tools/package-app.mjs` 可重复产出 `dist/Aegis.app`；
  正式 Developer ID 签名、公证与 DMG 尚未做
- **产品名**仍是占位的 Aegis（集中在 `packages/product/src/index.ts`）

---

## 记录格式（新增条目照抄这个结构）

```
### YYYY-MM-DD · <一句话主题>
**里程碑**：R2 / R3 / 修复 / 重构
**改了什么**：...
**为什么**：...（决策理由，比"改了什么"更重要）
**验证**：...（跑了什么、结果如何；不要写"应该没问题"）
**踩到的坑**：...（没有就写"无"）
**留给下次**：...（未完成的部分或需要注意的地方）
```

---

## 记录（新的在最上面）

### 2026-12-07 · M4a 阶段 F：审批、启动恢复与失败重试
**里程碑**：M4a（实现完成；真实双岗位验收待执行）
**改了什么**：
- 新增迁移 `packages/storage/migrations/0008_approval.sql`：`approval` 表 + 部分唯一索引
  `uq_approval_pending(work_item_id, action) WHERE status='pending'`，状态
  `pending/approved/rejected/expired`；`checksums.json` 与 `migrations.generated.ts` 已重生成。
- 新增 `packages/storage/src/approval-dao.ts`：`create` 复用 pending、`resolve` 用
  `WHERE status='pending'` 条件更新、`expirePendingForWorkItem`、`listPending`；
  审批只存动作描述，不复制文件正文。
- 新增 `apps/daemon/src/bootstrap/approval-service.ts`：`wait` 先注册 waiter 再二次读库，
  解决“决议早于挂起”的竞态；`resolve` / `expireForWorkItem` 唤醒等待者。
- `WorkforceRuntime`：
  - 写文件前创建审批、`pauseForApproval` 让员工回 idle、等待决议；
  - 批准后 `resumeForApproval` 继续工具调用，拒绝则工具返回 denied、任务落 failed；
  - 运行中取消先落库 `cancelled`，再 `AbortController.abort()` 并过期审批；
  - 失败重试先显式检查状态，再在同一事务清空 work_step/tool_call/verification
    并过期旧审批，预算流水保留、跨尝试累计；
  - 启动恢复把 `running/verifying/needs_approval` 全部收口为 failed 并过期审批，
    避免“进程重启后任务永远卡在运行中”。
- `ExecutionLoop.run(id, signal?)`：在规划前、每步前、工具返回后、验证前检查取消；
  已取消的任务不会被 catch 改写成 failed。
- IPC：`WorkItemDetailView` 带 `approvals`，新增 `workitem.retry`、`approval.list`、
  `approval.resolve`；桌面端任务卡片支持失败重试，详情页可批准/拒绝，运行中/待审批可取消。
- 测试：`workforce-runtime.test.ts` 扩到 12 例，覆盖批准后写文件、拒绝、运行中取消、
  等待中取消、重试清证据、启动恢复、审批早于 wait 的竞态；`workforce-service.test.ts`
  验证 failed 只能走显式 retry。
**为什么**：
- 审批等待只放进程内 Promise，数据库只存状态：执行线程不能跨进程恢复，持久化 waiter
  会制造“看起来能继续、其实没有执行器”的假象；崩溃后统一收口为 failed 更诚实；
- 重试清空旧过程证据但保留预算流水：旧证据属于失败尝试，保留会让详情页把两次尝试混在
  一起；预算必须跨尝试累计，否则重试可以无限绕过上限；
- 取消只保证执行器在步骤边界收敛，不承诺杀死已启动的命令子进程；要强杀需要把
  AbortSignal 接进 `runProcess`，留给后续阶段（当前 UI 明确提示“阶段 F 接执行器中断”）；
- 批准前要求员工仍为 idle：若用户已暂停员工，批准不应把员工强行拉回 running；
- `queueWorkItem` 仍只接受 draft。状态表允许 `failed→queued` 是给显式重试的，若入队
  函数也走同一张表，会让“失败任务直接入队”绕过重试语义；测试抓到了这个真实缺陷。
**验证**：
- `pnpm verify` 全绿：49 个测试文件，562 通过 / 9 跳过；
- `pnpm comments` 通过：152 个源文件、34804 行，注释占比 14.7%；
- `AEGIS_E2E_NO_SANDBOX=1 node tools/verify-desktop.mjs` 11/11 通过；
- 新增 7 个阶段 F 测试，关键断言：批准后 note.txt 内容为 `hello`、拒绝后任务 failed 且
  last_error 可见、取消后执行器收敛为 cancelled、重试后旧证据为 0、启动恢复后三个中断
  任务全部 failed、审批先决议后 wait 立即返回。
**踩到的坑**：
- 状态表把 `failed→queued` 打开后，`queueWorkItem` 也接受了 failed；测试“终态不能回退”
  失败才发现，已给 `queueWorkItem` 加显式 draft 检查，并保留 `retryWorkItem` 单独入口；
- 恢复测试第二次调用建岗位/员工辅助函数时撞了 role.name 唯一约束；改为复用第一个岗位
  再建第二个员工，测试数据更贴近“同一岗位多员工”的真实场景。
**留给下次**：M4a 的“2 个岗位 × 各 3 个真实任务”演示尚未执行，需配置模型与真实任务目标；
不能把自动测试当作该验收。当前取消不杀子进程、审批等待不跨进程、超预算续跑未实现，
这三条边界已写进设计文档与 DEVLOG。

### 2026-12-06 · M4a 阶段 E：员工层 IPC 与员工页
**里程碑**：M4a
**改了什么**：
- 契约 `packages/ipc-contract/src/index.ts`：新增岗位/员工/任务视图、创建/更新入参、
  任务详情（步骤/工具调用/产物/验证/预算）、`workforce.changed` 事件，以及
  `role.*`、`employee.*`、`workitem.*`、`verification.list`、`budget.summary` 方法。
- daemon：
  - `workforce-planner.ts` 把员工/岗位/DoD/可用工具拼成提示词，要求模型只返回
    JSON 计划；解析后强制用任务 DoD 覆盖模型返回值；
  - `workforce-runtime.ts` 装配 WorkforceService / WorkspaceService / ExecutionLoop /
    BudgetService / 五个证据 DAO，提供员工视图、任务详情、预算摘要与异步启动；
  - `workforce-methods.ts` 注册 IPC handler，统一参数校验与领域错误翻译；
  - `run-daemon.ts` 实例化运行时，把 `workforce.changed` 广播给已连接桌面端；
  - `LlmService.completeForPlanning` 走现有脱敏网关、钥匙串与每日额度。
- 桌面端：`api-types.ts`/`preload.ts`/`main.ts` 增加具名通道与类型；renderer 新增
  “员工”页，含岗位与员工创建、员工卡片、任务看板、任务详情（步骤/工具/验证/预算）、
  暂停/恢复、3 秒轮询与事件刷新。
**为什么**：
- 工作区路径必须由员工 id 决定，因此 IPC 层先生成 uuid、创建目录、再把 id 传给 DAO；
  这样不会出现“先落库、后建目录失败”的半初始化员工；
- `workitem.start` 只负责入队并异步启动执行循环，立即返回状态，避免把一个可能跑
  十分钟的任务卡在 RPC 调用里；完成/失败通过事件与轮询回到界面；
- 计划的 `expectedDod` 不接受模型输入，只接受任务自身的 DoD，防止模型用更弱的
  验收标准换 `done`；
- 阶段 E 不实现 `workitem.retry`、`approval.*` 与运行中取消：它们分别依赖阶段 F 的
  重试语义、持久化审批与执行器中断，提前写只会留下半启用入口。
**验证**：
- `pnpm exec tsc -p tsconfig.dev.json --noEmit` 通过；
- `vitest run apps/daemon/src/bootstrap/workforce-runtime.test.ts` 5/5 通过；
- `pnpm verify` 全绿：49 个测试文件，555 通过 / 9 跳过（564）；`pnpm comments`
  150 文件、注释占比 14.6%；
- `AEGIS_E2E_NO_SANDBOX=1 node tools/verify-desktop.mjs` 11/11 通过，截图确认
  “员工”tab 可打开、空态与表单正常渲染。
**踩到的坑**：
- `ipc-contract` 用 zod 4、`contracts` 用 zod 3，直接 `z.array(contractsSchema)` 会报
  `Property '_zod' is missing`；视图 schema 必须在 ipc-contract 内重写；
- `exactOptionalPropertyTypes` 下不能把 `undefined` 显式赋给可选字段，构造 IPC 结果
  与预算对象时要用条件展开；
- DSH 的文件沙箱会让 Chromium 沙箱初始化失败，桌面验证需
  `AEGIS_E2E_NO_SANDBOX=1`；这不是产品启动路径的改动；
- 新增的导出 interface 都被 comments 门禁逐个点名，补中文 JSDoc 而不是加白名单。
**留给下次**：阶段 F 接 `approval` 表与审批回调、运行中取消/重试、进程重启后的
任务恢复，以及 PRD 的 2 岗位 × 3 任务验收；`workitem.retry` 与审批卡片到那时再开。

### 2026-12-05 · M4a 阶段 D：执行循环、DoD 验证与预算
**里程碑**：M4a
**改了什么**：
- 迁移 `packages/storage/migrations/0007_execution_and_evidence.sql`：新增
  `work_step`（seq/kind/status/input/output/started_at/finished_at，seq 唯一）、
  `tool_call`（只存 input_sha256，不存工具原文）、`artifact`（路径 + sha256 + kind）、
  `verification`（command/exit_code/output_sha256/output_excerpt/status）、
  `budget_ledger`（token/cost/duration/tool_call 四类流水）；全部按用户资产/审计证据
  处理，不参与 retention 清理。已用 `node tools/gen-migrations.mjs --force` 重新生成
  `packages/storage/src/migrations.generated.ts`（0007 checksum 前缀 `60437433c891`）。
- 契约 `packages/contracts/src/index.ts` 新增 `WorkStep`、`ToolCall`、`Artifact`、
  `Verification`、`BudgetLedger` 及对应枚举/输入 schema。
- 存储包新增五个 DAO：`work-step-dao.ts`、`tool-call-dao.ts`、`artifact-dao.ts`、
  `verification-dao.ts`、`budget-ledger-dao.ts`，并在 `index.ts` 导出。
  `verification-dao.hasCompletePass()` 的语义是“至少一条记录且全部 passed”；阶段 D
  不做重试，阶段 F 加重试时必须补 attempt 分组，否则旧失败记录会永久阻止完成。
- `apps/daemon/src/bootstrap/command-runner.ts`：从 ToolBroker 抽出固定命令执行器，
  ToolBroker 的 `cmd.run` 与 VerificationService 的 DoD 命令共用同一套
  `shell:false` + 固定 cwd + 最小环境 + 超时/输出上限 SIGKILL 边界。
- `apps/daemon/src/bootstrap/verification-service.ts`：DoD 只接受**已登记命令名**，
  不接受 shell 字符串；逐条执行并落 verification（完整输出 sha256 + 截断摘要）；
  至少一条且全部 `exitCode===0 && !timedOut && !spawnError` 才算通过。
- `apps/daemon/src/bootstrap/budget-service.ts`：任务级限额覆盖员工级，已用量从
  `budget_ledger` SUM；`evaluate` 在 80% 返回 warning、严格 `used > limit` 才超限；
  `assertWithin` 用“当前用量 + 下一步预估”做执行前预检，超限抛 `BudgetExceededError`。
- `apps/daemon/src/bootstrap/workforce-service.ts`：新增 `beginVerification`
  （running→verifying，员工保持 running）、`completeWorkItem`（verifying→done，
  必须有完整通过的验证记录，否则 `MISSING_VERIFICATION`）、`pauseForApproval`
  （running→needs_approval，释放员工，原因写 last_error 供界面展示）。
- `apps/daemon/src/bootstrap/execution-loop.ts`：领取 queued 任务 → 预算预检 →
  写 plan work_step → 调 planner → 校验计划（步骤数 ≤50、工具在 allowedTools、
  expectedDod 不得改写任务 DoD）→ 逐步执行 ToolBroker 并落 work_step/tool_call/
  artifact → 预算复查 → beginVerification → VerificationService → 通过
  `completeWorkItem`，失败 `failWorkItem`，需审批 `pauseForApproval`。
- 测试新增 `execution-dao.test.ts`（7）、`execution-loop.test.ts`（9）、
  `budget-service.test.ts`（5）、`verification-service.test.ts`（6），共 27 例。
**为什么**：
- **DoD 用登记命令名而不是模型给的 shell 字符串**：阶段 D 还没接审批，允许任意
  shell 等于把白名单与参数隔离全部作废；登记名让“验证脚本”由代码/配置决定，
  模型只能选择跑哪条。
- **expectedDod 必须与任务 DoD 完全一致**：否则模型可以把验收标准改成
  `["true"]` 来“通过”；计划里的 DoD 只用于声明意图，不用于替换任务 DoD。
- **工具原文不落库**：`tool_call` 只存参数哈希与安全错误摘要，避免把文件正文、
  命令输出里的凭据写进数据库/日志；完整证据在 artifact/verification 的哈希里。
- **预算从流水 SUM，不在内存累加**：daemon 崩溃重启后账本仍然准确；执行中的
  时长用 `max(已记账, elapsed)` 兜底，避免整段 elapsed 与增量流水重复计算。
- **不重试**：阶段 D 只做一次执行 + 一次验证；重试、审批恢复与崩溃恢复属于阶段 F，
  提前实现会让失败证据与 attempt 语义没有唯一写入方。
- **needs_approval 挂起而不是静默继续**：写文件/非白名单命令等需要审批的动作，
  没有审批回调就停在 needs_approval；阶段 F 接持久化审批后再恢复执行。
**验证**：
- `pnpm exec tsc -p tsconfig.dev.json --noEmit` 通过；
- 阶段 D 四个测试文件 27/27 通过；阶段 B/C 既有测试未回退；
- `pnpm verify` 全绿：48 个测试文件，550 通过 / 9 跳过（559）；
  `pnpm comments` 通过（146 文件，注释占比 15.0%）；Biome 无 error。
**踩到的坑**：
- 同一毫秒写入的 evidence 行，`ORDER BY created_at, id` 会按随机 UUID 排序，
  导致验证记录顺序不稳定；四个证据 DAO 已改为 `ORDER BY ..., rowid ASC`，按插入顺序返回。
- `execution-loop.test.ts` 最初直接对 draft 任务调用 `run()`，被状态机拒绝；
  ExecutionLoop 只接受 queued，入队是阶段 E IPC 的职责，测试 fixture 已显式入队。
- `#onBudgetWarning` 在 `exactOptionalPropertyTypes` 下不能显式赋 `undefined`，
  声明为 `((evaluation) => void) | undefined` 才通过类型检查。
- 异常时若不跟踪 `activeStepId`，work_step 会永久停在 running；现在外层 catch
  会把当前步骤收口为 failed。
**留给下次**：阶段 E 接 IPC/UI（role/employee/workitem/verification/budget 方法），
阶段 F 做持久化审批、失败重试/恢复与 M4a 验收。ExecutionLoop 的 planner 目前是
注入接口，阶段 E/F 需要接真正的 LLM 计划生成，并把计划/工具调用摘要送到界面。

### 2026-12-04 · M4a 阶段 C：工作区隔离与 ToolBroker
**里程碑**：M4a
**改了什么**：
- 新增 `apps/daemon/src/bootstrap/workspace-service.ts`：
  - `pathFor(employeeId)` 只接受字母/数字/下划线/连字符，拒绝路径分隔符；
  - `ensureWorkspace(employeeId)` 以 0700 创建 `<dataDir>/employees/<id>/workspace`，
    员工目录或工作区目录是 symlink、或 realpath 不等于约定路径时拒绝；
  - `resolveWorkspace(workspaceRoot)` 校验根目录必须真实位于 `<dataDir>/employees/` 下；
  - `resolveRead` / `resolveWrite` 先做词法边界检查，再对目标（读取）或父目录与已存在目标
    （写入）做 `realpath`，拒绝 `..`、绝对路径、NUL 与 symlink 逃逸；
  - `readPrefix` 按字节上限读取文件前缀，供工具层截断输出。
- 新增 `apps/daemon/src/bootstrap/tool-broker.ts`：登记 `fs.read` / `fs.list` / `fs.search` /
  `fs.write` / `cmd.run` / `git.status` / `git.diff` / `git.log`；
  - 每次调用依次检查：工具存在 → `allowedTools` 权限（空集合 fail closed）→ Zod 参数
    → 工作区路径 → 写文件审批 → 执行；
  - 文件工具全部经 `WorkspaceService`，`fs.search` 跳过 `.git` / `node_modules` / `.tmp`
    与 symlink，读取上限 1MB/文件；
  - 命令只按调用方提供的白名单执行，`spawn(..., shell:false)`、固定 cwd、最小环境变量
    （PATH/HOME/LANG/LC_ALL/TMPDIR），不接受模型传入任意参数；
  - 默认超时 10 分钟、输出上限 200KB；超时或输出超限立即 SIGKILL，并返回
    `TIMEOUT` / `OUTPUT_LIMIT`；非零退出码返回 `COMMAND_FAILED` 与 stdout/stderr；
  - `fs.write` 通过注入的 `approval` 回调审批；没有回调时返回 `needs_approval`，
    回调拒绝返回 `APPROVAL_DENIED`，绝不默认放行；审批请求只带工作区相对路径；
  - 所有失败返回 `ToolResult`（含 `outcome` / `error.code` / `durationMs`），不向调用方抛错。
- 新增 `apps/daemon/src/bootstrap/workspace-service.test.ts`（17 例）与
  `apps/daemon/src/bootstrap/tool-broker.test.ts`（21 例），覆盖目录创建、员工 id、
  `..`/绝对路径/symlink 逃逸、员工根目录 symlink、写父目录、文本/二进制读取、审批通过/拒绝/缺失、
  命令白名单、超时、输出上限（含目录输出）、非零退出码、参数多余与 Git 固定参数。
**为什么**：
- 阶段 C 只做工作区与工具代理，不建 `tool_call` / `verification` 表、不接执行循环、
  预算与持久化审批；这些分别是阶段 D/F 的职责，提前落表会让状态没有唯一写入方；
- 权限用构造参数 `allowedTools` 注入而不是本阶段新建 `employee_permission` 表：
  阶段 C 还没有员工上下文装配入口，硬造一张没有写入方的表只会留下半启用状态；
  阶段 E 接 IPC 时从岗位默认工具/员工权限解析出该集合；
- 写文件审批只留回调，是因为阶段 F 才有 `approval` 表与持久化决议；阶段 C 若直接
  放行会让“写文件需审批”的安全门在后续阶段之前失效；
- 命令采用“白名单键 + 固定参数”而不是拼接字符串，配合 `shell:false`，从根上消除
  shell 注入；环境变量做最小化，避免把进程里的凭据带给员工命令；
- 写入要求父目录已存在：既避免工具隐式创建目录，也让 `realpath` 在写入前有确定的
  检查对象；需要新建目录的能力留给后续需要时显式增加并走审批。
**验证**：
- `pnpm exec tsc -p tsconfig.dev.json --noEmit` 通过；
- `vitest run apps/daemon/src/bootstrap/workspace-service.test.ts apps/daemon/src/bootstrap/tool-broker.test.ts`
  38/38 通过；
- `pnpm verify` 全绿：44 个测试文件，523 通过 / 9 跳过（532）；`pnpm comments` 通过
  （133 文件，注释占比 15.2%）；Biome 无 error。
**踩到的坑**：
- `resolveWrite` 最初用 `isNotFound(err)` 判断“目标文件尚不存在”，但 `#realpath` 已把
  ENOENT 包装成 `WorkspaceError(NOT_FOUND)`，导致新建文件永远失败；改为判断
  `err instanceof WorkspaceError && err.code === "NOT_FOUND"`；
- macOS 的 `tmpdir()` 返回 `/var/...`，`realpath` 后是 `/private/var/...`，测试里比较
  路径必须用 `realpathSync(dataDir)`，不能直接拼原始临时目录；
- `ensureWorkspace` 若先 `mkdir` 再检查 symlink，会在工作区外留下目录；已改为先
  `lstat` 员工目录、再创建 workspace，测试断言外部没有产生 `workspace`。
**留给下次**：阶段 D 实现 ExecutionLoop、`work_step` / `tool_call` / `verification` /
`budget_ledger` 表与 DoD 验证；调用 ToolBroker 后把 `ToolResult` 落 `tool_call` 并计入预算。
阶段 F 把 `ToolApproval` 回调接到持久化审批；阶段 E 从岗位/员工权限解析 `allowedTools`。
M4a 仍不做容器，realpath 检查存在 TOCTOU 窗口（检查与打开之间 symlink 可被替换），
这是设计稿接受的边界；若未来要更强隔离，需改为 `openat`/沙箱。

### 2026-12-03 · M4a 阶段 B：员工层状态机与 WorkforceService
**里程碑**：M4a
**改了什么**：
- 新增 `apps/daemon/src/bootstrap/workforce-state.ts`：员工与工作项的合法迁移表
  `EMPLOYEE_TRANSITIONS` / `WORK_ITEM_TRANSITIONS`，以及 `canTransitionEmployee` /
  `canTransitionWorkItem`，作为状态语义的唯一真相源；
- 新增 `apps/daemon/src/bootstrap/workforce-service.ts`：岗位/员工/工作项的统一业务入口。
  `WorkforceError` 带稳定 `code`（ROLE_NOT_FOUND / ROLE_NAME_CONFLICT /
  EMPLOYEE_NOT_FOUND / EMPLOYEE_WORKSPACE_CONFLICT / WORK_ITEM_NOT_FOUND /
  INVALID_TRANSITION / EMPLOYEE_BUSY / CONFLICT / INVALID_INPUT）；
  工作项支持 `queueWorkItem` / `startWorkItem` / `cancelWorkItem` / `failWorkItem`，
  员工支持 `pauseEmployee` / `resumeEmployee` / `markEmployeeError` / `recoverEmployee`；
- `startWorkItem` 在同一事务里完成：确认 queued、员工 idle 且无其他 running 任务、
  员工 CAS idle→running、工作项 CAS queued→running 并写 `started_at`；任一步失败整体回滚；
- `WorkItemDao` 新增 `transitionState(id, from, to, patch)`，`EmployeeDao` 新增
  `transitionStatus(id, from, to)`：只在数据库当前状态等于前置状态时写入，
  `changes=0` 返回 null，供服务层按冲突处理；
- 新增 `apps/daemon/src/bootstrap/workforce-service.test.ts`，26 个用例覆盖创建预检、
  入队/领取/取消/失败、非法迁移、脏数据回滚、失败原因边界、员工暂停/恢复/error 与状态表断言；
- 同步更新 `README.md`、`AGENTS.md` 的 M4a 进度与设计文档 §6/§15。
**为什么**：
- 阶段 B 只做业务层与状态机，不建表、不接 IPC/执行循环；阶段 C 起才做工作区、工具代理、
  验证、预算与审批，避免提前实现；
- 阶段 B 把 `WorkItemService` 的生命周期方法并入 `WorkforceService`：领取必须把
  “员工 idle→running”与“任务 queued→running”两条 CAS 放在同一事务，拆成两个服务会
  引入跨服务事务；等阶段 D 的 ExecutionLoop 落地后，若职责继续膨胀再按 §4 拆分；
- 员工 `running` 不能直接 `paused` / `error`：阶段 B 还没有暂停或终止执行中任务的能力，
  先改员工状态会造成“员工已暂停、任务仍 running”；执行器要标记错误，必须先把任务
  落到 `failed`（员工回到 idle），再走 `idle → error`；
- 设计稿的 `needs_approval → rejected` 在契约枚举里没有对应状态，统一进入 `failed`，
  由阶段 F 的审批服务写 `last_error` 与审批证据；
- `done` 不提供公开入口：`verification` 表要到阶段 D 才有，阶段 B 不能提供绕过
  “必须验证通过”的路径；`failed → queued` 的重试也留给阶段 F，避免清空失败证据。
**验证**：`pnpm exec tsc -p tsconfig.dev.json --noEmit` 通过；
`vitest run apps/daemon/src/bootstrap/workforce-service.test.ts` 26/26 通过；
`pnpm verify` 全绿：42 个测试文件，485 通过 / 9 跳过（494）；Biome 无 error。
**踩到的坑**：第一次 `pnpm verify` 在 `lint` 阶段失败，原因是 `employee-dao.ts` 的方法签名
与 `workforce-*.ts` 的换行不符合 Biome 格式（不是逻辑失败）；`biome check --write`
后重跑通过。新增测试文件后，daemon 原有的迁移数量断言不需要再改（阶段 A 已改成读
`MIGRATIONS`），但以后新增迁移仍要留意 `run-daemon.test.ts` 是否还有硬编码。
**留给下次**：阶段 C 实现 WorkspaceService（目录创建、realpath 逃逸校验）与 ToolBroker
（工具白名单、路径隔离、10 分钟超时、200KB 输出上限）；届时决定 `work_item` 的
`started_at` / `finished_at` / `last_error` 是否需要更多写入入口（当前只由
`transitionState` 维护）。

### 2026-12-02 · M4a 阶段 A：员工层三张基础表
**里程碑**：M4a
**改了什么**：
- 新增迁移 `0006_workforce_core.sql`：`role` / `employee` / `work_item` 三表，
  含岗位名唯一、工作区唯一、员工状态与任务状态 CHECK、外键删除行为与看板索引；
- `@aegis/contracts` 新增 `RoleSchema` / `EmployeeSchema` / `WorkItemSchema`、
  `BudgetLimitsSchema`、`EmployeeStatusSchema` / `WorkItemStateSchema` / `WorkItemPrioritySchema`；
  清单与预算 JSON 在 DAO 读出口统一经 Zod 解码；
- 新增 `RoleDao` / `EmployeeDao` / `WorkItemDao`：创建、按 id/名称/工作区查询、
  过滤列表、部分更新；岗位更新自动递增 version；员工状态与任务内容分开更新；
- `rows.ts` 增加 `parseJsonColumn`，JSON 列损坏时错误信息带列名；
- 新增 `packages/storage/src/workforce.test.ts`，20 个用例覆盖默认值、唯一约束、
  外键、CHECK、版本自增、虚拟时钟与列表过滤。
**为什么**：按《M4a详细设计》§15 只落地阶段 A 的数据模型，权限、执行步骤、预算流水、
审批等表留到后续阶段，避免提前实现（开发顺序铁律）。
任务创建固定为 `draft`、员工创建固定为 `idle`：状态迁移留给阶段 B 的
WorkforceService 实现，避免 DAO 与 Service 两份状态真相源。
`work_item` 的 `started_at` / `finished_at` / `last_error` 本阶段只建列，不提供写入路径。
**验证**：`pnpm exec tsc -p tsconfig.dev.json --noEmit` 通过；
`vitest run packages/storage/src/workforce.test.ts` 20/20 通过；
`pnpm verify` 全绿（459 通过 / 9 跳过；其中新增 20 例）。
**踩到的坑**：`workspace_root` 的绝对路径校验不在契约层做（renderer 不应依赖 `node:path`），
阶段 C 的 WorkspaceService 创建目录时统一 realpath 校验；DAO 只用唯一索引兜底。
**留给下次**：阶段 B 实现 WorkforceService 与合法状态迁移；再决定 `work_item` 生命周期
字段的写入 API（避免本阶段提前定义状态语义）。

### 2026-10-26 · M3 缩短验收通过
**里程碑**：M3 → M4a
**改了什么**：
- M3 记录缩短验收通过：2026-10-21 至 2026-10-26 连续 6 天早报；
- 合同邮件命中、营销不命中；引用/Webhook/L2/日历按人工验证通过；
- 记录 7 天观察豁免与保留风险；
- AGENTS 将 M3 标记完成、M4a 解锁。
**为什么**：产品负责人已确认继续开发；M3 闸门关闭，进入 M4a。
**保留风险**：完整 7 天长期运行未观察、面试邮件未复现、真实邮箱误报率未统计。
**验证**：6 个连续 digest（2026-10-21～26）；合同邮件命中、营销未命中；
人工确认引用/Webhook/L2/日历通过；`pnpm verify` 待本次提交后复跑。
**下一步**：M4a 单员工核心设计与实现。

### 2026-10-21 · M3：邮件监测只处理最近 N 天
**里程碑**：M3
**改了什么**：
- EmailMonitor 默认只处理最近 3 天未读邮件；
- 早于窗口的历史未读不提醒、不标记已读；
- config/UI/契约增加 sinceDays；
- 新增日期窗口测试。
**为什么**：启用监测后把 5 月的旧未读邮件翻出来提醒，用户实际只关心新邮件。
**验证**：
- `pnpm verify`：439 通过 / 9 跳过
- 1 分钟前邮件通过；4 天前邮件被跳过
- 打包产物真实启动通过
**下一步**：用户设置 sinceDays=3、轮询 60 秒并重启后重发合同/面试样本。
**仍禁止**：M4a 需等 M3 缩短验收完成。

### 2026-10-21 · 修复 IMAP 测试连接提示“未配置”
**里程碑**：M3 验收支持
**改了什么**：
- 邮件监测的「测试连接」先保存当前表单，再调用 daemon 测试；
- 若密码输入框有值，一并写入钥匙串；
- host/user 为空时给出明确提示，不再让用户看到服务端的“未配置”。
**为什么**：测试接口读的是已保存 config，界面填了但未保存时会误报。
**验证**：`pnpm verify` 438 通过；JS 语法检查通过。
**仍禁止**：M4a 需等 M3 缩短验收完成。

### 2026-10-21 · 文档：IMAP 邮件配置指南
**里程碑**：M3 验收支持
**改了什么**：
- 新增 `docs/M3-EMAIL-SETUP.md`：QQ/163/Gmail/iCloud 参数、授权码、Aegis 配置、样本发送、排错；
- 从 M3-EMAIL、测试套件 README、README 建立链接。
**为什么**：邮件验收卡在 IMAP 配置；需要一份不泄露凭据、可直接照做的文档。
**验证**：文档步骤覆盖测试连接、未读样本、命中/不命中与证据记录。
**仍禁止**：M4a 需等 M3 缩短验收完成。

### 2026-10-21 · M3：修复早报重复调用与模型失败提示
**里程碑**：M3
**改了什么**：
- BriefingService 在调用 LLM 前检查当天 digest 是否已存在；避免每个 30s tick 重复润色；
- LlmService 的问答错误按 ProviderError 分类：超时/鉴权/限流/网络/异常；
- 强化 useLlm 测试：连续调用两次，LLM 只调用一次。
**为什么**：用户配置 2000ms 超时 + 早报 LLM 润色后，问答显示“模型调用失败”；
审计显示 outcome=failed 而不是 blocked，说明不是 L2 拒绝，而是模型链路问题。
早报重复调用还消耗每日预算并可能触发限流。
**验证**：
- `pnpm verify`：438 通过 / 9 跳过
- 打包产物真实启动通过
- 早报第二次调用不再触发 LLM
**留给下次**：确认用户把超时调到 30s 后重试；观察审计中是否还有 failed。
**仍禁止**：M4。

### 2026-10-21 · PRD：M4 拆分为 M4a/M4b
**里程碑**：M4 规划
**改了什么**：
- PRD 升到 v0.9，新增 §5.2.1 M4a/M4b 拆分；
- M4a：员工/岗位/工作区、工具权限、执行/验证、预算/审批、软件调用；沿用 M3 FTS；
- M4b：本地 ONNX、混合检索/重排、引用支持度、缓存、PDF/Git、上下文压缩；
- RAG 设计文档升到 v0.4，目标改为 M4b；
- 用户故事归属与 M5 顺序同步。
**为什么**：完整 RAG + 压缩 + Git/PDF 让 M4 过重；先交付员工核心，再做知识增强。
**验证**：文档一致；未改业务代码；`pnpm verify` 通过（438 测试）。
**下一步**：M3 缩短验收 → M4a → M4b。
**仍禁止**：M4a/M4b 代码提前开始。

### 2026-10-21 · 产品决策：RAG 设计冻结
**里程碑**：M4 设计（不在 M3 实施）
**改了什么**：
- PRD 升到 v0.8，新增 §15.5 RAG 实施决策；
- RAG 详细设计升到 v0.3：
  - M4 实施
  - 本地 ONNX 随包
  - FTS + 向量混合、确定性重排 + 可选 cross-encoder
  - 引用支持度校验、精确缓存、Prompt/KV 前缀缓存
  - M4 摄取加入 Git（HTTPS、浅克隆、token 进钥匙串）
  - 预留 scope/team_id
- M3 缩短验收方案获批，但尚未执行；M4 仍被闸门挡住。
**为什么**：把开放问题定下来，避免实现阶段返工；同时记录 Git 摄取与
引用支持度失败策略。
**验证**：文档一致；`pnpm verify` 通过（438 测试）；未改业务代码。
**下一步**：执行 M3 缩短验收 → Phase 0 spike → 评估集 → 冻结 DDL/API → M4。
**仍禁止**：M4 代码提前开始。

### 2026-10-21 · M3：修复知识库问答召回
**里程碑**：M3
**改了什么**：
- 问答检索先做问句短语清洗（是什么/哪里/多少/如何/包含/满足/存在…），再剔除单字停用词；
- 从“全部词 AND”改为“OR 召回 + 命中覆盖率排序”；
- 至少命中 60% 内容词（单词查询除外），过滤“会/天”等泛词误命中；
- 新增知识库问答召回回归测试。
**为什么**：用户导入 5 份文档后 10 题只答出 4 题；根因不是知识库没内容，
而是问句成分被当成必须出现的词，以及“多/少/在/哪/里”等泛字误匹配。
**验证**：
- `pnpm verify`：438 通过 / 9 跳过
- 测试套件 10 道有依据题全部有命中；2 道无依据题仍拒答
- 回归测试覆盖 API Key/L3/pnpm verify 与无依据问题
**遗留**：单 token 问句（如“Aegis 是什么”）仍可能召回多个文档，后续可加文档级排序；
仍禁止 M4。

### 2026-10-21 · M3：Webhook 测试端口冲突处理
**里程碑**：M3
**改了什么**：
- webhook-server.mjs 捕获 EADDRINUSE，给出占用排查和换端口命令，不再抛未处理异常；
- README 补充端口冲突处理。
**为什么**：8787 可能被其他本地服务占用（本机实测被 headroom 占用），
测试者不该看到 Node 堆栈。
**验证**：
- `PORT=8788 node ...` 启动成功
- `curl POST /ok` 返回 `{"ok":true}` 并打印 payload
**留给下次**：继续执行 2–3 天验收；
仍禁止 M4。

### 2026-10-21 · M3：2–3 天缩短验收套件
**里程碑**：M3
**改了什么**：
- 新增 `testdata/m3-acceptance/`：5 份知识库文档、ICS 冲突日程、3 封邮件样本、本地 Webhook 服务、问题清单、检查表、证据模板；
- 新增 `docs/acceptance/M3-SHORT.md`：2–3 天计划、通过标准、未覆盖风险；
- 明确“缩短验收”不是完整 7 天验收，需产品负责人记录豁免。
**为什么**：直接跳过验收不可接受；把 7 天压缩成 2–3 天可执行的证据收集，
同时保留真实文档问答、L2 阻断、远程投递、邮件样本和 48 小时稳定性。
**验证**：
- 套件文件齐全；`node --check webhook-server.mjs` 通过
- `pnpm verify` 继续通过（437 测试）
**留给下次**：实际执行套件、填写 evidence、决定是否豁免 7 天；
仍禁止 M4。

### 2026-10-21 · M3：知识库支持 Word/RTF
**里程碑**：M3
**改了什么**：
- 新增 file-ingest：md/txt 直读，docx/rtf 用 macOS textutil 转纯文本；
- 知识库文件选择器支持 docx/rtf；
- 不支持的格式明确报错，不再把二进制当 UTF-8 读；
- 新增 4 个摄取测试（含 textutil 生成 docx）。
**为什么**：项目文档经常是 Word；只支持 Markdown/TXT 会把用户挡在门外。
**验证**：
- `pnpm verify`：437 通过 / 9 跳过
- txt/docx 提取成功；pdf 明确拒绝
- 打包产物真实启动通过
**限制**：PDF 仍未支持；textutil 仅 macOS。
**留给下次**：PDF 解析、真实文档问答、M3 验收；
仍禁止 M4。

### 2026-10-20 · M3：早报可选 LLM 润色
**里程碑**：M3
**改了什么**：
- LlmService 增加 summarizeBrief：事实文本经网关，purpose=daily-briefing；
- BriefingService 增加 maybeGenerateAsync：规则版生成后可选 LLM 润色，失败回退；
- config/UI 增加 briefing.useLlm；daemon 改为异步生成并捕获错误；
- 新增 2 个测试（润色采用/审计）。
**为什么**：规则版早报可用但生硬；LLM 润色提升“有信息量”的阅读体验，
同时保持不编造和失败回退。
**验证**：
- `pnpm verify`：433 通过 / 9 跳过
- 模型文本替换 body；purpose=daily-briefing allowed 审计
- 打包产物真实启动通过
**取舍**：默认关闭；数据分级 L2，L1 上限会被网关阻断。
**留给下次**：真实早报阅读验收、7 天观察；
仍禁止 M4。

### 2026-10-20 · M3：天气地区改为自定义下拉
**里程碑**：M3
**改了什么**：
- 原生 `<select multiple>` 改成按钮 + 浮层勾选（30 个城市）；
- 按钮显示已选地区，点击外部/Esc 关闭；
- 保留预设经纬度，用户不再看到坐标。
**为什么**：原生多选列表默认把 8 行全部铺开，交互不像“下拉框”，
和产品预期不符。
**验证**：
- `pnpm verify`：431 通过 / 9 跳过
- Electron CDP：点击设置页→展开天气下拉，菜单可见、30 个复选项、按钮显示“选择地区”
- 打包产物真实启动通过
**留给下次**：真实天气请求、M3 验收；
仍禁止 M4。

### 2026-10-20 · M3：天气改为地区下拉多选
**里程碑**：M3
**改了什么**：
- weather 配置从 latitude/longitude/locationName 改为 locations[]；
- 设置页改成预设地区多选（30 个城市，自带坐标）；
- WeatherService 并发拉取多个地区，单个失败保留旧缓存；
- 早报逐行显示多个地区天气；
- 更新 3 个天气测试。
**为什么**：让用户手填经纬度是错误的交互；地区名+多选才是可用的产品形态。
**验证**：
- `pnpm verify`：431 通过 / 9 跳过
- 两地不同温度解析正确；单地失败不影响另一地
- 打包产物真实启动通过
**兼容性**：旧 weather.latitude/longitude 配置会被忽略，需要在设置页重新选地区。
**留给下次**：真实天气验收、M3 真实验收；
仍禁止 M4。

### 2026-10-20 · M3：天气接入
**里程碑**：M3
**改了什么**：
- 新增 WeatherService：Open-Meteo、30 分钟缓存、8 秒超时、失败保留旧缓存；
- 早报增加“天气（地点）：描述 最低–最高°C”；
- 设置页增加经纬度/地点名；
- 新增 3 个天气测试 + 1 个简报集成测试。
**为什么**：早报最后一个缺失的数据源是天气；Open-Meteo 无需 Key，适合先打通。
**验证**：
- `pnpm verify`：431 通过 / 9 跳过
- Open-Meteo 解析、失败降级、WMO 映射
- 早报包含天气行
- 打包产物真实启动通过
**隐私**：只发送经纬度，不发送提醒/邮件/知识库内容。
**留给下次**：真实天气请求/位置准确度、M3 真实验收、7 天观察；
仍禁止 M4。

### 2026-10-20 · M3：日历会前提醒与冲突
**里程碑**：M3
**改了什么**：
- ICS 事件增加 uid；CalendarReminder 为未来 24h 非全天事件生成 reminder；
- 提前 N 分钟（默认 10），重叠事件写冲突并提升 priority=high；
- dedupe_key=calendar:<uid>:<start>，重复 tick 不重复；
- 设置页增加会前提醒开关/分钟数；
- 新增 2 个测试（冲突/去重）。
**为什么**：US-10 要求会前提醒和冲突告知；早报只有“今天有什么会”不够。
**验证**：
- `pnpm verify`：427 通过 / 9 跳过
- 两个重叠事件 → 2 条 high 通知，正文含对方标题
- 重复调用 → 0 新增
- 打包产物真实启动通过
**限制**：只读 ICS，不能改会议；已开始超过 1 分钟的会议不补发。
**留给下次**：天气、真实邮箱/文档验收、7 天观察；
仍禁止 M4。

### 2026-10-20 · M3：邮件 LLM 语义判断
**里程碑**：M3
**改了什么**：
- LlmService 增加 classifyEmail：只外发发件人+主题，L2 分级，经网关/预算/审计；
- EmailMonitor 增加 useLlm：规则未命中才调用；返回 null 时不标记已读；
- 设置页增加开关；新增 2 个 LlmService 测试。
**为什么**：纯关键词会漏掉“真正需要处理但没写关键词”的邮件；语义判断补上这一层，
同时用 L2 上限和脱敏网关保证不外发正文。
**验证**：
- `pnpm verify`：425 通过 / 9 跳过
- allowed 审计 purpose=email-importance；L1 上限被 blocked 且返回 null
- 打包产物真实启动通过（439MB）
**取舍**：默认关闭；开启会消耗每日额度，且发件人/主题属于 L2。
**留给下次**：真实邮箱样本、天气、日程冲突、7 天验收；
仍禁止 M4。

### 2026-10-20 · M3：IMAP 重要邮件监测（规则版）
**里程碑**：M3
**改了什么**：
- 新增 EmailMonitor：轮询未读邮件 envelope，按发件人/关键词规则筛选；
- 命中生成 kind=monitor / priority=high 通知，dedupe_key=email:uidValidity:uid；
- config 增加 emailMonitor；IMAP 密码进钥匙串；
- 设置页增加 host/port/邮箱/规则/密码/测试连接；
- 新增 3 个规则测试。
**为什么**：M3 的最后一块功能缺口是“重要邮件”；规则版可以先把 IMAP 链路和误报可见性跑通。
**验证**：
- `pnpm verify`：423 通过 / 9 跳过
- 规则：发件人命中、关键词命中、无规则不命中
- 打包：imapflow 不能内联（pino 动态 require），改为 external + 复制依赖闭包；
  `package:verify` 通过（439MB）
**限制**：不读正文/附件，无 LLM 语义判断，只有轮询；真实误报/漏报还未验收。
**留给下次**：真实邮箱样本、IMAP IDLE、M3 报告再次生成；
仍禁止 M4。

### 2026-10-20 · M3：验收证据报告
**里程碑**：M3
**改了什么**：
- 新增 `pnpm m3:report`：汇总外发审计、知识库规模、早报天数、渠道投递、ICS 配置；
- 新增 `docs/acceptance/M3.md`：当前证据、未满足项、验收前动作；
- m3-report.md 加入 .gitignore（本机证据）。
**为什么**：M3 功能面已经很宽，但“连续 7 天早报 / 重要邮件 / 远程投递”必须有可核对证据，
不能靠口头判断。
**验证**：
- `pnpm m3:report` 运行成功；当前明确列出 9 个未满足项
- 报告不含 Key/密码/正文
**结论**：M3 仍未验收；早报 2/7 天、知识库空、远程渠道无成功记录、
重要邮件读取未实现。
**留给下次**：IMAP/邮箱读取、真实文档问答、7 天早报观察；
仍禁止 M4。

### 2026-10-20 · M3：SMTP 邮件渠道
**里程碑**：M3
**改了什么**：
- 新增 EmailNotifier：nodemailer、纯文本邮件、密码从钥匙串异步读取；
- config 增加 notify.email（SMTP host/port/TLS/from/to/user）；
- 桌面/远程/邮件/TTS 同时启用时组成 fanout；
- 设置页增加 SMTP 配置、密码、测试邮件；
- 新增 3 个 EmailNotifier 测试（注入 transport，不发真实邮件）。
**为什么**：M3 要求“离开电脑也能收到”，邮件是最后一种通用远程渠道。
**验证**：
- `pnpm verify`：420 通过 / 9 跳过
- 成功发送、无密码、EAUTH、ETIMEDOUT 分类
- 错误信息不含密码
- 打包产物真实启动通过
**依赖**：新增 nodemailer；构建时打包进 daemon，包体积 431MB。
**注意**：只发通知，不读取收件箱；“重要邮件监测”仍待做。
**留给下次**：IMAP 邮件读取、PDF/Word、M3 验收报告；
仍禁止 M4。

### 2026-10-20 · M3：本地 ICS 日历
**里程碑**：M3
**改了什么**：
- 新增 ICS 解析器：VEVENT/DTSTART/DTEND/SUMMARY、折行、全天、UTC；
- config 增加 calendar.icsPath；
- 每日简报读取今天的日程，失败只加一行可见提示，不阻断简报；
- 设置页增加选择/清除 .ics；
- 新增 3 个解析测试 + 1 个简报集成测试。
**为什么**：早报需要“今天有什么会”，但不应该为了日历先引入 OAuth/CalDAV。
**验证**：
- `pnpm verify`：417 通过 / 9 跳过
- 普通/全天/UTC/折行/坏行解析
- 早报 body 包含“日程：周会”
- 打包产物真实启动通过
**不支持**：RRULE、VALARM、CalDAV、Google OAuth；在文档中明确列出。
**留给下次**：邮件/SMTP、RRULE 展开、PDF/Word；
仍禁止 M4。

### 2026-10-20 · M3：优先级分流配置 UI
**里程碑**：M3
**改了什么**：
- notify.get/set 增加 routingEnabled/routingLow/Normal/High；
- 设置页增加 3×5 的优先级 × 渠道勾选矩阵；
- 保存时与 Webhook/Telegram/Bark/TTS 一起写入；
- notify.set 测试补充 routing 断言。
**为什么**：路由功能只能改 JSON，普通使用路径不通；矩阵比三行 JSON 更直观。
**验证**：
- `pnpm verify`：413 通过 / 9 跳过
- notify.set 保存 routingHigh=[telegram,bark] 后 notify.get 能读回
- 打包产物真实启动通过
**踩到的坑**：通知设置的保存现在是一个整体，任何单个渠道保存都必须带上 routing 字段，
否则会把用户的路由配置清空。
**留给下次**：邮件/SMTP、邮件/日历、PDF/Word；
仍禁止 M4。

### 2026-10-20 · M3：按优先级分流
**里程碑**：M3
**改了什么**：
- 新增 RoutingNotifier：low/normal/high 各自渠道组，组内并行；
- NotifyPayload 增加 priority；调度器投递时传入通知优先级；
- config 增加 notify.routing（enabled/low/normal/high）；
- 未配置级别回退当前全部渠道；CLI 仍是最后兜底；
- 新增 2 个路由测试。
**为什么**：五渠道全量 fanout 会让普通提醒也发 Telegram/Bark/语音，必须能按重要性收敛。
**验证**：
- `pnpm verify`：413 通过 / 9 跳过（含 30 天长跑）
- high 只走 high 组；未配置回退 normal；全空 permanent
- 打包产物真实启动通过
**踩到的坑**：路由组不能包含 CLI，否则 CLI 会被当成普通渠道重复发；CLI 只做最后兜底。
**留给下次**：路由配置 UI、按 kind 分流、邮件/SMTP、邮件/日历；
仍禁止 M4。

### 2026-10-20 · M3：TTS 渠道
**里程碑**：M3
**改了什么**：
- 新增 TtsNotifier：异步 spawn `/usr/bin/say`，超时杀进程，不阻塞 daemon tick；
- config 增加 notify.tts（enabled/voice）；
- TTS 加入 fanout；
- 设置页增加语音开关/voice/测试；
- 新增 3 个 TTS 测试（注入执行器，不真的发声）。
**为什么**：M3 需要“强提醒”渠道；TTS 完全本地，不需要凭据，适合重要提醒。
**验证**：
- `pnpm verify`：411 通过 / 9 跳过
- 标题+正文拼接、超时、非零退出、空内容测试
- 打包产物真实启动通过
**踩到的坑**：TTS 可能朗读很久；必须异步 + 超时，不能 spawnSync 阻塞调度。
**留给下次**：邮件/SMTP、按优先级分流、邮件/日历；
仍禁止 M4。

### 2026-10-20 · M3：Bark 渠道
**里程碑**：M3
**改了什么**：
- 新增 BarkNotifier：Device Key 从钥匙串异步读取，POST /push；
- config 增加 notify.bark（enabled/serverUrl）；
- 桌面/Webhook/Telegram/Bark 同时启用时组成 fanout，CLI 最后兜底；
- 设置页增加 Bark 服务地址/Key/测试；
- Device Key 存钥匙串 key `notify.bark.deviceKey`；
- 新增 3 个 Bark 测试。
**为什么**：Bark 是 iOS 上低门槛的推送渠道，不需要自建 webhook。
**验证**：
- `pnpm verify`：408 通过 / 9 跳过
- 本机 HTTP server 测试：成功、无 Key、5xx/4xx 分类
- 错误信息不含 Device Key
- 打包产物真实启动通过
**踩到的坑**：Bark 的 Device Key 是凭据，必须走钥匙串，不能写进 config.json。
**留给下次**：邮件/TTS、按优先级分流、邮件/日历；
仍禁止 M4。

### 2026-10-20 · M3：Telegram 渠道
**里程碑**：M3
**改了什么**：
- 新增 TelegramNotifier：Bot Token 从钥匙串异步读取，不持久化/不写日志；
- config 增加 notify.telegram（enabled/chatId）；
- 桌面+Webhook+Telegram 同时启用时组成 fanout，CLI 最后兜底；
- 设置页增加 Telegram chat_id/Token/测试；
- Token 存钥匙串 key `notify.telegram.token`；
- 新增 3 个 Telegram 测试。
**为什么**：Webhook 需要自建端点；Telegram 给普通用户一个立即可用的远程渠道。
**验证**：
- `pnpm verify`：405 通过 / 9 跳过
- 本机 HTTP server 测试：成功、无 Token、429/400 分类
- 错误信息不含 Token
- 打包产物真实启动通过
**踩到的坑**：Telegram API 把 Bot Token 放在 URL 里；notifier 的错误信息绝不能回显请求 URL。
**留给下次**：Bark/邮件/TTS、按优先级分流、邮件/日历；
仍禁止 M4。

### 2026-10-20 · M3：Webhook 配置界面
**里程碑**：M3
**改了什么**：
- 契约新增 notify.get/notify.set/notify.testWebhook；
- 设置页通知渠道增加 Webhook 开关、URL、保存、测试；
- 保存时自动维护 channels（启用则加入 webhook，关闭则移除）；
- 新增 notify.get/set RPC 测试。
**为什么**：Webhook 已经能扇出，但只能手改 config.json，普通使用路径不通。
**验证**：
- `pnpm verify`：402 通过 / 9 跳过
- UI 保存后 notify.get 返回 webhookEnabled=true 且 channels 含 webhook
- 测试按钮直接复用 WebhookNotifier.send
**踩到的坑**：notifier 链在 daemon 启动时构建，配置保存不会热替换；界面必须明确提示重启。
**留给下次**：Bark/Telegram/邮件/TTS、按优先级分流、邮件/日历；
仍禁止 M4。

### 2026-10-20 · M3：桌面 + Webhook 扇出
**里程碑**：M3
**改了什么**：
- 新增 `CompositeNotifier`：并行发送多个渠道，任一成功即成功，全失败才报错；
- `buildNotifiers`：桌面 + Webhook 同时启用时组成 fanout，CLI 仍是最后兜底；
- 只启用一个渠道时保持原顺序行为；
- 新增 2 个 CompositeNotifier 测试。
**为什么**：原来 Webhook 只是桌面失败后的兜底，桌面正常时远程永远收不到，
不符合"离开电脑也能收到关键提醒"。
**验证**：
- `pnpm verify`：401 通过 / 9 跳过
- 两个子渠道都被调用；任一成功→success；全 permanent→permanent
- 打包产物真实启动通过
**踩到的坑**：不能把 CLI 也放进 fanout，否则每次提醒都会多一条命令行兜底重复。
**留给下次**：Bark/Telegram/邮件/TTS、按优先级分流、Webhook 配置 UI；
仍禁止 M4。

### 2026-10-20 · M3：修复重启后设置页显示初始化状态
**里程碑**：M3
**改了什么**：
- `switchTab("settings")` 补上 `loadLlm/loadLlmAudit/loadBriefing/loadKnowledge/loadMonitorStatus/loadSkillList`；
- 修正 `getLlmAudit` preload 参数：主进程 handler 接收 number，preload 原来传 `{limit}` 导致审计读取报错。
**为什么**：设置卡片原来只在某些路径加载；重启后模型/知识库/监测器显示 HTML 初始值，
用户会误以为配置丢失（实际 config.json 与钥匙串都还在）。
**验证**：
- `pnpm verify` 396 通过
- 用 Electron CDP 延迟点击设置页验证：provider=deepseek、timeout=2000、daily=200、usage 正确
- 配置仍在 `~/Library/Application Support/Aegis/config.json`，Key 在钥匙串
**踩到的坑**：页签切换的按需加载列表必须覆盖所有设置卡片；新增卡片时容易漏。
**留给下次**：继续外部数据源/渠道。

### 2026-10-20 · M3：本地每日简报
**里程碑**：M3
**改了什么**：
- config 增加 briefing.enabled/time；
- BriefingService：到点生成 `kind=digest`，内容来自今天的 occurrence、待处理数和监测器状态；
- 每个 tick + 启动时检查；dedupe_key=briefing:日期 保证每天一次；
- 设置页增加每日简报开关/时间；
- 新增 3 个测试：未到点、到点幂等、未启用、监测器摘要。
**为什么**：M3 的早报不能一开始就依赖日历/天气；先用已有本地数据做出有信息量的简报，
再接外部数据源。
**验证**：
- `pnpm verify`：399 通过 / 9 跳过
- 到点生成一次；重复调用不再生成；未启用为 0 条
- 打包产物真实启动通过
**踩到的坑**：幂等不能靠内存“今天已生成”，否则 daemon 重启会重复；用通知唯一索引。
**留给下次**：天气/日历/邮件、LLM 简报措辞、Webhook 配置 UI；
仍禁止 M4。

### 2026-10-20 · M3：修复模型连接 Base URL 为空
**里程碑**：M3
**改了什么**：连接按钮先按服务商预设回填 Base URL；`readLlmForm` 在输入框为空时从预设推导。
**为什么**：截图复现"选 OpenAI + 填 Key + 连接"时报 `Base URL 必须以 http:// 或 https:// 开头`，
但 Base URL 输入框对预设服务商是隐藏的；隐藏字段为空时用户无法自行修正。
**验证**：`pnpm verify` 396 通过；连接路径不再依赖隐藏字段的值。
**遗留**：若应用是旧进程，需要重启以加载新 renderer。
**留给下次**：继续简报/渠道。

### 2026-10-20 · M3：连接模型时自动启用
**里程碑**：M3
**改了什么**：用户点「连接并获取模型」时自动把 `llm.enabled` 置为 true。
**为什么**：默认关闭的复选框会让"选服务商 → 填 Key → 连接"这一条主路径直接失败，
与按钮表达的动作意图不一致。
**验证**：`pnpm verify` 396 通过；无逻辑测试变化。
**留给下次**：继续每日简报/渠道 UI。

### 2026-10-20 · M3：简化模型配置
**里程碑**：M3
**改了什么**：
- config.llm 增加 `provider`（openai/deepseek/kimi/glm/custom）；
- 设置页改为：服务商下拉 → API Key →「连接并获取模型」→ 模型下拉；
- Base URL 由预设自动带出，自定义才显示；
- 新增 `llm.models`：OpenAI 兼容 `GET /models` 获取模型列表，去重/上限 200；
- `/models` 不可用时退回内置候选，不阻断聊天测试；
- Provider/LlmService 增加 2 个模型发现测试。
**为什么**：让用户不必理解 Base URL/模型名；先验证连接，再在真实可用模型里切换。
**验证**：
- `pnpm verify`：396 通过 / 9 跳过
- `listModels` 解析去重；连接后 UI 显示模型下拉
**踩到的坑**：部分兼容服务没有 `/models`；聊天成功但模型列表失败时必须降级到预设，
不能把整个连接判定为失败。
**留给下次**：每日简报、邮件/日历、Bark/邮件/TTS、Webhook 配置 UI；
仍禁止 M4。

### 2026-10-20 · M3：Webhook 兜底渠道
**里程碑**：M3
**改了什么**：
- 新增 `WebhookNotifier`：JSON POST、2xx/4xx/5xx 分类、超时、无探测请求；
- config 增加 `notify.webhook`（enabled/url）；
- `buildNotifiers` 在 channels 包含 webhook 时作为最后兜底；
- 新增 3 个本机 HTTP 测试。
**为什么**：离开电脑时，桌面通道全挂后仍需要一个远程提醒出口。
**验证**：
- `pnpm verify`：394 通过 / 9 跳过
- 2xx success；5xx transient；4xx permanent；probe 不发请求
- 错误信息不回显完整 URL
**设计取舍**：当前是**顺序兜底**，不是多端并行推送；若桌面成功，webhook 不发送。
真正的 fanout/按优先级路由需要调度器改造，留到后续。
**留给下次**：Bark/Telegram/邮件/TTS、渠道 UI、每日简报；
仍禁止 M4。

### 2026-10-20 · M3：知识库引用问答与拒答
**里程碑**：M3
**改了什么**：
- KnowledgeBase 增加 `searchForQuestion`：先剔除"是什么/怎么/请"等停用词，避免自然问题零命中；
- LlmService.answer：本地检索 → 无依据/不可外发直接拒答 → 有依据才经网关调用模型；
- 模型必须返回 JSON；引用编号必须来自本地命中，否则拒答；
- L2 命中在 L1 上限下不消耗调用额度；L3 永不外发；
- 设置页增加「问知识库」输入、答案与可点击引用；
- 新增 3 个测试：正常引用回答、无证据不调用 Provider、L2 被拒。
**为什么**：M3 的验收要求"问文档能给出可点击引用"，以及"没有依据必须承认"。
**验证**：
- `pnpm verify`：391 通过 / 9 跳过
- 有依据：答案 + 引用路径/序号；无依据：拒答且 Provider 调用 0
- L2 在 L1 上限：拒答且 Provider 调用 0
**踩到的坑**：
- 直接把完整问句做 FTS AND 会把"是什么"也当关键词，导致明明有文档却零命中；
  问答检索必须先去掉问题停用词。
- 模型返回的引用必须回查本地命中，不能信任模型给的编号。
**留给下次**：每日简报、邮件/日历、PDF/网页摄取、embedding/重排（M4）；
仍禁止 M4。

### 2026-10-20 · M3：本地知识库与中文检索
**里程碑**：M3
**改了什么**：
- 迁移 0005：knowledge_document / knowledge_chunk / FTS5；
- 新增 `@aegis/knowledge`：Markdown/TXT 入库、800 字分块（100 重叠）、
  CJK 逐字 + 拉丁词分词、FTS5 检索、引用偏移、删除清理索引；
- 设置页增加知识库卡片：导入、文档列表、中文检索、点击打开引用来源；
- IPC knowledge.list/import/search/remove；
- 新增 5 个知识库单测 + 1 个 RPC 闭环测试。
**为什么**：M3 的验收要求"把项目文档喂进库后能给出可点击引用"；
先做检索与引用，再让模型基于片段回答并强制拒答无据问题。
**验证**：
- `pnpm verify`：388 通过 / 9 跳过
- 中文"知识库"可命中文档；引用含路径/序/偏移
- 同路径重入库替换旧分块；内容未变幂等；无命中返回空
- 打包产物真实启动通过
**踩到的坑**：
- FTS5 默认分词对中文子串只有 36% 命中（README F3）；必须逐字切分；
- 重入库要先删旧 FTS 行再删 chunk，否则索引会留下孤儿。
**留给下次**：基于检索片段 + 网关的 LLM 问答与强制引用/拒答、PDF/Word、
每日简报；仍禁止 M4。

### 2026-10-20 · M3：规则命中后的 LLM 判断
**里程碑**：M3
**改了什么**：
- Skill 增加可选 `judge`（prompt + canSuppress）；
- `LlmService.judge`：规则命中后才调用模型，可抑制/改写通知；
- MonitorRuntime 接入 judge；模型失败/超预算/非法响应回退规则文案；
- 每日预算按 `skill.judge` 独立计数；
- 新增 3 个测试：模型改写、抑制/非法响应回退、runtime 抑制与异常回退。
**为什么**：FR-D1 的铁律是"规则决定是否触发，LLM 只决定值不值得打断/怎么说"；
这样模型故障不会影响提醒的准时性。
**验证**：
- `pnpm verify`：382 通过 / 9 跳过
- judge 返回 null 时 0 条通知；judge 抛错时仍发规则文案
- 模型 JSON 非法时回退规则文案
**踩到的坑**：judge 必须放在规则命中之后、冷却/入库之前；否则模型会把"没到时间"也当成可判断对象。
**留给下次**：知识库摄取/检索/引用、每日简报、渠道扩展；
仍禁止 M4。

### 2026-10-20 · M3：每日调用上限与审计 UI
**里程碑**：M3
**改了什么**：
- 迁移 0004 增加 `llm_usage(day_key,purpose,calls)`，按 UTC 天计数；
- config 增加 `llm.dailyCallLimit`（默认 200）；
- LlmService 用条件 UPSERT 原子占用额度，超限返回 rate_limit 且不调用 Provider；
- `llm.get` 返回 callsToday/remainingCalls；设置页显示预算；
- 新增 `llm.audit` 与设置页“最近外发审计”列表（只有摘要/哈希）；
- 新增每日上限测试。
**为什么**：没有预算的模型调用在 24/7 运行中可能一夜烧掉额度；审计必须能在应用内查看，
而不是只能查 DB。
**验证**：
- `pnpm verify`：379 通过 / 9 跳过
- 限额=1 时第二次测试返回 rate_limit，Provider 不再调用，审计只有 1 条
- 审计序列化不含 API Key/原文
**踩到的坑**：额度占用必须是原子条件 UPSERT，不能先查再写；否则并发/重试会超发。
**留给下次**：规则+LLM 混合判断、知识库摄取/检索/引用、每日简报；
仍禁止 M4。

### 2026-10-20 · M3：LLM 设置、钥匙串与真实测试连接
**里程碑**：M3
**改了什么**：
- config 增加非敏感 `llm` 设置（enabled/baseUrl/model/timeout/maxOutboundClass）；
- 新增 `LlmService`：
  - API Key 只进钥匙串，视图只返回 hasApiKey/keychainError；
  - 「测试连接」发送固定公开探针，经 RedactingModelGateway 与审计；
  - 审计落 `outbound_audit`，失败/阻断也记录；
- UI 设置页增加模型卡片（保存设置、保存/清除 Key、测试连接）；
- L3 安全修复：即使策略上限写成 L3，L3 仍硬拒绝；配置/契约只允许 L0–L2；
- Provider 通过网关包暴露，daemon 不直接依赖 model-provider；
- 新增 3 个 LlmService 测试 + 1 个 L3 硬拒绝测试。
**为什么**：M3 的第一条可用链路不是“问模型”，而是让用户能安全配置凭据并验证外发路径。
**验证**：
- `pnpm verify`：378 通过 / 9 跳过
- 本机假 Provider 测试：Key 不落审计、L3 不调用 Provider、审计 allowed
- 打包产物真实启动通过
**踩到的坑**：
- 安全边界"只有网关可依赖 model-provider"与 pnpm 传递依赖冲突；解决方案是
  把 provider 打包进 redaction-gateway，并只在网关包暴露构造入口。
- 配置里允许 maxOutboundClass=L3 会让 L3 被放行；已在判定处加硬边界。
**留给下次**：每日调用上限、审计查询 UI、规则+LLM 混合判断、知识库；
仍禁止 M4。

### 2026-10-20 · M3：Provider 抽象与真实脱敏外发
**里程碑**：M3
**改了什么**：
- 新增 `@aegis/model-provider`：
  - Provider 接口、OpenAI 兼容实现、领域错误；
  - 只用内置 fetch，不引入模型 SDK；错误不携带响应体/密钥；
- 扩展脱敏网关：
  - `applyPlaceholders` 返回本地可逆映射；新增 `restorePlaceholders`；
  - 新增 `RedactingModelGateway`：判定 → 脱敏 → Provider → 响应还原 → 审计；
  - L2/L3 被拒时**不调用 Provider**；Provider 失败审计 outcome=failed；
  - 审计只含哈希/类别/错误类别，审计时间可注入；
- 新增 7 个测试：Provider 成功/鉴权/非法响应，网关还原/拒答/失败/还原函数；
- 构建目标 15 个。
**为什么**：M3 的硬前提是"真实外发只能走网关"；先把唯一出口做对，再接设置、知识库与业务判断。
**验证**：
- `pnpm verify`：374 通过 / 9 跳过
- 假 Provider 只看到 `[EMAIL_1]`；响应回本地还原；
- L3 载荷 Provider 调用次数为 0；
- 审计序列化后不含原文。
**踩到的坑**：evaluateOutbound 不能把命中原文暴露到公开 decision；
网关为了还原占位符需要在本地重新跑检测并短暂持有 mapping，但 mapping 绝不进审计/日志。
**留给下次**：Provider 设置/钥匙串、审计落库、LLM 混合判断、知识库摄取/检索；
仍禁止 M4。

### 2026-10-20 · 跳过 M2 人工确认，进入 M3
**里程碑**：M2 → M3
**改了什么**：
- 记录产品负责人明确指示：跳过 M2 的 7 天人工确认验收；
- M2 功能状态标记完成，保留 `pnpm m2:report` 自动证据；
- 闸门更新：R5 继续观察；M3 从 Provider / 脱敏网关开始；M4 仍不得开始。
**为什么**：用户明确要求继续开发；但必须把"跳过人工确认"与"安全门禁通过"区分开，
避免未来误以为 M2 的 7 天稳定性已被证明。
**没有跳过什么**：`pnpm verify`、脱敏网关 fail-closed、L2/L3 拒答、审计不落原文
仍然是 M3 的硬门禁。
**验证**：仅文档/状态变更；`pnpm verify` 与 devlog 结构检查通过。
**留给下次**：M3 Provider 抽象 + 完整脱敏外发路径。

### 2026-10-20 · M2：一键验收场景
**里程碑**：M2（R5 并行观察）
**改了什么**：
- 默认包新增 `large-file-guard`（下载目录 >100MB 提醒），默认包变为 5 个；
- monitor.preset：安装默认 Skills，并补齐 system.host + files.downloads 两个监测器；
- files.downloads 绑定 3 个 Skill（新文件/大文件），一键即可满足"3 个 Skill"验收场景；
- 支持 `~/Downloads` 路径展开；
- 设置页增加「添加验收示例」，重复点击幂等（已存在的监测器跳过）；
- 新增 preset 幂等测试。
**为什么**：M2 验收需要 3 个 Skill 稳定跑 7 天；手工配置容易漏绑定或写错路径，
一键场景把启动成本降到一次点击。
**验证**：
- `pnpm verify`：367 通过 / 9 跳过
- preset 首次 installed=5 / added=2；第二次 installed=0 / added=0 / skipped=2
**踩到的坑**：配置里的 `~/Downloads` 不能直接交给 FileMonitor；必须先展开 home，
再按 dataDir 解析绝对路径。
**留给下次**：运行满 7 天后按 M2.md 人工确认；仍禁止 M3。

### 2026-10-20 · M2：验收证据汇总工具
**里程碑**：M2（R5 并行观察）
**改了什么**：
- 新增 `docs/acceptance/M2.md`：3 个替代任务、7 天窗口与人工判据；
- 新增 `tools/m2-report.mjs` / `pnpm m2:report`：
  - 读取 config.monitors 与 skills/ 文件；
  - 统计 monitor_cooldown 中实际触发过的 Skill；
  - 统计 monitor/failure 通知、monitor 错误日志、heartbeat 覆盖与运行缺口；
  - 输出 docs/acceptance/m2-report.md（本机证据，已忽略）。
**为什么**：用户没有时间手工记 7 天；M2 验收必须能像 R5 一样用自动证据降低负担。
**验证**：
- `pnpm verify`：366 通过 / 9 跳过
- 当前真实数据目录运行 `pnpm m2:report`，正确报告 0 个监测器/0 个触发 Skill，并提示窗口还剩 6 天
**踩到的坑**：报告必须区分"配置了"与"实际触发过"；只看 config 会把从未运行的 Skill 当成已验收。
**留给下次**：用户配置 3 个 Skill 并运行满 7 天后，按 M2.md 人工确认；仍禁止 M3。

### 2026-10-20 · M2：Skill 导出与默认技能包
**里程碑**：M2（R5 并行观察）
**改了什么**：
- skill-store 增加 readSkill；IPC 增加 skill.read；
- 桌面主进程增加原生保存对话框，导出 Skill YAML（源路径由 daemon 校验）；
- 新增内嵌默认技能包（磁盘/下载/网页/RSS 四个），skill.installDefaults 只补缺失、不覆盖用户文件；
- 设置页 Skills 增加「导出」与「安装示例」；
- 新增默认包幂等测试与 RPC 读取/安装测试。
**为什么**：M2 的 Skill 要能带走、能一键起步；只导入不导出会让用户被锁在应用里。
**验证**：
- `pnpm verify`：366 通过 / 9 跳过
- 重复安装默认包 -> installed=0 / skipped=4
- 导出/读取闭环通过
- 打包产物真实启动通过
**踩到的坑**：默认包必须内嵌进 daemon；打包后读不到仓库 examples/ 目录。
**留给下次**：3 个自建 Skill 的 7 天稳定性验收（M2 验收）；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：RSS/Atom 改用 XML 解析器
**里程碑**：M2（R5 并行观察）
**改了什么**：
- WebMonitor 的 RSS/Atom 解析从正则换成 fast-xml-parser；
- 支持 RSS item、Atom entry、link href/alternate、guid/id/title 回退；
- XML 解析失败进入 errors，不再让 scan 抛异常；
- 新增 Atom 与坏 XML 测试（共 7 个 WebMonitor 测试）。
**为什么**：正则在 CDATA、命名空间、属性形式 link 上会漏条目；RSS 是 M2 的主要监测源之一。
**验证**：
- `pnpm verify`：365 通过 / 9 跳过
- 打包后的 monitors dist 直接跑 RSS 新条目检测通过
- 打包产物真实启动通过
**踩到的坑**：XML 解析失败必须由 scan 捕获成 errors；否则一个坏 feed 会打断整个监测循环。
**留给下次**：默认技能包/导出、M2 3 个 Skill 的 7 天验收；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：文件重命名配对
**里程碑**：M2（R5 并行观察）
**改了什么**：
- FileMonitor 先收集消失的旧文件，再处理新文件；同轮指纹相同则发 `file.renamed`；
- 未配对的旧文件才发 `file.deleted`，避免 rename 被拆成删除+新增两条；
- 新增重命名测试（rename 后一条事实、下一轮不重复）。
**为什么**：重命名是文件监测的高频事件；通知里显示"删除+新增"会让用户误以为文件丢了。
**验证**：
- `pnpm verify`：363 通过 / 9 跳过
- rename old→new 只产生一条 file.renamed，from/path 正确
**踩到的坑**：不能先发删除再尝试配对，否则事件已经不可撤回；必须先收集删除候选，
处理新增后再决定。
**留给下次**：完整 RSS/Atom XML、M2 3 个 Skill 的 7 天验收；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：Web CSS 选择器与 JSONPath
**里程碑**：M2（R5 并行观察）
**改了什么**：
- WebMonitor 新增 `selector`（page）与 `jsonPath`（json）：
  - page + CSS selector 只对选中文本做指纹，页面其他区域变化不触发；
  - json 模式取受限 JSONPath（点路径 + 数字下标），字段缺失返回 errors；
  - 选择器无匹配同样返回 errors，不静默监控空内容；
- config/contract/UI 表单同步支持 selector、jsonPath、mode=json；
- 新增 2 个本机 HTTP 测试（CSS 只监控选中块、JSONPath 字段变化/缺失）；
- 新增依赖 node-html-parser（纯 JS，esbuild 打包进 dist，不额外复制运行时）。
**为什么**：只监控整页会被广告/时间戳等噪声淹没；M2 的网页监测必须能锁定一个字段/区块。
**验证**：
- `pnpm verify`：362 通过 / 9 跳过
- 打包后的 monitors dist 直接运行 CSS selector 测试通过
- 打包产物真实启动通过
**踩到的坑**：CSS 选择器无匹配时若按空字符串建基线，会显示"监控成功"但永远不触发；
必须把无匹配作为采集错误暴露。
**留给下次**：完整 RSS/Atom XML、文件重命名配对、M2 7 天验收；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：监测器启停
**里程碑**：M2（R5 并行观察）
**改了什么**：
- MonitorConfig 增加 `enabled`（默认 true）；构建绑定时跳过停用项；
- 新增 monitor.toggle RPC；启用时仍先验证绑定，失败则拒绝保存；
- 设置页合并 status + config：停用/未运行项也显示，可启用/删除；
- 新增 toggle 闭环测试（停用后 status 为空、config.enabled=false、再启用恢复）。
**为什么**：没有启停就只能删除；而删除会丢配置，临时停用是监测器的基本操作。
**验证**：
- `pnpm verify`：360 通过 / 9 跳过
- add → toggle(false) → toggle(true) → remove 闭环通过
**踩到的坑**：不能只渲染运行中的 status，否则停用项会从 UI 消失、无法再启用；
必须把 config 与 status 合并展示。
**留给下次**：CSS 选择器/JSONPath、完整 XML、文件重命名配对、M2 7 天验收；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：监测器连续失败告警
**里程碑**：M2（R5 并行观察）
**改了什么**：
- MonitorRuntime 维护每个实例的连续失败计数；
- 连续 3 次错误生成 `kind=failure` 通知，30 分钟 dedupe bucket 防刷屏；
- 成功一次清零；故障通知本身失败也写日志，不静默；
- 新增 runtime 测试覆盖“阈值前不发、达到阈值发一次、窗口内不重复、窗口后再次发”。
**为什么**：24/7 监测器如果坏了却只写日志，用户永远不会知道；设置页也不一定一直开着。
通知是失败可见性的最后一道保障。
**验证**：
- `pnpm verify`：360 通过 / 9 跳过
- 连续失败 3 次 → 1 条 failure；第 4 次不重复；31 分钟后再次 1 条
**踩到的坑**：不能每次失败都发通知；也不能只在第一次发，否则长期故障会静默。
用"连续 3 次 + 30 分钟窗口"折中。
**留给下次**：监测器启停、CSS 选择器/JSONPath、完整 XML；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：监测器增删与热重载
**里程碑**：M2（R5 并行观察）
**改了什么**：
- 配置 schema 拆出 `MonitorConfigSchema`，contract 新增 monitor.config/add/remove；
- `MonitorRuntime.reload`：停止旧定时器、重建状态、启动新绑定；
- daemon 保存 monitors 后热重载；新增时先构建绑定，未成功绑定则**拒绝落盘**，
  避免"UI 显示已添加但运行时没有"；
- 设置页增加添加监测器表单（files/system/web、Skill 多选）与删除按钮；
- 新增 monitor.add/remove 热重载集成测试。
**为什么**：配置只靠手工编辑无法验收 M2 的可用性；但热更新不能牺牲一致性，
所以先验证绑定再写配置。
**验证**：
- `pnpm verify`：359 通过 / 9 跳过
- RPC add → status → remove 闭环通过
- 未绑定 Skill 的新增被拒绝
**踩到的坑**：如果先 saveConfig 再 buildBindings，失败时会留下一个永远不生效的配置；
顺序必须是 build → validate → save → reload。
**留给下次**：监测器启停、CSS 选择器/JSONPath、完整 XML、连续失败告警；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：监测器手动扫描
**里程碑**：M2（R5 并行观察）
**改了什么**：
- `MonitorRuntime.scanById`：按 id 立即扫描一次，不存在返回 null；
- 契约新增 `monitor.scan`，桌面 API 增加 `scanMonitor`；
- 设置页每个监测器增加「立即扫描」按钮，结果回写 hint 并刷新状态；
- 新增 runtime 与 RPC 测试断言（未知 id 不伪造成功）。
**为什么**：调试监测器/验证 Skill 时不能干等 30–300 秒；手动扫描也是"监测器状态"最自然的操作。
**验证**：
- `pnpm verify`：358 通过 / 9 跳过
- `monitor.scan` 对未知 id 返回 found=false
**踩到的坑**：手动扫描必须复用定时扫描的同一条路径（含冷却/权限/错误落账），
不能另写一条"只采不发"的捷径，否则两种路径会分叉。
**留给下次**：监测器增删/启停（配置 UI）、CSS/JSONPath、完整 XML；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：Skill 导入与管理界面
**里程碑**：M2（R5 并行观察）
**改了什么**：
- 新增 `skill-store`：数据目录 `skills/` 的安全文件名校验、YAML 校验、原子写入、删除、列表；
- 新增 IPC `skill.list` / `skill.import` / `skill.delete`；
- 桌面主进程增加原生文件选择器，读取 YAML 后交 daemon 校验/落盘；
- 设置页新增 Skills 卡片：导入、删除、刷新；坏文件显示校验错误；
- 新增 5 个 store 单测 + 1 个 RPC 集成测试。
**为什么**：M2 的 Skill 不能只靠手工复制文件；导入必须经过契约校验，坏 YAML 不能进入运行时。
**验证**：
- `pnpm verify`：358 通过 / 9 跳过
- RPC 导入→列表→删除闭环通过
- 本机数据目录预置 Skill，设置页可渲染（截图验证）
**踩到的坑**：
- 导入前必须校验再落盘；只写临时文件再 rename，避免半截 YAML；
- 文件名必须拒绝 `../` 与绝对路径，不能只依赖 UI 的选择器；
- 坏文件不能从列表消失，必须 valid=false + error 让用户能处理。
**留给下次**：监测器管理 UI（增删/启停/手动扫描）、CSS/JSONPath、完整 XML；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：Web / RSS 监测
**里程碑**：M2（R5 并行观察）
**改了什么**：
- 新增 `WebMonitor`：
  - page 模式：标题 + 可见文本规范化后 sha256，内容真正变化才产生事实；
  - rss 模式：解析 RSS `<item>` / Atom `<entry>` 的 guid/id/title/link，仅新条目产生事实；
  - HTTP 失败/读取失败进入 errors；首次扫描只建基线；
  - 超时 10s、响应体上限 2MB，避免大页面拖垮 daemon；
- config.monitors 新增 `kind:"web"`（url/mode/interval/skills），绑定 `network.read` 权限；
- MonitorStatus kind 增加 web，设置页标记「网页」；
- 新增 page-change / rss-change 两个 Skill 示例；
- 新增 3 个 WebMonitor 测试（本机 HTTP server，不访问外网）。
**为什么**：FR-B3 是 M2 的核心监测源；先做可靠的变化检测与失败可见，再考虑完整 CSS/JSONPath/XML。
**验证**：
- `pnpm verify`：352 通过 / 9 跳过
- 页面内容变化、RSS 新条目、HTTP 500 三种路径均通过测试
- 本机临时 HTTP server，测试可离线重复
**踩到的坑**：RSS/Atom 不能假设 item 一定有 `<guid>`；按 guid → id → link → title 回退，避免漏条目。
**留给下次**：完整 XML 解析、CSS 选择器/JSONPath、Skill 管理/导入界面；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：监测器状态可见
**里程碑**：M2（R5 并行观察）
**改了什么**：
- `MonitorRuntime` 记录每个实例的 kind/interval/skills/上次扫描/facts/通知/错误/是否扫描中；
- 契约新增 `monitor.status`，桌面 API 增加 `getMonitorStatus`；
- 设置页新增「监测器」卡片：状态列表 + 刷新；无配置时直接指向 `docs/M2-MONITORS.md`；
- 失败信息在卡片中可见，不再只写 daemon 日志。
**为什么**：监测器是无人值守能力，用户必须能判断"它到底有没有在扫描、上次有没有报错"；
只靠日志不符合"失败必须可见"。
**验证**：
- `pnpm verify`：349 通过 / 9 跳过
- Metric runtime 测试断言 status 的 lastScanAt/lastFacts/lastNotified/error
- 设置页监测器卡片按配置渲染（空配置显示引导）
**踩到的坑**：状态只能在扫描 finally 中落账，否则异常路径会永远显示"扫描中"。
**留给下次**：Web/RSS 监测、Skill 管理/导入界面、监测器启停与手动触发；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：Monitor 运行时 + Skill→通知端到端
**里程碑**：M2（R5 并行观察）
**改了什么**：
- `config.json` 新增 `monitors`（files/system），每个实例可绑定多个 YAML Skill；
- 新增 `MonitorRuntime`：定时扫描、权限复核、规则评估、冷却、生成 `kind=monitor` 通知；
- 新增 `monitor_cooldown` 表，冷却跨重启保留；
- `notification.kind` 增加 `monitor`；迁移 0003 重建 notification 表并保留 delivery_attempt；
- 迁移器在重建表期间关闭外键，结束后恢复；
- 新增 2 个测试：MonitorRuntime 冷却、0003 升级保留旧通知/投递尝试；
- 新增 [M2-MONITORS.md](M2-MONITORS.md) 配置说明。
**为什么**：M2 不能只有孤立的 Monitor/Skill；必须证明"文件/系统事实真的能触发通知"。
**验证**：
- `pnpm verify`：349 通过 / 9 跳过；14 个构建目标
- 临时 dataDir 配置 `system.test` + 磁盘 Skill，启动 daemon 后数据库出现
  `kind=monitor` 的「磁盘空间不足」通知，日志有 `monitor.bound/notified`
- 迁移测试确认旧 notification 与 delivery_attempt 均保留
**踩到的坑**：
- SQLite 不能直接改 CHECK 约束，必须重建 notification；重建期间外键必须关闭，
  否则 delivery_attempt 会被级联删除；
- 冷却不能只靠通知 dedupe_key，否则同一 Skill 永久只响一次；需要 cooldown 表 + 时间窗。
**留给下次**：Web/RSS 监测、Skill 管理/监测器状态 UI、文件重命名配对、失败通知；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：系统健康实时显示
**里程碑**：M2（R5 并行观察）
**改了什么**：
- daemon 契约新增 `monitor.system`，把 SystemMonitor 事实转成 UI 可直接展示的 View；
- 桌面 API/preload 增加 `getSystemHealth`；主进程通过 daemon RPC 读取；
- 设置页增加「系统健康」卡片，展示 CPU/load、内存、磁盘、uptime、采集时间，可手动刷新；
- 顶栏增加常驻健康小标（CPU load + 内存可用），**每 5 秒自动刷新**，所有页签可见；
- 轮询静默失败不打断用户，手动刷新才显示"采集中…"；旧值保留。
**为什么**：CLI 的 `monitor system` 不够"在 app 里实时看到"；M2 的系统健康需要成为界面的一部分。
**验证**：
- `pnpm verify`：347 通过 / 9 跳过
- 设置页截图确认顶栏小标与完整系统健康卡片
- `monitor.system` RPC 集成测试
**踩到的坑**：轮询不能和手动刷新并发打爆 IPC；用 `healthInFlight` 守卫，静默失败保留旧值。
**留给下次**：阈值/滞回与 Skill 告警接线；Web/RSS；Monitor 调度与 Skill 管理界面；仍禁止 M3。

### 2026-10-20 · M2：SystemMonitor + 系统指标 dry-run
**里程碑**：M2（R5 并行观察）
**改了什么**：
- `@aegis/monitors` 新增 `SystemMonitor`：
  - 采集 load1/5/15、CPU 核数、内存/磁盘总量与剩余百分比、uptime；
  - 采集器可注入，单测不依赖本机状态；
  - 采集失败进入 `errors`，不伪造 0 值；
- CLI 新增 `aegis monitor system`，打印当前系统指标；
- 磁盘示例 Skill 对齐为 `system.host` / `disk_free_percent` / `disk_free_gb`。
**为什么**：M2 的 FR-B4 需要 CPU/内存/磁盘/网络等系统健康监测；先把可测试的采集层与 dry-run
做出来，再接调度与通知。
**验证**：
- `pnpm verify`：346 通过 / 9 跳过；20 个测试文件
- `aegis monitor system` 输出 CPU/内存/磁盘/uptime
- `aegis skill check` 能校验对齐后的磁盘 Skill
**踩到的坑**：磁盘 free 不能只看 bsize/blocks，要用 bavail 才是普通用户可用空间。
**留给下次**：SystemMonitor 的网络/进程/端口/阈值滞回；Web/RSS；Monitor 调度与 Skill→通知；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：Monitor 接口 + FileMonitor + dry-run
**里程碑**：M2（R5 并行观察）
**改了什么**：
- 新增 `@aegis/monitors`：
  - 统一 `Monitor` 接口（id/permission/scan → facts + errors）；
  - `FileMonitor` 轮询式实现：基线、稳定期、sha256 内容指纹、超大文件降级、
    glob/ignore、新增/修改/删除、采集错误可见；
  - `emitInitial` 供 dry-run 列出当前匹配文件；
- CLI 新增 `aegis monitor scan <目录> [--glob ...] [--ignore ...]`，不发通知、不启动 daemon；
- 新增 5 个 FileMonitor 单测；仓库共 344 测试。
**为什么**：M2 的监测器先做"可观察、可 dry-run"的第一条竖切，避免直接接调度后
把基线文件全部当新增而刷屏。Monitor 接口确定后，Web/RSS/System 可按同一形状追加。
**验证**：
- `pnpm verify`：344 通过 / 9 跳过；14 个构建目标
- `aegis monitor scan` 在临时目录正确只列出 `*.txt`
- 打包产物内 CLI 也能运行；
**踩到的坑**：
- 首次扫描必须只建基线；否则启动即把所有历史文件当新增；
- 稳定期要按"首次观察到内容不变"计时，不能直接拿 mtime；
- `.git`/`node_modules` 默认不进入，避免每次扫描数千对象。
**留给下次**：监测器调度/持久化、Web/RSS/System、Skill 与事实的端到端连接、冷却/去重；
仍禁止 M3 的 LLM/知识库。

### 2026-10-20 · M2：Skill YAML 契约 / 加载 / 规则引擎 + CLI
**里程碑**：M2（R5 并行观察；产品负责人 2026-10-20 明确授权）
**改了什么**：
- 新增 `@aegis/skills`：
  - Zod 严格 Schema：name/version/description/permissions/params/cooldown/trigger/action；
  - 触发支持 `threshold` 与 `change`，动作 M2 只允许 `notify`；
  - 模板只允许 `{{params.x}}` / `{{monitor.x}}`，不执行任意代码；
  - 纯规则引擎 `evaluateSkill`，阈值/字符串比较，缺字段抛错不静默；
  - YAML 加载器，返回结构化 `SkillLoadError`。
- CLI 新增 `aegis skill check <file.yaml>`，导入前可校验权限/字段/动作。
- `yaml` 标为构建 external，打包时复制到 `Resources/node_modules/yaml`。
- 新增 10 个 skills 单测；仓库共 339 测试。
**为什么**：M2 的第一块地基是"Skill 是人类可读 YAML + 严格契约 + 纯规则引擎"；
先把契约和失败可见性做对，再接监测器与通知投递，避免把错误格式带进运行时。
**验证**：
- `pnpm verify`：339 通过 / 9 跳过，13 个构建目标；
- `aegis skill check packages/skills/examples/disk-space-guard.yaml`：通过；
- 打包产物内的 CLI 也能加载 yaml 并校验示例。
**踩到的坑**：yaml 是 CJS，直接内联进 ESM 产物会报 `Dynamic require of "process"`；
必须 external + 打包时复制运行时依赖。
**留给下次**：监测器接口与 File/Web/RSS/System 监测、Skill 管理界面、去重/冷却；
仍禁止 M3 的 LLM 与知识库。

### 2026-10-20 · R5：验收证据自动汇总
**里程碑**：R5（M1 验收）
**改了什么**：
- 新增 `tools/r5-report.mjs` 与 `pnpm r5:report`：
  - 从 `~/Library/Application Support/Aegis/aegis.db` 读取 heartbeat、notification、
    delivery_attempt、run_gap、run_log；
  - 生成 `docs/acceptance/r5-report.md`（gitignore），列出覆盖率、缺口、失败与日志错误；
  - 按 R5 开始日期计算第几天，不再把"还没到的天数"算成缺失。
- R5 文档改为"默认不用手工填表"；只有报告出现异常时才补一行说明。
**为什么**：用户没有时间每天做验证。验收需要的是"应用真的在用"而不是"每天填表"；
daemon 已经在记录这些证据，汇总成报告即可。
**验证**：
- `pnpm r5:report`：R5 第 1/14 天，heartbeat 覆盖 1/1 天，缺口 0，日志错误 0
- `pnpm acceptance --full` 之前已全绿（329 测试 + 桌面 11/11 + 打包）
**踩到的坑**：报告里"缺失天数"必须按已过去的天数算，否则刚开始就会报 13 天缺失。
**留给下次**：R5 的 14 天是日历门槛，不是人工工作量；只修 M1 缺陷，通过后才开 M2。

### 2026-10-20 · R5：M1 14 天验收启动与自动化门禁
**里程碑**：R5（M1 验收）
**改了什么**：
- 新增 `tools/acceptance.mjs` 与 `pnpm acceptance`：
  - 默认跑 `pnpm verify`；
  - `--desktop` / `--package` / `--full` 追加真实 Electron 与打包产物验证；
  - 报告写 `docs/acceptance/last-run.json`（gitignore，不入库）。
- 新增 `docs/acceptance/R5.md`：时间窗 2026-10-20 至 2026-11-02、每日记录表、
  手工验收清单与结束判据。
- 单仓库门禁继续位于 `verify` 第一步。
**为什么**：R4 的可离线代码已完成；R5 不能靠"感觉能用"，需要每天一条可查记录。
自动化门禁负责证明代码没坏，14 天真实使用负责证明它真的没漏提醒。
**验证**：
- `pnpm acceptance`：`pnpm verify` 全绿（329 测试）
- `docs/acceptance/last-run.json` 生成且被 gitignore
**踩到的坑**：验收运行器不能替代真实使用；`--full` 里的桌面验证需要
`AEGIS_E2E_NO_SANDBOX=1`（DSH/CI 外层沙箱）。
**留给下次**：每天记录 R5；只修 M1 缺陷；14 天通过后才开 M2。

### 2026-10-20 · R4/M1：运行缺口自监控（system_gap）
**里程碑**：R4/M1
**改了什么**：
- 启动时在写本次 heartbeat 之前读取上一条 heartbeat；间隔超过
  `max(15 分钟, heartbeat.intervalS × gapWarnMultiplier)` 就写入 `run_gap`；
- 同时创建一条 `system_gap` 通知（high 优先级，可穿透 DND），
  `dedupe_key = system-gap:<gapStart>:<gapEnd>`，同一缺口只发一次；
- 根据启动时钟跳变判定 cause（wall_jumped → clock_jump，其余 → sleep）；
- 新增集成测试：两次启动相隔 5 小时，断言 run_gap 与 system_gap 通知。
**为什么**：NFR-R5 要求"中断超时后恢复即主动告知我在 X–Y 期间没运行"；
此前 run_gap 表只有建表、从未写入，用户无法知道漏掉了什么。
**验证**：
- `pnpm verify`：329 通过 / 9 跳过
- 缺口测试断言 run_gap.cause=sleep、notified=1、通知处于 pending
**踩到的坑**：检测必须放在写本次 heartbeat 之前；否则比较对象会变成刚写的自己。
**留给下次**：R4 正式签名/公证（需 Apple 账号）→ R5 14 天验收 → M2；M2 不能提前。

### 2026-10-20 · R4/M1：设置页补齐开机自启与通知权限引导
**里程碑**：R4/M1
**改了什么**：
- 设置页新增「启动」卡片：读取 `getOnboarding().autostartEnabled`，开关调用已有
  `setAutostart`（安装/卸载 LaunchAgent），失败时回滚并展示原因；
- 通知渠道卡片新增「打开系统通知设置」：主进程按 macOS 版本依次尝试
  `Notifications-Settings.extension` 与旧 preference pane；
- API/preload 增加 `openNotificationSettings`（固定 URL，不接受 renderer 输入）。
**为什么**：M1 设置页要求开机自启开关与通知权限引导；此前只能在首次向导里设置自启，
系统通知被拒时也没有可操作的入口。
**验证**：
- `pnpm verify`：328 通过 / 9 跳过
- 设置页截图/DOM 检查确认启动卡片与通知设置按钮渲染
- 自启仍走原 `packages/platform/autostart` 的已有测试
**踩到的坑**：macOS 通知设置的 URL 在新旧系统不同，不能只写一个入口；两个都失败时要回退到文字指引。
**留给下次**：R4 正式签名/公证（需 Apple 账号）→ R5 14 天验收 → M2；M2 不能提前。

### 2026-10-20 · R4/M1：提醒编辑（全字段）
**里程碑**：R4/M1
**改了什么**：
- 契约新增 `task.get` / `task.update`；`TaskEditView` 回填完整输入（时间、repeat、catchup、DND 覆盖）；
- 编辑时间/重复时，先抑制该任务仍在 pending 的通知、删除旧的未来 pending 实例，
  再更新 recurrence —— 避免新旧两套计划同时物化；
- 设置页/提醒列表新增「编辑」按钮；对话框改用日期 + 时间选择器，支持自定义 RRULE 和任务级 DND 覆盖；
- 新增集成测试：更新时间后旧未来实例被删除，任务 id 与历史保留。
**为什么**：PRD M1 的最小界面包含"新建/编辑"；此前只能删除重建，会丢任务 id 和已触发历史。
**验证**：
- `pnpm verify`：328 通过 / 9 跳过
- RPC 测试覆盖 `task.get` 回填与 `task.update` 清理旧未来实例
- 对话框字段与列表按钮已通过类型检查/语法检查
**踩到的坑**：
- 只改标题时不能清任务实例；只有 recurrence/首次时间变化才走清理路径；
- 旧 future occurrence 删除前必须先把关联的 pending notification 置为 suppressed，
  否则 outbox 仍会按旧时间投递；
- 编辑不修改 until/count，保留原任务的截止条件。
**留给下次**：R4 正式签名/公证（需 Apple 账号）→ R5 14 天验收 → M2；M2 不能提前。

### 2026-10-20 · R4/M1：免打扰设置（持久化 + 设置页 UI）
**里程碑**：R4/M1
**改了什么**：
- 契约新增 `dnd.set`；抽出 `DndWindowSchema`/`DndSettingsSchema`，`dnd.get` 复用同一 schema；
- daemon 方法上下文注入 `updateDnd`：先原子写 `config.json`（0600），再替换 scheduler 的 DND；
- `Scheduler.setDndSettings` 运行时生效；
- 设置页新增免打扰卡片：启用开关、多时段（星期按钮 + 起止时间）、添加/删除/保存；
- 新增 daemon 集成测试：`dnd.set` 持久化到 config 并立即反映到 `dnd.get`。
**为什么**：M1 的 FR-A7 要求免打扰；此前只有启动时读配置和 `dnd.get`，用户无法在界面里设置。
**验证**：
- `pnpm verify`：327 通过 / 9 跳过
- 设置页截图确认免打扰卡片、启用开关与空时段提示正常
- 配置写入权限测试为 0600
**踩到的坑**：
- `config.ts` 原本已有一个简单 `saveConfig`，直接追加会重复定义；改为单一的原子写实现。
- 修改 DND 只影响之后到点的派发；已经被旧时段推迟的通知不会被自动提前（避免一次性放出历史通知）。
**留给下次**：R4 正式签名/公证（需 Apple 账号）→ R5 14 天验收 → M2；M2 不能提前。

### 2026-10-20 · repo：移除嵌套 .git 并加单仓库门禁
**里程碑**：R4（仓库/流程）
**改了什么**：
- 备份旧嵌套仓库：`/Users/liuwenliang/lwl/Cresset-aegis-nested-git-20261020.tar.gz`（799K）；
- 移除 `/Users/liuwenliang/lwl/Cresset/aegis/.git`（旧仓库无 remote，最后一次提交 4537053）；
- 新增 `tools/check-single-repo.mjs`：扫描根仓库，发现嵌套 `.git` 即失败；
- `pnpm verify` 前置 `repo:check`；根 `pre-commit` 也先跑它；
- `install-hooks.mjs` 改为通过 `git rev-parse --show-toplevel` 安装到根 `.git`，
  不再假设 `aegis/.git` 存在。
**为什么**：VS Code 把旧 `aegis/.git` 识别成第二个仓库，长期显示 42 个"未提交"；
旧 daemon 还会从旧 checkout 占住同一 UDS。根仓库是唯一真相源，必须机械阻止嵌套仓库。
**验证**：
- `pnpm repo:check`：通过；
- `pnpm hooks:install`：已安装到 `/Users/liuwenliang/lwl/Cresset/.git/hooks/`；
- 根仓库 status clean，远端 `31958d3`。
**踩到的坑**：嵌套仓库没有 remote，提交它只会生成孤岛历史；先备份、再删元数据，代码不动。
**留给下次**：R4 正式签名/公证（需 Apple 账号）→ R5 14 天验收 → M2。

### 2026-10-19 · docs：校准工作区路径与技能教训
**里程碑**：R4（文档/流程）
**改了什么**：
- `AGENTS.md`、`README.md`、`aegis-git-workflow` 的路径改为
  git 根 `/Users/liuwenliang/lwl/Cresset` + 代码子目录 `aegis/`；
- `AGENTS.md` 增加 C-12，README 增加 F10：旧 checkout 的 daemon 会占用同一 UDS；
- `aegis-task-workflow` 增加工作区迁移检查；`aegis-ipc-contracts` 增加"先查既有契约"；
  `aegis-testing-standards` 增加"两端 undefined 假通过"；`aegis-code-review` 增加外部实例检查；
- 明确 `aegis/.git` 是旧嵌套仓库，根仓库才是唯一真相源。
**为什么**：今天真实踩到旧路径 `/Users/liuwenliang/lwl/ai/aegis` 的 daemon 占着 socket，
新进程被误认为已在运行，界面长期连旧代码；同时 `backup.export` 证明"契约已存在、
不要另造方法"。把这两类教训固化进技能，避免下个会话重踩。
**验证**：`pnpm devlog:check`；文档路径检查无残留旧路径。
**留给下次**：R4 正式签名/公证（需 Apple 账号）→ R5 14 天验收 → M2；不要提前写 M2。

### 2026-10-19 · R4：设置页导出备份
**里程碑**：R4
**改了什么**：
- 实现契约里已有的 `backup.export` RPC：
  - daemon 启动时注入 `paths`/`daemonVersion`；
  - 结果扩展为 `{ path, files, totalBytes }`（原契约只有 path）。
- 桌面主进程：原生目录选择框选父目录，自动生成
  `Aegis-backup-YYYYMMDD-HHmmss` 子目录；renderer 不能传任意路径（安全边界）。
- 设置页「数据」增加「导出备份…」按钮与结果提示；失败走可见 banner。
- 新增 1 个 daemon RPC 集成测试（`backup.export` 生成 aegis.db + manifest.json）。
**为什么**：CLI 已有备份能力，但普通用户不该被要求开终端；备份是 M1 数据可迁移承诺的一部分。
**验证**：
- `pnpm verify`：326 通过 / 9 跳过
- 设置页截图确认按钮、路径与说明渲染正常
- RPC 测试确认快照包含数据库与 manifest
**踩到的坑**：契约原本就定义了 `backup.export`，不要另造 `backup.create`；直接实现既有契约，
但结果需要补 files/totalBytes 才能给 UI 摘要。
**留给下次**：正式签名/公证/DMG（需 Apple 账号）；然后 R5 14 天验收；M2 不能提前。

### 2026-10-19 · R4 修复：稍后提醒期间任务从列表消失
**里程碑**：R4
**症状**：点「稍后提醒」后，任务从提醒列表消失，用户以为 snooze 被清除。
**根因**：snooze 是新建一条 pending notification，不修改任务的 recurrence；
`task.list` 只按 `scheduler.nextFireAt(task)` 过滤，一次性任务本身已经没有下一次，
于是被当成"已结束"隐藏。
**改了什么**：
- `NotificationDao.earliestPendingForTask(taskId)`：查该任务最早的 pending/delivering
  `reminder` 通知时刻（join occurrence）。
- `toTaskView`：`nextFireAt` 取 recurrence 与 pending snooze 的较早者；
  这样 snooze 期间列表显示下一次会响的时间。
- `task.list` 改为先构造 view 再按 `nextFireAt` 过滤。
- 扩展 snooze 集成测试：请求 snooze 后任务仍在 `task.list` 中，且 `nextFireAt ≈ now+5min`。
**为什么**：用户需要看到"它待会还会再响"；否则会误以为操作失败并重复创建提醒。
**验证**：`pnpm verify` 325 通过 / 9 跳过；另有 snooze 定时投递单测。
**留给下次**：snooze 通知真正投递后，pending 查询消失；此时由提醒卡片接管，
若用户继续 snooze 会重新出现。无需在列表里保留"已结束"状态。

### 2026-10-19 · R4：完成一次性提醒后从列表移除
**里程碑**：R4
**症状**：点「完成」后，一次性提醒仍以"已结束 / 已触发 1 次"留在提醒列表里。
**改了什么**：
- `task.complete`：一次性任务（`rrule === null`）完成时 `softDelete` 任务；
  重复提醒只结束当前实例，任务保留。
- `task.list`：默认/今天视图过滤 `nextFireAt === null` 的任务；显式 `filter: "all"`
  仍可查看已结束任务（CLI/诊断），通知历史不受影响。
- 新增 1 个集成测试：一次性完成从列表移除，重复提醒保留。
**为什么**：提醒列表是"现在还要我关注的事"；已结束的一次性任务没有下一次，
留着只会变成噪音。软删除保留任务行，历史通知仍可查。
**验证**：`pnpm verify` 325 通过 / 9 跳过；另有 snooze 定时投递单测。
**踩到的坑**：旧的一次性任务已经 `delivered`，`markCompleted` 返回 false；
完成逻辑不能只看这个布尔值，必须判断任务是否是 one-time 并主动软删除。
**留给下次**：如果将来要"显示已结束"开关，走 `filter: "all"`；不要恢复默认列表噪音。

### 2026-10-19 · R4 修复：旧工作区 daemon 占着数据目录，提醒按钮失效
**里程碑**：R4
**症状**：提醒卡片只有「知道了」，但数据库里 `notification.occurrence_id` 明明存在；
`channel.notified` 日志显示 `hasOccurrence:false`。
**根因**：旧路径 `/Users/liuwenliang/lwl/ai/aegis` 启动的 daemon（pid 44481）一直持有
`~/Library/Application Support/Aegis/daemon.sock`。新路径的 daemon 启动失败/被忽略，
界面实际连的是旧进程；旧进程发来的通知 payload 没有 `occurrenceId`。
**改了什么**：
- `DaemonSupervisor` 读取已有握手时比较 `daemonEntry`：
  - 与当前入口不一致 → 记录 `supervisor.foreign_daemon`，先 SIGTERM、必要时 SIGKILL 旧进程，
    清理它的握手，再拉起当前入口；
  - 旧版握手没有 `daemonEntry` → 无法判断，仍兼容采纳。
- 新增 1 个 supervisor 测试（20 个）。
**为什么**：旧进程占着 socket 时，新 daemon 启动失败会被 supervisor 当成"已有实例"采纳；
界面和日志都看似正常，实际跑的是旧代码。只靠版本号/pid 无法发现工作区路径迁移。
**验证**：
- `pnpm verify`：323 通过 / 9 跳过
- 手工确认旧进程 44481 停掉后，新 daemon 从 `.../Cresset/aegis/apps/daemon/dist/main.js`
  启动并接管 socket；手头完整链路测试中卡片出现「5 / 稍后提醒 / 完成」
**踩到的坑**：改工作区路径后，旧 daemon 不会自己退出；它占着 socket，新 daemon
即使启动也拿不到锁。`ps` 在 DSH 沙箱里不可用，用 `lsof -U | grep daemon.sock` 定位到旧 pid。
**留给下次**：迁移工作区或换构建目录时，先完全退出旧 daemon；启动日志里
`supervisor.foreign_daemon` 是这类问题的第一现场。

### 2026-10-19 · M1 UI 优化：提醒完成/稍后、快捷键与托盘
**里程碑**：R4/M1（界面与交互）
**改了什么**：
- 通知 payload 透传 `occurrenceId`（scheduler → DesktopChannelSender → Electron → renderer）；
  提醒卡片在带 occurrence 时提供两个出口：
  - 「完成」：结束当前这条（一次性不再出现；重复提醒只结束本次）
  - 「稍后提醒」：默认 5 分钟，可填 1–1440 分钟；从**现在**起算
- 修复 `task.snooze` 的时间基准：原来用 `occurrence.scheduledAt + N`，
  延迟投递的提醒可能立刻再次到期；改为 `scheduler.now() + N`
- 顶部增加 28px 窗口拖动区（覆盖交通灯留白），顶栏保持可拖动、按钮 no-drag
- `⌘W` 隐藏窗口（daemon 继续跑）；`⌘Q` 两段式完全退出：
  第一次提示、3 秒内第二次才停 daemon 并退出；托盘菜单同步
- 托盘图标从圆点换成铃铛，并在图标解码失败时写 `main.tray_icon_empty` 日志
- 新增 toast 与 `aegis:quit-armed` 事件；preload/API 白名单增加
  `completeOccurrence` / `snoozeOccurrence` / `onQuitArmed`
- 测试：occurrenceId 透传（scheduler + platform）、task.snooze 从当前时刻起算
**为什么**：提醒弹出来只有「知道了」等于只能关掉，用户无法表达"这件事完成了"
还是"等会儿再说"。系统通知可用性不稳定，窗口卡片必须承担这个交互；
快捷键与菜单栏图标是桌面常驻工具的基本手感。
**验证**：
- `pnpm verify`：322 通过 / 9 跳过
- `pnpm verify:desktop`：11/11
- 手动截图确认卡片包含「5 分钟后 / 稍后提醒 / 完成」三个控件
- 完整链路验证：临时数据目录直接插入带 occurrence 的通知，daemon 真实投递后
  卡片出现两个按钮；`channel.notified` 日志增加 `hasOccurrence`，用于识别旧 daemon
- 单测：snooze 在 occurrence 原定时刻为一小时前时，新通知仍约等于 now+5min
**踩到的坑**：
- 原通知 payload 只有 title/body，界面拿不到 occurrenceId，无法调用完成/稍后
- `alert-stack` 原 top=34 会盖住顶栏与状态，改为 122（位于页签下方）
- `markCompleted` 只接受 pending/claimed/unknown；已投递的提醒点"完成"返回 false，
  但卡片仍应消失（对一次性提醒本来就不会再响）
- 系统原生通知目前**不带动作按钮**；动作按钮在应用内卡片层。
  若正式签名后系统通知可用、用户只看到原生横幅，需要后续补 macOS actions
**留给下次**：
- 原生通知 actions / 点击通知打开窗口并显示操作卡片
- `⌘Q`/`⌘W`/托盘图标需要真机键盘与菜单栏截图验收
- R5 14 天验收 → M2

### 2026-10-19 · R4：数据备份导出（一致性快照 + manifest）
**里程碑**：R4
**改了什么**：
- 新增 `apps/daemon/src/bootstrap/backup.ts`：
  - `VACUUM INTO` 生成 SQLite 一致性快照（源库在 WAL 下打开也可用）；
  - 导出 `config.json` / `ui-onboarded.json` / `blobs/`；
  - `manifest.json` 记录格式版本、时间、daemon 版本与每个文件的 sha256；
  - 先写临时目录、校验通过后 `rename`；目录 0700、文件 0600；
  - 明确排除 `handshake.json` / `channel.json` / `daemon.lock` / 日志 / `-wal` / `-shm`；
  - 拒绝 blobs 中的符号链接（避免恢复端读到备份目录外）。
- CLI 新增 `aegis backup --out <目录> [--data-dir <目录>]`；`isCliInvocation`/help 同步。
- 新增 5 个测试。
**为什么**：M1 要求配置与数据可备份。直接拷贝 `aegis.db` 在 WAL 下可能拿到不一致的
中间状态；备份包含个人数据，必须收紧权限；运行期 token/日志不属于数据，不能带出去。
**验证**：
- `pnpm verify`：320 通过 / 9 跳过
- 单测：WAL 源库快照仍能读出已提交数据、权限 0700/0600、运行期文件被排除、
  目标已存在拒绝、源库缺失、blobs 符号链接拒绝
- CLI 端到端：`--check` 初始化 → `backup --out` → 产物 `aegis.db` + `manifest.json`，
  daemon 版本 `0.2.0-r2`
**踩到的坑**：
- `VACUUM INTO` 的路径是 SQL 字面量，单引号必须转义；
- 符号链接原样复制会让备份"看起来有文件"但实际指向目录外，直接拒绝；
- 目标已存在时不覆盖，避免把上一份备份重命名覆盖。
**留给下次**：
- 恢复/导入属于 M8；压缩或加密备份暂不做；
- 界面上的"导出备份"按钮（IPC）尚未接；
- R5 14 天验收 → M2。

### 2026-10-19 · R4 修复：尊重 daemon 的 0 退出，避免与 stop/launchd 抢重启
**里程碑**：R4
**改了什么**：
- `DaemonSupervisor` 退出处理区分退出码：
  - code=0 且存在**其他**存活握手 → 采纳现有实例，不重启；
  - code=0 且无存活实例 → 置为 stopped，不自动拉起；
  - 非 0/被信号杀死 → 沿用既有退避重启。
- 新增 2 个测试：0 退出无实例、0 退出但已有实例。
**为什么**：旧逻辑把任何 exit 都当崩溃。执行 `aegis stop` 时 daemon 以 0 退出，
监督者 2 秒后又把它拉起来，导致"停不掉"；launchd 先启动实例时，
桌面监督者也会和 launchd 互相抢着重启。
**验证**：
- `pnpm verify`：315 通过 / 9 跳过
- 单测：0 退出无实例 → 10 秒内不再拉起；0 退出有存活实例 →
  `running` 且 `spawnedByUs=false`，不产生重启定时器
**踩到的坑**：只看"退出码非 0 才是崩溃"不够；0 也可能来自"已有实例"，
必须结合握手里的 pid 与存活探测判断。
**留给下次**：R4 剩余项（备份导出）；R5 14 天验收；之后 M2。

### 2026-10-19 · 撤销 M3 提前实现，固化开发顺序铁律
**里程碑**：工程流程
**改了什么**：
- 撤销 `3cf2cb4`（`model-provider` + `ModelGateway` + 占位符还原），基线回到 `5c77556`
- `AGENTS.md` 增加「开发顺序铁律（最高优先级）」：严格按
  M0 → M1（R0–R5）→ M2 → M3 → M4；禁止提前实现后续里程碑
- `aegis-task-workflow` 技能增加 §0 开发顺序门禁；明确 M1 期间不做
  LLM 调用、脱敏网关实现（只留接口）、监测器、员工层
- 生产路径恢复为 `FailClosedGateway`，没有任何模型外发
**为什么**：上一轮把 M3 的网关实现提前做了，跳过了 M2，违反 PRD §5.2 与
技术选型 §11「M1 期间只留接口」。当时用「未接线、不真实调用」解释，
但风险低不等于顺序对；必须把规则写死，避免下个会话再用「前置」当理由。
**验证**：
- `pnpm verify`：313 通过 / 9 跳过（撤销后基线）
- `git revert` 无冲突；`model-provider`、`ModelGateway`、占位符相关文件全部删除
- 当前闸门：R4（M1 系统集成）收尾 → R5 14 天验收 → 之后才是 M2
**踩到的坑**：把「代码没接线」当成顺序正确的理由；半启用状态仍是提前实现。
**留给下次**：按顺序先做 R4 剩余项，再做 R5，最后 M2；M3 的 Provider/网关
等 M2 完成后再重新实现，不得提前恢复。

### 2026-10-19 · 自恢复补口：启动卡死由看门狗终止重试
**里程碑**：R4
**改了什么**：
- `DaemonSupervisor` 新增启动看门狗：子进程拉起后 `startupTimeoutMs`（默认 30 秒）
  仍无握手 → 先复查握手，确认卡死才 SIGKILL；exit 后复用既有退避重启
- 看门狗绑定具体 child：旧进程的定时器不会误杀新进程；成功握手 / exit / dispose 都会取消
- `SupervisedChild` 增加 `kill()`；`ensureRunning` 的超时提示说明"仍无握手会自动终止重试"
- 新增 4 个单测：卡死终止并重启、迟到握手不误杀、dispose 取消、timeout 参数校验
**为什么**：此前只有"进程退出"会触发重启。进程活着但卡死时没有 exit 事件，
界面会永远停在"不可用"，24/7 承诺已经破了。启动看门狗补上这条失败路径。
**验证**：
- `pnpm verify`：313 通过 / 9 跳过
- 单测：5 秒看门狗未收到握手 → SIGKILL 并排下一次重启；
  看门狗到点前收到握手 → 转 running 且不杀进程；
  dispose 后 10 秒不再杀；`startupTimeoutMs=0` 被拒绝
- 既有崩溃重启、桌面端、打包产物验证保持通过
**踩到的坑**：
- 看门狗不能在超时后直接 kill：daemon 可能只是慢一步；必须先复查握手，
  否则会周期性误杀正常启动的进程
- 定时器必须绑定 child，否则"旧进程的看门狗"会杀掉刚拉起的新进程
- `ensureRunning` 的超时只是 UI 等待上限（8 秒），不能等同启动上限（30 秒）
**留给下次**：
- 若用户在看门狗触发前退出应用，卡死的 daemon 仍会留在后台；
  下次启动会因单实例锁无法拉起。是否在启动时检测"活锁但无握手"并接管，
  需要和 launchd 协调一起设计
- 打包后的开机自启真机验证、正式签名/公证

### 2026-10-19 · R4 打包：可双击的 Aegis.app（ad-hoc）
**里程碑**：R4
**改了什么**：
- 新增 `tools/package-app.mjs`：构建 → ditto Electron.app → 改 Info.plist →
  复制 app/daemon/工作区包/随附 Node → ad-hoc 签名 → 真实启动自检
- 产物布局：`Resources/{app,daemon,node/bin/node,node_modules/@aegis/*}`
- `resolveNodeExecPath()` 支持 `Resources/node/bin/node`，打包态优先于系统 Node；
  `main.ts` 两处传入 `process.resourcesPath`，开机自启的 plist 也改用包内运行时
- 握手文件新增 `daemonVersion` / `nodeExecPath` / `daemonEntry`：
  修掉界面"服务版本"一直为 null 的问题，也让打包验证能证明 daemon 用的是包内运行时
- `package.json` 增加 `package` / `package:verify`；新增 3 个路径解析测试
**为什么**：R4 的"装上就不管"需要一个不依赖开发目录的 `.app`。
手写打包而不是引入 electron-builder，是因为当前只需要 macOS，
且 `@aegis/*` external 的产物规则已经稳定；
随附 Node 是为了避免用户机器 Node 版本漂移（ADR-01）。
ad-hoc 签名先保证本机可启动；正式分发仍需要 Developer ID + 公证。
**验证**：
- `pnpm verify`：309 通过 / 9 跳过
- `AEGIS_E2E_NO_SANDBOX=1 pnpm package:verify`：
  组装 423MB、`codesign --verify --deep --strict` 通过、
  真实启动截图 24505 字节、daemon `0.2.0-r2`、
  握手证明使用 `Resources/node/bin/node` 与 `Resources/daemon/main.js`
- 随附 Node `v24.17.0` 复制后直接执行 `-v` 校验
**踩到的坑**：
- 改 Info.plist/Resources 会让 Electron 原有签名失效，必须 `codesign --force --deep` 重签
- 复制 Electron.app 必须用 `ditto`：Frameworks 里的符号链接用 cpSync 不可靠
- 最初想用 `ps` 证明用了随附 Node，外层沙箱直接 EPERM；
  改为 daemon 在握手文件里自报 `nodeExecPath`/`daemonEntry`，更可靠也更有诊断价值
- Electron 的 `default_app.asar` 必须删掉，避免"到底加载了哪个 app"的歧义
- 打包自检仍需 `AEGIS_E2E_NO_SANDBOX=1`（外层沙箱）；正常 `open Aegis.app` 不需要
**留给下次**：
- 正式 Developer ID 签名 + 公证 + DMG；系统通知要等正式签名后才会恢复
- 应用图标仍是 Electron 默认；当前 `.app` 只含 arm64（跟随开发机），Intel/通用包未做
- 打包后的开机自启尚未在真机验证（plist 会指向包内 Node/daemon，应加一项自检）
- launchd KeepAlive 与监督者双重重启的协调（打包阶段更明显）

### 2026-10-19 · R4 崩溃自恢复：退避封顶且永不放弃
**里程碑**：R4
**改了什么**：
- 新增 `apps/desktop/src/restart-policy.ts`：重启退避抽成纯状态机；
  2 秒起、8 秒封顶（留在 NFR-R2 的 10 秒内），稳定运行 60 秒后重置失败计数
- 重构 `DaemonSupervisor`：改用注入的 `Clock`；删除"三次后永久停止重启"；
  连续失败仍按上限重试；spawn 同步抛错与异步 error 都进入重启流程；
  `dispose()` 取消待触发的重启定时器
- `apps/desktop` 增加 `@aegis/clock` 依赖，同步依赖方向门禁
- 新增 20 个单测（`restart-policy.test.ts` / `supervisor.test.ts`）
- `verify:desktop` 增加第 11 项：真 SIGKILL daemon，断言 10 秒内出现新 pid
**为什么**：旧实现连续三次异常退出后永久停止自动重启，而且失败计数从不重置。
对 24/7 产品来说，"放弃重启"等于静默死亡 —— 用户不会一直盯着界面，
发现时可能已经漏掉几天提醒。退避与计数只应决定"多久试一次"，
不能决定"是否继续试"；稳定运行后重置，则避免几个月内偶发三次崩溃被误判为死循环。
**验证**：
- `pnpm verify` 全绿：306 通过 / 9 跳过（新增 20 个用例）
- `AEGIS_E2E_NO_SANDBOX=1 pnpm verify:desktop` 11/11；
  真 SIGKILL 后 pid `50417 → 50478`，耗时 2122ms（< 10 秒）
- 单测覆盖：2/4/8/8 秒序列、连续失败 100 次仍重试、稳定 60 秒后重置、
  `dispose()` 后不再拉起、已有 daemon 复用、半截握手文件
**踩到的坑**：
- 本会话外层有 DSH 文件沙箱：Chromium 沙箱初始化失败，且写不了
  `~/Library/Application Support`。`verify-desktop` 增加 `AEGIS_E2E_NO_SANDBOX=1`
  开关，只有显式设置时才加 `--no-sandbox` 与临时 `--user-data-dir`（默认路径不变）
- 重装依赖后 Electron 二进制不会自动补下载；沙箱又禁止写 `~/Library/Caches`，
  需用 `electron_config_cache=/tmp/... node node_modules/electron/install.js`
- 环境预置了 `ELECTRON_RUN_AS_NODE=1`，启动 Electron 前必须清掉（老坑）
**留给下次**：
- R4 剩余：打包分发与签名（系统通知也依赖正式签名）
- daemon 活着但一直不写握手（卡死）目前只报 `unavailable`，没有重启；
  需先定"启动多久算卡死"，再决定是否 kill
- launchd `KeepAlive` 与监督者可能同时尝试拉起；打包阶段要统一，
  避免两个拉起者互相抢锁、把"抢锁失败"误判成崩溃循环

### 2026-10-19 · 建立开发流水账与强制机制
**里程碑**：工程机制
**改了什么**：
- 新增 `docs/DEVLOG.md`：开发流水账（当前状态快照 + 按时间倒序的记录）
- 新增 `tools/devlog.mjs`：`devlog` 查看 / `devlog:add` 插入模板 / `devlog:check` 校验
- 新增 `tools/pre-commit-hook.mjs`：改了代码却没更新流水账 → 拒绝提交
- `tools/install-hooks.mjs` 改为安装两个 hook（commit-msg + pre-commit）
- `pnpm verify` 增加 `devlog:check`
- `AGENTS.md` 增加"第 0 条：先读流水账、改完写流水账"
- `aegis-task-workflow` 技能的标准流程加入第 ⓪ 步与第 ⑤ 步
- 回填了 R0–R3 共 11 条历史记录（依据真实提交历史与 README 的 F/C 编号）
**为什么**：这个项目跨多个会话推进，最大的风险不是写不出代码，而是**失忆** ——
上一次的临时决定，下一次就变成无从解释的既成事实。靠"记得写文档"必然失败，
所以把它做成机械强制：flow 是「读快照 → 干活 → 写记录 → 提交」，
少一步就提交不了。记录格式刻意要求写"为什么"和"验证"，因为这两项最容易丢。
**验证**：
- 临时仓库验证四种场景：改代码不改流水账 → 拒绝；改代码+更新 → 通过；
  只改文档 → 通过；`AEGIS_SKIP_DEVLOG=1` → 跳过并提示
- 真实仓库验证：`git commit` 确实被拦截并给出可照抄的解决步骤
- `tools/devlog.mjs check` 通过（11 条记录，字段齐全）
**踩到的坑**：`devlog --last 8` 把选项当成了子命令（已改为"首参是选项则按 show 处理"）
**留给下次**：模板里"里程碑/改了什么/为什么/验证"四个字段是硬性要求，
新增字段时记得同步更新 `tools/devlog.mjs` 的 `REQUIRED_FIELDS`

### 2026-10-19 · 系统通知被 macOS 拒绝，改用前台强提醒兜底
**里程碑**：R3 修复
**改了什么**：
- 新增 `apps/desktop/src/attention.ts`：分层提醒（系统通知 → 前台强提醒）
- 系统通知必须收到 `show` 事件才算成功，加 `failed` 与超时兜底
- 启动时用静音探测通知判断真实可用性，结果写入状态接口
- 界面如实展示"系统通知不可用（改用窗口提醒）"及原因
- 修复：通道把分层结果整个对象塞进 `outcome`，导致写库时报
  `cannot be bound to SQLite parameter`
- 修复：退出时窗口已销毁仍调 `webContents.send`，抛 `Object has been destroyed`
  并弹主进程崩溃对话框
- Electron 未捕获异常改为"记录 + 界面提示 + 继续运行"，不再弹模态框
**为什么**：用户报告"发送成功但收不到"。系统日志证明 macOS 拒绝未签名应用投递：
`Entitlement 'com.apple.private.usernotifications.bundle-identifiers' required`。
更严重的是我们一直在**谎报成功** —— `Notification.show()` 失败时不抛异常，
只看"没报错"就返回 success。这是最坏的失败：看起来在工作。
**验证**：`pnpm verify` 295 测试全绿；`pnpm verify:desktop` 10/10；
真实触发提醒后截图确认窗口提醒可见（含"系统通知不可用"说明）。
**踩到的坑**：见 README F25–F27（通知不抛异常、窗口销毁后发送崩溃、默认崩框行为）
**留给下次**：正式解决需要 Apple Developer 签名（R4）。代码已就绪 —— 探测到可用会自动切回系统通知。

### 2026-10-19 · 修复"daemon 尚未就绪"，并让问题可排查
**里程碑**：修复
**改了什么**：
- `ensureClient` 从"读不到握手就抛错"改为最多等 10s 并重试，超时给出带原因的错误
- 界面新增 `daemonReady`：未就绪时禁用需要后端的按钮，显示"后台服务启动中…"
- 初始化顺序调整：先建监督者（立刻能报 starting）再建窗口
- 完整日志写入 `<dataDir>/desktop.log`，终端同时显示 warn/error
- 新增 `AEGIS_E2E_SMOKE` 冒烟动作：冷启动 150ms 后立刻调 testNotify
**为什么**：用户点"测试通知"报"daemon 尚未就绪"。daemon 冷启动要几百毫秒，
而向导第 2 步恰好邀请用户立刻点按钮。另有两个帮凶：失败后永不重试、
`run-desktop` 只转发 error 日志导致无从排查。
**验证**：冷启动 150ms 点击 → `SMOKE_NOTIFY_OK`；`verify:desktop` 增至 10 项
**踩到的坑**：我的 E2E 等待 25 秒才检查，完美避开了冷启动窗口 —— 测试通过但漏掉真实路径
**留给下次**：无

### 2026-10-19 · 一条命令启动，并根除产物污染 src
**里程碑**：工程改进
**改了什么**：
- `tools/dev.mjs`：智能增量构建后启动，`pnpm dev` / `pnpm start` 均可
- 修正 `pnpm start` 指向不存在的 `main.cjs`
- 根因修复：声明生成不再把依赖 `paths` 映射到源码（导致 `.d.ts` 写进 src）
- `TARGETS` 加拓扑排序（原先 scheduler 排在 storage 之前，顺序是错的）
- 桌面壳改用包级子路径导出 `@aegis/daemon/ipc-client`
**为什么**：原本要两步（build + run），忘构建的症状是"界面开着但代码是旧的"，最难察觉。
顺带查清了困扰多轮的问题：**每次构建都会往 src 写 20+ 个 `.d.ts`** —— 之前三次都是手工删掉，
直到它开始破坏"产物是否过期"的判断才被迫正视。
**验证**：src 下 0 个产物；快路径 4.5s 进界面；`pnpm verify` 全绿
**踩到的坑**：见 README F22 / F23。**教训：反复出现的"小脏东西"通常是设计缺陷的症状，不是卫生问题。**
**留给下次**：无

### 2026-10-19 · 首次启动向导与开机自启
**里程碑**：R3
**改了什么**：
- `packages/platform/src/autostart.ts`：macOS LaunchAgent（RunAtLoad + KeepAlive）
- 3 步向导：欢迎（时区说明）→ 通知自检 → 自启 + 「不需要配置模型」
- 完成标记写在数据目录而非 Electron userData
**为什么**：自启的是 **daemon** 而不是界面 —— 用户登录后静默在后台工作，
不弹窗口。完成标记放在数据目录，是为了"重装界面或用 CLI 起过服务都不重复弹向导"。
**验证**：真实安装 → plist 生成 → 探测已启用 → 卸载清理，全链路通过
**踩到的坑**：`AEGIS_CAPTURE_TAB` 用"加载后点击"切换页签不可靠，改为 URL query 决定初始页签
**留给下次**：Windows/Linux 自启（M8）

### 2026-10-19 · R3 桌面外壳：可本地打开使用
**里程碑**：R3
**改了什么**：
- `apps/desktop`：Electron 主进程 + preload（白名单桥）+ renderer（无框架）
- `packages/platform/src/desktop-channel.ts`：daemon 反向调用 Electron 弹通知
- 三块界面（提醒/历史/设置）、托盘常驻、截图回归模式
- `tools/verify-desktop.mjs`：9 项真实启动验证
**为什么**：daemon 是长期居民，UI 是随时可关的观察窗 —— 关闭窗口不退出 daemon。
通知方向必须是 daemon → Electron（决策与呈现分离），详见 ADR-R3-01。
**验证**：`os_notification:success`（此前一直是 permanent_error → cli_fallback）
**踩到的坑**：见 README F18–F21（`ELECTRON_RUN_AS_NODE` 强制 Node 模式、
`electron` 包不能被打包、sandbox 下 preload 必须 CJS、绝对耗时断言会间歇失败）
**留给下次**：系统通知权限问题（下一条记录解决）

### 2026-10-19 · R2 调度引擎：daemon 真的会到点提醒
**里程碑**：R2
**改了什么**：
- `@aegis/recurrence`：RRULE 子集求解器（墙钟语义 + DST）
- `@aegis/scheduler`：materialize / dispatch / deliver / reconcile
- `@aegis/platform`：macOS 双渠道（原生 + osascript 兜底）
- 三个新 DAO（notification / outbox / delivery-attempt）
- CLI：status / add / list / history / test-notify / pause / resume / rm / start / stop
**为什么**：派发权必须由数据库影响行数裁决，绝不依赖内存状态；
时间一律走注入的 Clock，否则"30 天不漏报"无法自动化验证。
**验证**：30 天长跑 4320 条 0 重复；`pnpm verify` 267 测试；
CLI 端到端 `aegis add --in 8s` 真实投递
**踩到的坑**：见 README F10–F17。最严重的是 **DST 空洞破坏严格升序**（出现 -51 分钟间隔），
最终靠"求解器出口统一单调化 + 去重"解决 —— 这不是策略问题，是 DST 的固有限制
**留给下次**：R3

### 2026-09（R1 期间）· 运行时基础
**里程碑**：R1
**改了什么**：存储（SQLite + 迁移 checksum 锁）、凭据（钥匙串）、单实例锁、IPC、审计
**为什么**：先把"可靠运行"的地基打好，再谈业务。迁移只增不改是为了
"老用户库结构与新装一致"。
**验证**：87 → 96 测试（沙箱外跑真实钥匙串用例）；`pnpm verify` 全绿
**踩到的坑**：见 README C-1–C-9（`allowExtension` 建库时给、vec0 主键要 BigInt、
IPC 重连必须重放握手、钥匙串必须 `-w` 且显式指定）
**留给下次**：R2

### 2026-02（R0 期间）· 工程骨架与 6 项技术验证
**里程碑**：R0
**改了什么**：pnpm workspace、9 个包骨架、构建链（tsc + esbuild + d.ts）、
6 个 spike（SQLite/向量、IPC、钥匙串、LaunchAgent、通知、macOS 权限）
**为什么**：先把"技术前提是否成立"验证掉，避免在错误的地基上写业务代码。
**验证**：6/6 通过，结论写入 `R0-spike结论报告.md` 与 README 的 F1–F9
**踩到的坑**：`tsc -b` 项目引用不可用（exports→dist 鸡生蛋）、
esbuild CLI bin 是 shell 脚本不能 `node` 调用、ESM 下不能加 shebang banner
**留给下次**：R1

---

## 怎么用（给 AI/协作者）

### 开始工作前

```bash
# 1. 看当前状态（本文件顶部）+ 最近 3 条
sed -n '1,60p' docs/DEVLOG.md

# 2. 看技术事实与约束
grep -n "^| F\|^| C-" README.md | head -40

# 3. 确认基线是绿的
pnpm verify
```

### 改完代码后

```bash
pnpm devlog:add          # 交互式追加一条（会自动填模板与日期）
pnpm devlog              # 回看最近几条，确认写明白了
```

### 提交时

`git commit` 会由 pre-commit hook 检查：改了代码却没更新本文件 → **拒绝提交**。
这是刻意的 —— 如果流水账可以"下次再补"，那它永远不会被补。

确需跳过（例如只改了注释错别字）：`AEGIS_SKIP_DEVLOG=1 git commit ...`，
但请在提交信息里说明为什么。
