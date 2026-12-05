/**
 * VerificationService 单元测试（M4a 阶段 D）
 *
 * 只验证“已登记命令 + 退出码 + 输出哈希/摘要”的机械语义；任务状态收口由
 * ExecutionLoop 测试覆盖。
 */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type Db, migrate, openDb, VerificationDao } from "@aegis/storage";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { ToolCommand } from "./tool-broker.js";
import {
  VerificationError,
  type VerificationErrorCode,
  VerificationService,
} from "./verification-service.js";
import { WorkforceService } from "./workforce-service.js";
import { WorkspaceService } from "./workspace-service.js";

let dir: string;
let db: Db;
let clock: number;
let workspace: WorkspaceService;
let root: string;
let workItemId: string;
let verifications: VerificationDao;
let service: VerificationService;

const commands: Record<string, ToolCommand> = {
  ok: { executable: process.execPath, args: ["-e", "process.stdout.write('ok')"] },
  bad: { executable: process.execPath, args: ["-e", "process.exit(3)"] },
  slow: {
    executable: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"],
    timeoutMs: 50,
  },
  noisy: {
    executable: process.execPath,
    args: ["-e", "process.stdout.write('x'.repeat(5000))"],
  },
  missing: { executable: "/definitely/not/a/command", args: [] },
};

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aegis-verification-"));
  clock = 1_800_000_000_000;
  db = openDb({ file: join(dir, "test.db") });
  migrate(db, () => clock);
  workspace = new WorkspaceService({ dataDir: dir });
  const workforce = new WorkforceService({ db, now: () => clock });
  const role = workforce.createRole({ name: "工程师" });
  const employee = workforce.createEmployee({
    roleId: role.id,
    name: "小艾",
    workspaceRoot: join(dir, "placeholder"),
  });
  root = workspace.ensureWorkspace(employee.id);
  workItemId = workforce.createWorkItem({ employeeId: employee.id, title: "任务", dod: ["ok"] }).id;
  verifications = new VerificationDao(db, () => clock);
  service = new VerificationService({
    workspace,
    workspaceRoot: root,
    commands,
    verifications,
    now: () => clock,
    maxOutputBytes: 100,
    excerptChars: 50,
    defaultTimeoutMs: 1_000,
  });
});

afterEach(() => {
  db.close();
  rmSync(dir, { recursive: true, force: true });
});

/** 断言抛出的 VerificationError 带有指定错误码 */
function expectCode(fn: () => Promise<unknown>, code: VerificationErrorCode): Promise<void> {
  return fn().then(
    () => {
      throw new Error(`预期抛出 VerificationError(${code})`);
    },
    (err: unknown) => {
      expect(err).toBeInstanceOf(VerificationError);
      expect((err as VerificationError).code).toBe(code);
    },
  );
}

describe("VerificationService", () => {
  it("全部命令通过时 passed=true，并落完整记录", async () => {
    const summary = await service.verify(workItemId, ["ok", "ok"]);
    expect(summary.passed).toBe(true);
    expect(summary.results).toHaveLength(2);
    expect(summary.records).toHaveLength(2);
    expect(summary.results[0]?.outputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(verifications.listByWorkItem(workItemId)).toHaveLength(2);
  });

  it("任一命令失败时 passed=false，但两条命令都执行并落库", async () => {
    const summary = await service.verify(workItemId, ["ok", "bad"]);
    expect(summary.passed).toBe(false);
    expect(summary.results.map((result) => result.status)).toEqual(["passed", "failed"]);
    expect(verifications.listByWorkItem(workItemId).map((record) => record.status)).toEqual([
      "passed",
      "failed",
    ]);
  });

  it("空 DoD 与未登记命令在执行前被拒绝，不产生半套记录", async () => {
    await expectCode(() => service.verify(workItemId, []), "NO_DOD");
    await expectCode(() => service.verify(workItemId, ["nope"]), "UNKNOWN_COMMAND");
    expect(verifications.listByWorkItem(workItemId)).toEqual([]);
  });

  it("超时被记录为 failed，并带 timedOut 标记", async () => {
    const summary = await service.verify(workItemId, ["slow"]);
    expect(summary.passed).toBe(false);
    expect(summary.results[0]?.timedOut).toBe(true);
    expect(summary.results[0]?.exitCode).toBeNull();
  });

  it("输出超过上限时截断并保留哈希", async () => {
    const summary = await service.verify(workItemId, ["noisy"]);
    const result = summary.results[0];
    expect(result?.truncated).toBe(true);
    expect(result?.outputSha256).toMatch(/^[0-9a-f]{64}$/);
    expect(result?.outputExcerpt.length).toBeLessThan(200);
  });

  it("可执行文件不存在时落 failed，而不是抛错", async () => {
    const summary = await service.verify(workItemId, ["missing"]);
    expect(summary.passed).toBe(false);
    expect(summary.results[0]?.exitCode).toBeNull();
    expect(verifications.listByWorkItem(workItemId)[0]?.status).toBe("failed");
  });
});
