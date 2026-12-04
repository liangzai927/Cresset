/**
 * ToolBroker 测试（M4a 阶段 C）
 *
 * 覆盖工具层的四道门：工具存在、员工有权限、参数合法、路径在工作区；
 * 以及命令白名单、超时、输出上限和写文件审批。测试用 `process.execPath`
 * 执行固定命令，不依赖宿主机上是否装了 pnpm/git。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { ToolBroker, type ToolBrokerOptions, type ToolCommand } from "./tool-broker.js";
import { WorkspaceService } from "./workspace-service.js";

let root: string;
let outside: string;
let workspace: string;
let workspaceService: WorkspaceService;
let clock: number;

const commands: Record<string, ToolCommand> = {
  ok: { executable: process.execPath, args: ["-e", "process.stdout.write('ok')"] },
  fail: {
    executable: process.execPath,
    args: ["-e", "process.stderr.write('boom'); process.exit(3)"],
  },
  sleep: {
    executable: process.execPath,
    args: ["-e", "setTimeout(() => {}, 5000)"],
  },
  big: {
    executable: process.execPath,
    args: ["-e", "process.stdout.write('x'.repeat(5000))"],
  },
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "aegis-tool-"));
  outside = join(root, "outside");
  mkdirSync(outside, { recursive: true });
  workspaceService = new WorkspaceService({ dataDir: join(root, "data") });
  workspace = workspaceService.ensureWorkspace("employee-1");
  clock = 1_800_000_000_000;
  writeFileSync(join(workspace, "notes.txt"), "hello\nworld\n");
  writeFileSync(join(workspace, "binary.bin"), Buffer.from([0x00, 0x01, 0x02]));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** 构造 broker，默认允许阶段 C 全部工具 */
function makeBroker(overrides: Partial<ToolBrokerOptions> = {}): ToolBroker {
  return new ToolBroker({
    workspace: workspaceService,
    workspaceRoot: workspace,
    allowedTools: [
      "fs.read",
      "fs.list",
      "fs.search",
      "fs.write",
      "cmd.run",
      "git.status",
      "git.diff",
      "git.log",
    ],
    commands,
    now: () => clock,
    ...overrides,
  });
}

describe("工具存在性与权限", () => {
  it("未知工具返回 UNKNOWN_TOOL，不执行任何东西", async () => {
    const result = await makeBroker().execute("fs.remove", { path: "notes.txt" });
    expect(result.outcome).toBe("error");
    expect(result.error?.code).toBe("UNKNOWN_TOOL");
  });

  it("没有授权的工具返回 TOOL_DENIED", async () => {
    const result = await makeBroker({ allowedTools: ["fs.read"] }).execute("cmd.run", { name: "ok" });
    expect(result.outcome).toBe("denied");
    expect(result.error?.code).toBe("TOOL_DENIED");
  });

  it("tools() 只列出已授权工具", () => {
    expect(makeBroker({ allowedTools: ["fs.read", "cmd.run"] }).tools()).toEqual(["cmd.run", "fs.read"]);
  });
});

describe("文件读取与路径隔离", () => {
  it("读取文本文件，并按 maxBytes 截断", async () => {
    const result = await makeBroker().execute("fs.read", { path: "notes.txt", maxBytes: 5 });
    expect(result.outcome).toBe("success");
    expect(result.output).toBe("hello");
    expect(result.truncated).toBe(true);
  });

  it("拒绝二进制文件", async () => {
    const result = await makeBroker().execute("fs.read", { path: "binary.bin" });
    expect(result.outcome).toBe("error");
    expect(result.error?.code).toBe("BINARY_FILE");
  });

  it("拒绝 .. 与绝对路径逃逸", async () => {
    const broker = makeBroker();
    const dotdot = await broker.execute("fs.read", { path: "../outside/secret.txt" });
    expect(dotdot.error?.code).toBe("PATH_ESCAPE");
    const absolute = await broker.execute("fs.read", { path: "/etc/passwd" });
    expect(absolute.error?.code).toBe("INVALID_ARGS");
  });

  it("拒绝 symlink 指向工作区外", async () => {
    writeFileSync(join(outside, "secret.txt"), "secret");
    symlinkSync(join(outside, "secret.txt"), join(workspace, "link.txt"));
    const result = await makeBroker().execute("fs.read", { path: "link.txt" });
    expect(result.error?.code).toBe("PATH_ESCAPE");
  });

  it("列目录返回类型和名字，并支持 maxEntries", async () => {
    mkdirSync(join(workspace, "sub"));
    const result = await makeBroker().execute("fs.list", { maxEntries: 2 });
    expect(result.outcome).toBe("success");
    expect(result.output.split("\n")).toHaveLength(2);
    expect(result.truncated).toBe(true);
    expect(result.output).toContain("notes.txt");
  });

  it("目录输出也受 maxOutputBytes 限制", async () => {
    for (let index = 0; index < 10; index += 1) {
      writeFileSync(join(workspace, `file-${index}-${"x".repeat(40)}.txt`), "");
    }
    const result = await makeBroker({ maxOutputBytes: 64 }).execute("fs.list", {
      maxEntries: 10,
    });
    expect(result.outcome).toBe("success");
    expect(result.truncated).toBe(true);
    expect(Buffer.byteLength(result.output, "utf8")).toBeLessThanOrEqual(64);
  });

  it("搜索文本文件并返回行号", async () => {
    const result = await makeBroker().execute("fs.search", { query: "world" });
    expect(result.outcome).toBe("success");
    expect(result.output).toContain("notes.txt:2: world");
  });
});

describe("写文件审批", () => {
  it("没有审批回调时返回 needs_approval，不落盘", async () => {
    const result = await makeBroker().execute("fs.write", { path: "new.txt", content: "hello" });
    expect(result.outcome).toBe("needs_approval");
    expect(result.error?.code).toBe("APPROVAL_REQUIRED");
  });

  it("用户拒绝时不落盘", async () => {
    const broker = makeBroker({ approval: () => false });
    const result = await broker.execute("fs.write", { path: "new.txt", content: "hello" });
    expect(result.outcome).toBe("denied");
    expect(result.error?.code).toBe("APPROVAL_DENIED");
  });

  it("审批通过后写入，并把相对路径交给审批回调", async () => {
    let requestedPath = "";
    const broker = makeBroker({
      approval: (request) => {
        requestedPath = request.path;
        return true;
      },
    });
    const result = await broker.execute("fs.write", { path: "new.txt", content: "hello" });
    expect(result.outcome).toBe("success");
    expect(requestedPath).toBe("new.txt");
    expect(readFileSync(join(workspace, "new.txt"), "utf8")).toBe("hello");
  });

  it("写工作区外路径在审批之前就被拒绝", async () => {
    let approvalCalled = false;
    const broker = makeBroker({
      approval: () => {
        approvalCalled = true;
        return true;
      },
    });
    const result = await broker.execute("fs.write", {
      path: "../outside/secret.txt",
      content: "x",
    });
    expect(result.error?.code).toBe("PATH_ESCAPE");
    expect(approvalCalled).toBe(false);
  });
});

describe("命令白名单、超时与输出上限", () => {
  it("执行白名单命令并返回 stdout", async () => {
    const result = await makeBroker().execute("cmd.run", { name: "ok" });
    expect(result.outcome).toBe("success");
    expect(result.output).toBe("ok");
    expect(result.exitCode).toBe(0);
  });

  it("非零退出码作为失败返回，保留 stderr", async () => {
    const result = await makeBroker().execute("cmd.run", { name: "fail" });
    expect(result.outcome).toBe("error");
    expect(result.error?.code).toBe("COMMAND_FAILED");
    expect(result.exitCode).toBe(3);
    expect(result.stderr).toBe("boom");
  });

  it("不在白名单的命令被拒绝，包括带 shell 元字符的名字", async () => {
    const broker = makeBroker();
    expect((await broker.execute("cmd.run", { name: "missing" })).error?.code).toBe("COMMAND_NOT_ALLOWED");
    expect((await broker.execute("cmd.run", { name: "ok; rm -rf /" })).error?.code).toBe(
      "COMMAND_NOT_ALLOWED",
    );
  });

  it("超时返回 TIMEOUT", async () => {
    const result = await makeBroker({ defaultTimeoutMs: 50 }).execute("cmd.run", {
      name: "sleep",
    });
    expect(result.outcome).toBe("timeout");
    expect(result.error?.code).toBe("TIMEOUT");
  });

  it("输出超过上限时终止并返回 OUTPUT_LIMIT", async () => {
    const result = await makeBroker({ maxOutputBytes: 100 }).execute("cmd.run", { name: "big" });
    expect(result.outcome).toBe("error");
    expect(result.error?.code).toBe("OUTPUT_LIMIT");
  });

  it("参数多余时返回 INVALID_ARGS", async () => {
    const result = await makeBroker().execute("cmd.run", { name: "ok", shell: true });
    expect(result.error?.code).toBe("INVALID_ARGS");
  });
});

describe("Git 只读工具", () => {
  it("使用固定的命令参数，不接受额外参数", async () => {
    const broker = makeBroker({
      commands: {
        "git.status": {
          executable: process.execPath,
          args: ["-e", "process.stdout.write('clean')"],
        },
      },
    });
    const result = await broker.execute("git.status", {});
    expect(result.outcome).toBe("success");
    expect(result.output).toBe("clean");

    const withArgs = await broker.execute("git.status", { "--short": true });
    expect(withArgs.error?.code).toBe("INVALID_ARGS");
  });
});
