-- 0007_execution_and_evidence.sql
-- M4a 阶段 D：执行步骤、工具调用、产物、验证与预算流水
-- （《M4a详细设计》§5.5–§5.9、§9–§11）
--
-- 这些表记录"任务到底做了什么"的证据链：
--   work_step    执行步骤（计划/工具/验证/备注）及状态
--   tool_call    每次工具调用的摘要（只存输入哈希，不存原文）
--   artifact     工作区内产出的文件/补丁/报告及其哈希
--   verification DoD 命令的退出码、输出哈希与截断后的输出
--   budget_ledger 预算消耗流水（token/金额/时长/工具调用次数）
--
-- 保留策略：全部属于**用户资产与审计证据**，不参与 retention 自动清理；
-- 只能随 work_item / employee 的级联删除一起消失。
--
-- 约定：
--   - 时间统一为 UTC 毫秒（INTEGER）；
--   - 枚举用 TEXT + CHECK；
--   - 结构化输入/输出用 JSON TEXT，读取时经 Zod 解码；
--   - tool_call 不存工具输入原文，避免把文件内容/命令参数中的敏感数据落库。

CREATE TABLE work_step (
  id            TEXT PRIMARY KEY,
  work_item_id  TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
  -- 同一任务内从 1 开始递增，保证 UI 能稳定重放执行过程
  seq           INTEGER NOT NULL CHECK (seq > 0),
  kind          TEXT NOT NULL
                CHECK (kind IN ('plan','tool','verify','note')),
  status        TEXT NOT NULL DEFAULT 'pending'
                CHECK (status IN ('pending','running','succeeded','failed','skipped')),
  -- 步骤输入：工具名/参数摘要等；不存大段文件内容
  input_json    TEXT NOT NULL DEFAULT '{}',
  -- 步骤输出：结果摘要/错误码等；完整输出在 tool_call / verification
  output_json   TEXT NOT NULL DEFAULT '{}',
  created_at    INTEGER NOT NULL,
  started_at    INTEGER,
  finished_at   INTEGER
);

-- 同一任务内序号唯一，避免并发/重放写出两个 seq=3
CREATE UNIQUE INDEX uq_work_step_item_seq ON work_step(work_item_id, seq);
CREATE INDEX idx_work_step_item ON work_step(work_item_id, status);

CREATE TABLE tool_call (
  id            TEXT PRIMARY KEY,
  employee_id   TEXT NOT NULL REFERENCES employee(id) ON DELETE CASCADE,
  work_item_id  TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
  tool          TEXT NOT NULL,
  -- 工具输入规范化 JSON 的 SHA-256；只存哈希，不存原文
  input_sha256  TEXT NOT NULL CHECK (length(input_sha256) = 64),
  outcome       TEXT NOT NULL
                CHECK (outcome IN ('success','denied','timeout','error')),
  duration_ms   INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
  -- 安全的错误摘要；不含命令 stdout/stderr 原文
  error         TEXT,
  created_at    INTEGER NOT NULL
);

CREATE INDEX idx_tool_call_item ON tool_call(work_item_id, created_at);
CREATE INDEX idx_tool_call_employee ON tool_call(employee_id, created_at);

CREATE TABLE artifact (
  id            TEXT PRIMARY KEY,
  work_item_id  TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
  -- 工作区相对路径；禁止把宿主机绝对路径写进证据链
  path          TEXT NOT NULL,
  sha256        TEXT NOT NULL CHECK (length(sha256) = 64),
  kind          TEXT NOT NULL
                CHECK (kind IN ('file','diff','report')),
  created_at    INTEGER NOT NULL
);

CREATE INDEX idx_artifact_item ON artifact(work_item_id, created_at);

CREATE TABLE verification (
  id              TEXT PRIMARY KEY,
  work_item_id    TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
  -- DoD 命令的登记名（不是拼接后的 shell 字符串）
  command         TEXT NOT NULL,
  exit_code       INTEGER,
  output_sha256   TEXT,
  -- 截断后的输出摘要，避免把完整测试日志写进数据库
  output_excerpt  TEXT NOT NULL DEFAULT '',
  status          TEXT NOT NULL
                  CHECK (status IN ('passed','failed','skipped')),
  created_at      INTEGER NOT NULL
);

CREATE INDEX idx_verification_item ON verification(work_item_id, created_at);

CREATE TABLE budget_ledger (
  id            TEXT PRIMARY KEY,
  employee_id   TEXT NOT NULL REFERENCES employee(id) ON DELETE CASCADE,
  work_item_id  TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
  kind          TEXT NOT NULL
                CHECK (kind IN ('token','cost','duration','tool_call')),
  -- token/次数为整数，金额/时长为小数；统一用 REAL 存，读取时按 kind 取整
  amount        REAL NOT NULL CHECK (amount >= 0),
  at            INTEGER NOT NULL
);

CREATE INDEX idx_budget_ledger_item ON budget_ledger(work_item_id, kind);
CREATE INDEX idx_budget_ledger_employee ON budget_ledger(employee_id, at);
