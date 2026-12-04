/**
 * ToolBroker（M4a 阶段 C）
 *
 * 员工能执行哪些工具、参数是否合法、路径是否还在工作区、命令是否在白名单里，
 * 都收拢到这里。执行循环（阶段 D）只负责按计划调用 `execute`，不再自己判断
 * 安全边界。
 *
 * 本阶段刻意不落 `tool_call` 表、不做预算与审批持久化：
 *   - 工具调用记录要等阶段 D 的 `tool_call` 表；
 *   - 写文件的审批在阶段 F 落库，这里只留一个 `approval` 回调，缺省时
 *     直接返回 `needs_approval`，绝不默认放行。
 *
 * 失败一律返回带错误码的结果，不抛给调用方；调用方（执行循环）负责把失败
 * 变成任务状态与可见错误。
 */

import { spawn } from "node:child_process";
import { readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { z } from "zod";
import { WorkspaceError, type WorkspaceService } from "./workspace-service.js";

/** M4a 阶段 C 登记的工具名 */
export type ToolName =
  | "fs.read"
  | "fs.list"
  | "fs.search"
  | "fs.write"
  | "cmd.run"
  | "git.status"
  | "git.diff"
  | "git.log";

/** 工具结果的高层结局；`needs_approval` 不是失败，是等待审批 */
export type ToolOutcome = "success" | "denied" | "needs_approval" | "timeout" | "error";

/** 工具失败原因；调用方可据此决定重试、审批还是终止 */
export type ToolErrorCode =
  | "UNKNOWN_TOOL"
  | "TOOL_DENIED"
  | "INVALID_ARGS"
  | "PATH_ESCAPE"
  | "NOT_FOUND"
  | "BINARY_FILE"
  | "APPROVAL_REQUIRED"
  | "APPROVAL_DENIED"
  | "COMMAND_NOT_ALLOWED"
  | "COMMAND_FAILED"
  | "TIMEOUT"
  | "OUTPUT_LIMIT"
  | "INTERNAL";

/** 工具执行结果；无论成功失败都带耗时，便于后续写 tool_call */
export interface ToolResult {
  tool: string;
  outcome: ToolOutcome;
  /** 标准输出 / 文件内容 / 列表文本；失败时可能是已读到的部分内容 */
  output: string;
  /** 命令的标准错误；文件工具为空串 */
  stderr: string;
  /** 命令退出码；未执行命令时为 null */
  exitCode: number | null;
  /** 输出是否因上限被截断 */
  truncated: boolean;
  durationMs: number;
  /** 成功时为 null */
  error: { code: ToolErrorCode; message: string } | null;
}

/** 写文件审批请求；阶段 F 的 ApprovalService 会消费它 */
export interface ToolApprovalRequest {
  tool: "fs.write";
  action: "write";
  /** 工作区相对路径，避免把宿主机绝对路径带到审批界面 */
  path: string;
  summary: string;
}

/** 审批回调；返回 false 表示用户拒绝，抛错表示审批链路本身失败 */
export type ToolApproval = (request: ToolApprovalRequest) => boolean | Promise<boolean>;

/** 一条白名单命令：可执行文件与固定参数，不经过 shell */
export interface ToolCommand {
  executable: string;
  args: readonly string[];
  /** 单条命令的超时；未设置时用 broker 默认值 */
  timeoutMs?: number;
}

/** ToolBroker 构造依赖 */
export interface ToolBrokerOptions {
  workspace: WorkspaceService;
  /** 员工工作区根目录；必须是 WorkspaceService 认可的路径 */
  workspaceRoot: string;
  /** 员工被允许的工具名；空集合表示全部拒绝（fail closed） */
  allowedTools: readonly string[];
  /** 额外/覆盖的命令白名单；默认只含 git.status / git.diff / git.log */
  commands?: Readonly<Record<string, ToolCommand>>;
  /** 注入时钟，用于计算 durationMs */
  now: () => number;
  /** 写文件审批；未提供时 fs.write 返回 needs_approval */
  approval?: ToolApproval;
  /** 输出上限，默认 200KB */
  maxOutputBytes?: number;
  /** 命令默认超时，默认 10 分钟 */
  defaultTimeoutMs?: number;
}

/** 阶段 C 登记的工具集合 */
const KNOWN_TOOLS: ReadonlySet<string> = new Set<ToolName>([
  "fs.read",
  "fs.list",
  "fs.search",
  "fs.write",
  "cmd.run",
  "git.status",
  "git.diff",
  "git.log",
]);

/** 默认 Git 只读命令；参数固定，不接受模型传入任意 git 参数 */
const DEFAULT_COMMANDS: Readonly<Record<string, ToolCommand>> = {
  "git.status": { executable: "git", args: ["status", "--porcelain=v1", "--branch"] },
  "git.diff": { executable: "git", args: ["diff", "--no-ext-diff", "--"] },
  "git.log": { executable: "git", args: ["log", "--oneline", "--decorate", "-20"] },
};

const ReadArgsSchema = z
  .object({
    path: z.string().min(1).max(4096),
    maxBytes: z.number().int().positive().max(1_000_000).optional(),
  })
  .strict();

const ListArgsSchema = z
  .object({
    path: z.string().min(1).max(4096).optional(),
    maxEntries: z.number().int().min(1).max(2_000).optional(),
  })
  .strict();

const SearchArgsSchema = z
  .object({
    query: z.string().min(1).max(200),
    path: z.string().min(1).max(4096).optional(),
    maxResults: z.number().int().min(1).max(200).optional(),
  })
  .strict();

const WriteArgsSchema = z
  .object({
    path: z.string().min(1).max(4096),
    content: z.string().max(1_000_000),
  })
  .strict();

const CommandArgsSchema = z
  .object({
    name: z.string().min(1).max(100),
  })
  .strict();

const NoArgsSchema = z.object({}).strict();

/** 进程执行的内部结果 */
interface ProcessOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  truncated: boolean;
  timedOut: boolean;
  spawnError: Error | null;
}

/**
 * 用 execFile 语义执行固定命令：不经过 shell、固定 cwd、最小环境变量。
 *
 * 输出超过上限时立刻 SIGKILL，避免一个疯狂打印的进程把内存吃满；超时同理。
 */
function runProcess(
  executable: string,
  args: readonly string[],
  cwd: string,
  timeoutMs: number,
  maxOutputBytes: number,
): Promise<ProcessOutcome> {
  return new Promise((resolve) => {
    const env: NodeJS.ProcessEnv = {
      PATH: process.env.PATH ?? "",
      HOME: cwd,
      LANG: process.env.LANG ?? "C.UTF-8",
      LC_ALL: process.env.LC_ALL ?? "",
      TMPDIR: tmpdir(),
    };

    const child = spawn(executable, [...args], {
      cwd,
      shell: false,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      env,
    });

    const stdout: Buffer[] = [];
    const stderr: Buffer[] = [];
    let used = 0;
    let truncated = false;
    let timedOut = false;
    let spawnError: Error | null = null;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, timeoutMs);

    const append = (target: Buffer[], chunk: Buffer): void => {
      const remaining = maxOutputBytes - used;
      if (remaining <= 0) {
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      if (chunk.length > remaining) {
        target.push(chunk.subarray(0, remaining));
        used += remaining;
        truncated = true;
        child.kill("SIGKILL");
        return;
      }
      target.push(chunk);
      used += chunk.length;
    };

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        stdout: Buffer.concat(stdout).toString("utf8"),
        stderr: Buffer.concat(stderr).toString("utf8"),
        exitCode,
        signal,
        truncated,
        timedOut,
        spawnError,
      });
    };

    child.stdout.on("data", (chunk: Buffer) => append(stdout, chunk));
    child.stderr.on("data", (chunk: Buffer) => append(stderr, chunk));
    child.on("error", (err) => {
      spawnError = err;
      finish(null, null);
    });
    child.on("close", (code, signal) => finish(code, signal));
  });
}

/** 工具代理：权限、参数、路径、命令白名单与输出上限的统一入口 */
export class ToolBroker {
  readonly #workspace: WorkspaceService;
  readonly #root: string;
  readonly #allowed: ReadonlySet<string>;
  readonly #commands: Readonly<Record<string, ToolCommand>>;
  readonly #now: () => number;
  readonly #approval: ToolApproval | undefined;
  readonly #maxOutputBytes: number;
  readonly #defaultTimeoutMs: number;

  constructor(options: ToolBrokerOptions) {
    this.#workspace = options.workspace;
    this.#root = options.workspace.resolveWorkspace(options.workspaceRoot);
    this.#allowed = new Set(options.allowedTools);
    this.#commands = { ...DEFAULT_COMMANDS, ...options.commands };
    this.#now = options.now;
    this.#approval = options.approval;
    this.#maxOutputBytes = options.maxOutputBytes ?? 200 * 1024;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 10 * 60 * 1000;
    if (this.#maxOutputBytes <= 0) {
      throw new Error("maxOutputBytes 必须为正数");
    }
    if (this.#defaultTimeoutMs <= 0) {
      throw new Error("defaultTimeoutMs 必须为正数");
    }
  }

  /** 当前员工真正可用的工具名（已按 allowedTools 过滤） */
  tools(): string[] {
    return [...KNOWN_TOOLS].filter((tool) => this.#allowed.has(tool)).sort();
  }

  /**
   * 执行一个工具。
   *
   * 不抛错：未知工具、无权限、路径逃逸、参数错误、超时、命令失败都通过
   * `ToolResult` 返回，调用方必须显式处理 outcome。
   */
  async execute(tool: string, rawArgs: unknown): Promise<ToolResult> {
    const started = this.#now();
    try {
      if (!KNOWN_TOOLS.has(tool)) {
        return this.#failure(tool, started, "UNKNOWN_TOOL", `未登记的工具：${tool}`);
      }
      if (!this.#allowed.has(tool)) {
        return this.#failure(tool, started, "TOOL_DENIED", `员工没有工具权限：${tool}`);
      }

      switch (tool) {
        case "fs.read":
          return this.#read(started, rawArgs);
        case "fs.list":
          return this.#list(started, rawArgs);
        case "fs.search":
          return this.#search(started, rawArgs);
        case "fs.write":
          return await this.#write(started, rawArgs);
        case "cmd.run":
          return await this.#command(started, rawArgs);
        case "git.status":
        case "git.diff":
        case "git.log":
          return await this.#fixedCommand(tool, started, rawArgs);
        default:
          return this.#failure(tool, started, "UNKNOWN_TOOL", `未登记的工具：${tool}`);
      }
    } catch (err) {
      return this.#unexpected(tool, started, err);
    }
  }

  /** 读取文本文件；二进制文件直接拒绝，避免把乱码塞进上下文 */
  #read(started: number, rawArgs: unknown): ToolResult {
    const args = ReadArgsSchema.parse(rawArgs);
    const absolute = this.#workspace.resolveRead(this.#root, args.path);
    const limit = Math.min(args.maxBytes ?? this.#maxOutputBytes, this.#maxOutputBytes);
    const { content, truncated } = this.#workspace.readPrefix(absolute, limit);
    if (content.includes("\0")) {
      return this.#failure("fs.read", started, "BINARY_FILE", "拒绝读取二进制文件");
    }
    return this.#success("fs.read", started, content, { truncated });
  }

  /** 列出目录内容；只返回名字与类型，不递归展开 */
  #list(started: number, rawArgs: unknown): ToolResult {
    const args = ListArgsSchema.parse(rawArgs);
    const absolute = this.#workspace.resolveRead(this.#root, args.path ?? ".");
    const stat = statSync(absolute);
    if (!stat.isDirectory()) {
      return this.#failure("fs.list", started, "NOT_FOUND", "列目录目标不是目录");
    }
    const max = args.maxEntries ?? 200;
    const entries = readdirSync(absolute, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    const shown = entries.slice(0, max);
    const lines = shown.map((entry) => {
      const kind = entry.isDirectory() ? "dir" : entry.isSymbolicLink() ? "link" : "file";
      return `${kind}\t${entry.name}`;
    });
    const capped = this.#capText(lines.join("\n"), entries.length > shown.length);
    return this.#success("fs.list", started, capped.text, { truncated: capped.truncated });
  }

  /** 在工作区文本文件里做子串搜索；跳过 .git / node_modules / symlink */
  #search(started: number, rawArgs: unknown): ToolResult {
    const args = SearchArgsSchema.parse(rawArgs);
    const absolute = this.#workspace.resolveRead(this.#root, args.path ?? ".");
    const maxResults = args.maxResults ?? 50;
    const lines: string[] = [];
    let scannedFiles = 0;
    let truncated = false;

    const searchFile = (file: string): void => {
      if (lines.length >= maxResults) {
        truncated = true;
        return;
      }
      const stat = statSync(file);
      if (!stat.isFile() || Number(stat.size) > 1_000_000) return;
      const content = readFileSync(file, "utf8");
      if (content.includes("\0")) return;
      const display = relative(this.#root, file).split(sep).join("/");
      const fileLines = content.split("\n");
      for (let index = 0; index < fileLines.length; index += 1) {
        if (lines.length >= maxResults) {
          truncated = true;
          return;
        }
        const line = fileLines[index] ?? "";
        if (!line.includes(args.query)) continue;
        lines.push(`${display}:${index + 1}: ${line.trim().slice(0, 200)}`);
      }
    };

    const stat = statSync(absolute);
    if (stat.isFile()) {
      searchFile(absolute);
    } else if (stat.isDirectory()) {
      const stack = [absolute];
      while (stack.length > 0 && lines.length < maxResults) {
        const dir = stack.pop();
        if (!dir) break;
        const entries = readdirSync(dir, { withFileTypes: true }).sort((a, b) =>
          a.name.localeCompare(b.name),
        );
        for (const entry of entries) {
          if (entry.name === ".git" || entry.name === "node_modules" || entry.name === ".tmp") {
            continue;
          }
          if (entry.isSymbolicLink()) continue;
          const full = join(dir, entry.name);
          if (entry.isDirectory()) {
            stack.push(full);
            continue;
          }
          scannedFiles += 1;
          if (scannedFiles > 2_000) {
            truncated = true;
            break;
          }
          searchFile(full);
          if (lines.length >= maxResults) break;
        }
        if (scannedFiles > 2_000) break;
      }
    } else {
      return this.#failure("fs.search", started, "NOT_FOUND", "搜索目标不是文件或目录");
    }

    const capped = this.#capText(lines.join("\n"), truncated);
    return this.#success("fs.search", started, capped.text, { truncated: capped.truncated });
  }

  /** 写文件：先解析安全路径，再走审批回调；没有回调时视为等待审批 */
  async #write(started: number, rawArgs: unknown): Promise<ToolResult> {
    const args = WriteArgsSchema.parse(rawArgs);
    const absolute = this.#workspace.resolveWrite(this.#root, args.path);
    const display = this.#workspace.relativePath(this.#root, absolute);
    const bytes = Buffer.byteLength(args.content, "utf8");

    if (!this.#approval) {
      return this.#failure("fs.write", started, "APPROVAL_REQUIRED", "写文件需要审批，但当前没有审批回调");
    }
    const approved = await this.#approval({
      tool: "fs.write",
      action: "write",
      path: display,
      summary: `写入 ${bytes} 字节`,
    });
    if (!approved) {
      return this.#failure("fs.write", started, "APPROVAL_DENIED", "用户拒绝了写文件审批");
    }

    writeFileSync(absolute, args.content, { encoding: "utf8", mode: 0o600 });
    return this.#success("fs.write", started, `已写入 ${bytes} 字节`, { truncated: false });
  }

  /** 执行 `cmd.run`：命令名必须在白名单里，不接受任意字符串 */
  async #command(started: number, rawArgs: unknown): Promise<ToolResult> {
    const args = CommandArgsSchema.parse(rawArgs);
    const command = this.#commands[args.name];
    if (!command) {
      return this.#failure("cmd.run", started, "COMMAND_NOT_ALLOWED", `命令不在白名单：${args.name}`);
    }
    return await this.#runCommand("cmd.run", started, command);
  }

  /** 执行 git.status / git.diff / git.log 这类参数固定的命令 */
  async #fixedCommand(tool: string, started: number, rawArgs: unknown): Promise<ToolResult> {
    NoArgsSchema.parse(rawArgs ?? {});
    const command = this.#commands[tool];
    if (!command) {
      return this.#failure(tool, started, "COMMAND_NOT_ALLOWED", `命令不在白名单：${tool}`);
    }
    return await this.#runCommand(tool, started, command);
  }

  /** 统一执行白名单命令并映射超时、输出上限、非零退出码 */
  async #runCommand(tool: string, started: number, command: ToolCommand): Promise<ToolResult> {
    const outcome = await runProcess(
      command.executable,
      command.args,
      this.#root,
      command.timeoutMs ?? this.#defaultTimeoutMs,
      this.#maxOutputBytes,
    );

    if (outcome.spawnError) {
      return this.#failure(tool, started, "COMMAND_FAILED", `无法启动命令：${outcome.spawnError.message}`);
    }
    if (outcome.timedOut) {
      return this.#failure(tool, started, "TIMEOUT", "命令执行超时", {
        output: outcome.stdout,
        stderr: outcome.stderr,
        truncated: outcome.truncated,
      });
    }
    if (outcome.truncated) {
      return this.#failure(tool, started, "OUTPUT_LIMIT", "命令输出超过上限，已终止", {
        output: outcome.stdout,
        stderr: outcome.stderr,
      });
    }
    if (outcome.exitCode !== 0) {
      return this.#failure(tool, started, "COMMAND_FAILED", `命令退出码 ${outcome.exitCode ?? "null"}`, {
        output: outcome.stdout,
        stderr: outcome.stderr,
        exitCode: outcome.exitCode,
      });
    }
    return this.#success(tool, started, outcome.stdout, {
      stderr: outcome.stderr,
      exitCode: outcome.exitCode,
      truncated: false,
    });
  }

  /** 把文本输出压到字节上限内；列表/搜索也必须遵守统一上限 */
  #capText(text: string, truncated: boolean): { text: string; truncated: boolean } {
    if (Buffer.byteLength(text, "utf8") <= this.#maxOutputBytes) return { text, truncated };
    return {
      text: Buffer.from(text, "utf8").subarray(0, this.#maxOutputBytes).toString("utf8"),
      truncated: true,
    };
  }

  /** 构造成功结果 */
  #success(
    tool: string,
    started: number,
    output: string,
    extra: { stderr?: string; exitCode?: number | null; truncated?: boolean } = {},
  ): ToolResult {
    return {
      tool,
      outcome: "success",
      output,
      stderr: extra.stderr ?? "",
      exitCode: extra.exitCode ?? null,
      truncated: extra.truncated ?? false,
      durationMs: Math.max(0, this.#now() - started),
      error: null,
    };
  }

  /** 构造失败结果，并把特定错误码映射成 denied / needs_approval / timeout */
  #failure(
    tool: string,
    started: number,
    code: ToolErrorCode,
    message: string,
    extra: {
      output?: string;
      stderr?: string;
      exitCode?: number | null;
      truncated?: boolean;
    } = {},
  ): ToolResult {
    const outcome: ToolOutcome =
      code === "TOOL_DENIED" || code === "APPROVAL_DENIED"
        ? "denied"
        : code === "APPROVAL_REQUIRED"
          ? "needs_approval"
          : code === "TIMEOUT"
            ? "timeout"
            : "error";
    return {
      tool,
      outcome,
      output: extra.output ?? "",
      stderr: extra.stderr ?? "",
      exitCode: extra.exitCode ?? null,
      truncated: extra.truncated ?? false,
      durationMs: Math.max(0, this.#now() - started),
      error: { code, message },
    };
  }

  /** 把 WorkspaceError / ZodError 映射成稳定的工具错误码 */
  #unexpected(tool: string, started: number, err: unknown): ToolResult {
    if (err instanceof WorkspaceError) {
      if (err.code === "WORKSPACE_ESCAPE") {
        return this.#failure(tool, started, "PATH_ESCAPE", err.message);
      }
      if (err.code === "NOT_FOUND") {
        return this.#failure(tool, started, "NOT_FOUND", err.message);
      }
      return this.#failure(tool, started, "INVALID_ARGS", err.message);
    }
    if (err instanceof z.ZodError) {
      const detail = err.issues
        .map((issue) => `${issue.path.join(".") || "args"}: ${issue.message}`)
        .join("; ");
      return this.#failure(tool, started, "INVALID_ARGS", `参数不合法：${detail}`);
    }
    return this.#failure(tool, started, "INTERNAL", err instanceof Error ? err.message : String(err));
  }
}
