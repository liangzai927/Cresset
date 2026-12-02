-- 0006_workforce_core.sql
-- M4a 阶段 A：员工层核心数据模型（《M4a详细设计》§5.1–§5.4）
--
-- 只建三张基础表：岗位 role、员工实例 employee、工作项 work_item。
-- 员工权限、执行步骤、工具调用、产物、验证、预算流水、审批等表
-- 属于阶段 B 之后，按实施阶段表逐段落地，避免提前实现。
--
-- 保留策略：这三张表是**用户资产**（岗位定义、员工、任务历史），
-- 不参与 apps/daemon 的 retention 自动清理；只能由用户显式删除。
--
-- 约定：
--   - 时间统一为 UTC 毫秒（INTEGER）；
--   - 枚举用 TEXT + CHECK，避免数据库里出现契约之外的状态；
--   - 清单/预算用 JSON TEXT 存储，读取时经 Zod 解码；
--   - 外键显式声明删除行为。

CREATE TABLE role (
  id                  TEXT PRIMARY KEY,
  name                TEXT NOT NULL,
  description         TEXT NOT NULL DEFAULT '',
  -- 正向职责清单：JSON 字符串数组
  scope_json          TEXT NOT NULL DEFAULT '[]',
  -- 禁止事项清单：JSON 字符串数组
  prohibited_json     TEXT NOT NULL DEFAULT '[]',
  -- 默认允许的工具名：JSON 字符串数组
  default_tools_json  TEXT NOT NULL DEFAULT '[]',
  -- 默认交付物标准：JSON 字符串数组
  default_dod_json    TEXT NOT NULL DEFAULT '[]',
  -- 岗位定义版本号；修改职责/提示词时递增，供回滚（PRD FR-G3）
  version             INTEGER NOT NULL DEFAULT 1 CHECK (version > 0),
  created_at          INTEGER NOT NULL,
  updated_at          INTEGER NOT NULL
);

-- 同名岗位会让 UI 与提示词引用产生歧义，因此岗位名全局唯一
CREATE UNIQUE INDEX uq_role_name ON role(name);

CREATE TABLE employee (
  id              TEXT PRIMARY KEY,
  role_id         TEXT NOT NULL REFERENCES role(id) ON DELETE RESTRICT,
  name            TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'idle'
                  CHECK (status IN ('idle','running','paused','error')),
  -- 工作区绝对路径；一个员工一个工作区，且不允许两个员工共享
  workspace_root  TEXT NOT NULL,
  -- 模型档位/标识；M4a 阶段只记录，执行阶段再解析路由
  model           TEXT NOT NULL DEFAULT 'default',
  -- 允许外发的数据上限；实际外发仍由脱敏网关裁决
  data_class      TEXT NOT NULL DEFAULT 'L2'
                  CHECK (data_class IN ('L0','L1','L2','L3')),
  -- 员工级预算上限：{"maxTokens":number|null,"maxCostUsd":number|null,
  --                 "maxDurationS":number|null,"maxToolCalls":number|null}
  budget_json     TEXT NOT NULL DEFAULT '{}',
  created_at      INTEGER NOT NULL,
  updated_at      INTEGER NOT NULL
);

-- 工作区隔离的机械保证（PRD FR-G6/FR-G8）：路径重复直接拒绝
CREATE UNIQUE INDEX uq_employee_workspace ON employee(workspace_root);
CREATE INDEX idx_employee_role ON employee(role_id);
CREATE INDEX idx_employee_status ON employee(status);

CREATE TABLE work_item (
  id            TEXT PRIMARY KEY,
  employee_id   TEXT NOT NULL REFERENCES employee(id) ON DELETE CASCADE,
  title         TEXT NOT NULL,
  brief         TEXT NOT NULL DEFAULT '',
  -- 状态机（《M4a详细设计》§5.4）：draft → queued → running → verifying
  -- → done / failed / cancelled；needs_approval 是等待人工审批的旁路状态
  state         TEXT NOT NULL DEFAULT 'draft'
                CHECK (state IN ('draft','queued','running','verifying',
                                 'needs_approval','done','failed','cancelled')),
  priority      TEXT NOT NULL DEFAULT 'normal'
                CHECK (priority IN ('low','normal','high')),
  -- 本任务的验收标准：JSON 字符串数组
  dod_json      TEXT NOT NULL DEFAULT '[]',
  -- 任务级预算覆盖；null 维度表示继承员工预算
  budget_json   TEXT NOT NULL DEFAULT '{}',
  created_at    INTEGER NOT NULL,
  -- 首次进入 running 的时间；未开始为 NULL
  started_at    INTEGER,
  -- 进入 done/failed/cancelled 的时间；未结束为 NULL
  finished_at   INTEGER,
  last_error    TEXT,
  updated_at    INTEGER NOT NULL
);

-- 看板主查询：某员工的某状态任务，按创建时间倒序
CREATE INDEX idx_work_item_employee_state
  ON work_item(employee_id, state, created_at);
-- 调度器领取查询：全局按状态 + 优先级
CREATE INDEX idx_work_item_state
  ON work_item(state, priority, created_at);
