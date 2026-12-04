/**
 * WorkspaceService 测试（M4a 阶段 C）
 *
 * 重点不是"能创建目录"，而是路径不能逃出工作区：
 *   - `..`、绝对路径、NUL；
 *   - 文件 symlink 指向工作区外；
 *   - 目录 symlink 指向工作区外；
 *   - 员工目录本身被替换成 symlink。
 */

import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { WorkspaceError, type WorkspaceErrorCode, WorkspaceService } from "./workspace-service.js";

let root: string;
let dataDir: string;
let outside: string;
let service: WorkspaceService;
let workspace: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aegis-workspace-"));
  dataDir = join(root, "data");
  outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  service = new WorkspaceService({ dataDir });
  workspace = service.ensureWorkspace("employee-1");
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** 断言抛出的 WorkspaceError 带有指定错误码 */
function expectCode(fn: () => unknown, code: WorkspaceErrorCode): void {
  try {
    fn();
    throw new Error(`预期抛出 WorkspaceError(${code})，但调用成功`);
  } catch (err) {
    expect(err).toBeInstanceOf(WorkspaceError);
    expect((err as WorkspaceError).code).toBe(code);
  }
}

describe("工作区创建", () => {
  it("在 <dataDir>/employees/<id>/workspace 创建真实目录", () => {
    const dataReal = realpathSync(dataDir);
    expect(workspace).toBe(join(dataReal, "employees", "employee-1", "workspace"));
    expect(existsSync(workspace)).toBe(true);
    expect(service.resolveWorkspace(workspace)).toBe(workspace);
  });

  it("拒绝带路径分隔符或空段的员工 id", () => {
    for (const id of ["", ".", "..", "../evil", "a/b", "a\\b", "/abs"]) {
      expectCode(() => service.pathFor(id), "INVALID_EMPLOYEE_ID");
    }
  });

  it("员工目录被替换成 symlink 时拒绝，且不在目标位置创建 workspace", () => {
    const employees = join(dataDir, "employees");
    symlinkSync(outside, join(employees, "employee-2"), "dir");
    expectCode(() => service.ensureWorkspace("employee-2"), "WORKSPACE_ESCAPE");
    expect(existsSync(join(outside, "workspace"))).toBe(false);
  });

  it("工作区根目录只能是 <dataDir>/employees 下的约定路径", () => {
    expectCode(() => service.resolveWorkspace(outside), "WORKSPACE_ESCAPE");
    expectCode(() => service.resolveWorkspace(join(root, "missing")), "NOT_FOUND");
  });

  it("employees 目录本身被替换成 symlink 时拒绝", () => {
    const employees = join(dataDir, "employees");
    const real = join(outside, "employees-real");
    renameSync(employees, real);
    symlinkSync(real, employees, "dir");

    expectCode(
      () => service.resolveWorkspace(join(employees, "employee-1", "workspace")),
      "WORKSPACE_ESCAPE",
    );
    expectCode(() => service.ensureWorkspace("employee-9"), "WORKSPACE_ESCAPE");
    expect(existsSync(join(real, "employee-9"))).toBe(false);
  });
});

describe("读取路径解析", () => {
  it("读取工作区内的普通文件", () => {
    const file = join(workspace, "notes.txt");
    writeFileSync(file, "hello");
    expect(service.resolveRead(workspace, "notes.txt")).toBe(file);
  });

  it("拒绝绝对路径、NUL 与 .. 逃逸", () => {
    expectCode(() => service.resolveRead(workspace, "/etc/passwd"), "INVALID_PATH");
    expectCode(() => service.resolveRead(workspace, "a\0b"), "INVALID_PATH");
    expectCode(() => service.resolveRead(workspace, "../outside/secret.txt"), "WORKSPACE_ESCAPE");
  });

  it("拒绝指向工作区外的文件 symlink", () => {
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(join(outside, "secret.txt"), join(workspace, "link.txt"));
    expectCode(() => service.resolveRead(workspace, "link.txt"), "WORKSPACE_ESCAPE");
  });

  it("拒绝指向工作区外的目录 symlink", () => {
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(outside, join(workspace, "linkdir"), "dir");
    expectCode(() => service.resolveRead(workspace, "linkdir/secret.txt"), "WORKSPACE_ESCAPE");
  });

  it("目标不存在时返回 NOT_FOUND", () => {
    expectCode(() => service.resolveRead(workspace, "missing.txt"), "NOT_FOUND");
  });
});

describe("写入路径解析", () => {
  it("允许写已存在父目录下的新文件", () => {
    const target = service.resolveWrite(workspace, "new.txt");
    expect(target).toBe(join(workspace, "new.txt"));
    writeFileSync(target, "content");
    expect(readFileSync(target, "utf8")).toBe("content");
  });

  it("父目录不存在时拒绝，而不是顺手创建目录", () => {
    expectCode(() => service.resolveWrite(workspace, "nested/new.txt"), "NOT_FOUND");
    expect(existsSync(join(workspace, "nested"))).toBe(false);
  });

  it("拒绝覆盖指向工作区外的 symlink 目标", () => {
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(join(outside, "secret.txt"), join(workspace, "link.txt"));
    expectCode(() => service.resolveWrite(workspace, "link.txt"), "WORKSPACE_ESCAPE");
  });

  it("拒绝经由目录 symlink 写入工作区外", () => {
    symlinkSync(outside, join(workspace, "linkdir"), "dir");
    expectCode(() => service.resolveWrite(workspace, "linkdir/new.txt"), "WORKSPACE_ESCAPE");
  });

  it("拒绝写入工作区根目录", () => {
    expectCode(() => service.resolveWrite(workspace, "."), "INVALID_PATH");
    expectCode(() => service.resolveWrite(workspace, ""), "INVALID_PATH");
  });
});

describe("辅助方法", () => {
  it("relativePath 只接受工作区内路径", () => {
    const file = join(workspace, "notes.txt");
    writeFileSync(file, "hello");
    expect(service.relativePath(workspace, file)).toBe(relative(workspace, file));
    expectCode(() => service.relativePath(workspace, join(outside, "secret.txt")), "WORKSPACE_ESCAPE");
  });

  it("readPrefix 按字节上限截断并报告 truncated", () => {
    const file = join(workspace, "big.txt");
    writeFileSync(file, "abcdef");
    expect(service.readPrefix(file, 3)).toEqual({ content: "abc", truncated: true });
    expect(service.readPrefix(file, 10)).toEqual({ content: "abcdef", truncated: false });
  });
});
