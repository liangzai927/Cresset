-- 0008_approval.sql
-- 员工层审批（《M4a详细设计》§5.10）
--
-- 审批只解决“人在环上”的持久化：等待期间任务进入 needs_approval，
-- 决议后由调用方恢复/终止任务。审批本身不执行工具，也不保存文件内容。

CREATE TABLE approval (
  id           TEXT PRIMARY KEY,
  work_item_id TEXT NOT NULL REFERENCES work_item(id) ON DELETE CASCADE,
  action       TEXT NOT NULL,
  risk         TEXT NOT NULL CHECK (risk IN ('low', 'medium', 'high')),
  status       TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'expired')),
  requested_at INTEGER NOT NULL,
  resolved_at  INTEGER,
  resolved_by  TEXT
);

-- 同一任务同一动作只允许一个待审批项；重复写会复用 pending 记录。
CREATE UNIQUE INDEX uq_approval_pending
  ON approval(work_item_id, action) WHERE status = 'pending';
CREATE INDEX idx_approval_work_item ON approval(work_item_id, requested_at DESC);
CREATE INDEX idx_approval_status ON approval(status, requested_at);
