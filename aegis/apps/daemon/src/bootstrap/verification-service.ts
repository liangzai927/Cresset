/**
 * VerificationService（M4a 阶段 D）
 *
 * 只执行**已登记**的 DoD 命令：命令名是调用方注册表里的键，参数固定，
 * 不接受模型拼接 shell 字符串。每条命令的退出码、输出哈希与截断摘要落
 * `verification` 表，作为"任务是否真的完成"的机械证据。
 *
 * 边界：
 *   - 不做重试与审批（阶段 F）；
 *   - 不判断任务状态，只返回结果；是否 done 由 ExecutionLoop 调
 *     WorkforceService.completeWorkItem 决定；
 *   - 员工仍可能修改测试源码，本阶段只能保证"命令与参数不可被模型替换"，
 *     无法保证工作区里的测试文件未被改动（设计稿接受，后续可用快照加强）。
 */
import { createHash } from "node:crypto";
import type { Verification } from "@aegis/contracts";
import type { VerificationDao } from "@aegis/storage";
import { runProcess } from "./command-runner.js";
import type { ToolCommand } from "./tool-broker.js";
import type { WorkspaceService } from "./workspace-service.js";

/** 验证服务的配置错误；命令执行失败不抛错，而是写入 failed 记录 */
export type VerificationErrorCode = "NO_DOD" | "UNKNOWN_COMMAND";

/** 验证服务配置/调用错误 */
export class VerificationError extends Error {
  readonly code: VerificationErrorCode;

  constructor(code: VerificationErrorCode, message: string) {
    super(message);
    this.name = "VerificationError";
    this.code = code;
  }
}

/** 单条 DoD 命令的执行结果 */
export interface VerificationResult {
  /** 命令登记名 */
  command: string;
  status: "passed" | "failed";
  exitCode: number | null;
  outputSha256: string;
  outputExcerpt: string;
  truncated: boolean;
  timedOut: boolean;
  durationMs: number;
}

/** 一次 DoD 验证的汇总 */
export interface VerificationSummary {
  passed: boolean;
  results: VerificationResult[];
  /** 是否至少执行了一条命令且全部通过 */
  records: Verification[];
}

/** VerificationService 构造依赖 */
export interface VerificationServiceOptions {
  workspace: WorkspaceService;
  /** 员工工作区根目录，必须经 WorkspaceService 校验 */
  workspaceRoot: string;
  /** 已登记的 DoD 命令；key 即 DoD 里写的命令名 */
  commands: Readonly<Record<string, ToolCommand>>;
  verifications: VerificationDao;
  now: () => number;
  /** 单条命令输出上限，默认 200KB */
  maxOutputBytes?: number;
  /** 落库的输出摘要上限，默认 4KB 字符 */
  excerptChars?: number;
  /** 单条命令默认超时，默认 10 分钟 */
  defaultTimeoutMs?: number;
}

/** 把输出截成适合落库的摘要；哈希始终基于完整输出 */
function excerptOf(text: string, maxChars: number): string {
  return text.length <= maxChars ? text : `${text.slice(0, maxChars)}\n…（已截断）`;
}

/** DoD 命令验证器 */
export class VerificationService {
  readonly #root: string;
  readonly #commands: Readonly<Record<string, ToolCommand>>;
  readonly #verifications: VerificationDao;
  readonly #now: () => number;
  readonly #maxOutputBytes: number;
  readonly #excerptChars: number;
  readonly #defaultTimeoutMs: number;

  constructor(options: VerificationServiceOptions) {
    this.#root = options.workspace.resolveWorkspace(options.workspaceRoot);
    this.#commands = options.commands;
    this.#verifications = options.verifications;
    this.#now = options.now;
    this.#maxOutputBytes = options.maxOutputBytes ?? 200 * 1024;
    this.#excerptChars = options.excerptChars ?? 4_000;
    this.#defaultTimeoutMs = options.defaultTimeoutMs ?? 10 * 60 * 1000;
    if (this.#maxOutputBytes <= 0 || this.#excerptChars <= 0 || this.#defaultTimeoutMs <= 0) {
      throw new Error("VerificationService 的上限参数必须为正数");
    }
  }

  /**
   * 执行一组 DoD 命令。
   *
   * 所有命令都执行完再返回（便于一次看到全部失败）；配置错误（DoD 为空、
   * 命令未登记）在第一个命令执行前抛出，避免产生半套验证记录。
   */
  async verify(workItemId: string, dod: readonly string[]): Promise<VerificationSummary> {
    if (dod.length === 0) {
      throw new VerificationError("NO_DOD", "任务没有配置 DoD，不能进入验证");
    }
    for (const name of dod) {
      if (!Object.hasOwn(this.#commands, name)) {
        throw new VerificationError("UNKNOWN_COMMAND", `DoD 命令未登记：${name}`);
      }
    }

    const results: VerificationResult[] = [];
    const records: Verification[] = [];
    for (const name of dod) {
      const command = this.#commands[name];
      if (!command) {
        // 上面的 Object.hasOwn 已保证存在；这里的检查让类型收窄，不作为运行时分支
        throw new VerificationError("UNKNOWN_COMMAND", `DoD 命令未登记：${name}`);
      }
      const startedAt = this.#now();
      const outcome = await runProcess(
        command.executable,
        command.args,
        this.#root,
        command.timeoutMs ?? this.#defaultTimeoutMs,
        this.#maxOutputBytes,
      );
      const durationMs = Math.max(0, this.#now() - startedAt);
      const output = `${outcome.stdout}${outcome.stderr}`;
      const outputSha256 = createHash("sha256").update(output, "utf8").digest("hex");
      const passed = outcome.spawnError === null && !outcome.timedOut && outcome.exitCode === 0;

      const result: VerificationResult = {
        command: name,
        status: passed ? "passed" : "failed",
        exitCode: outcome.exitCode,
        outputSha256,
        outputExcerpt: excerptOf(output, this.#excerptChars),
        truncated: outcome.truncated,
        timedOut: outcome.timedOut,
        durationMs,
      };
      results.push(result);

      records.push(
        this.#verifications.create({
          workItemId,
          command: name,
          exitCode: outcome.exitCode,
          outputSha256,
          outputExcerpt: result.outputExcerpt,
          status: result.status,
        }),
      );
    }

    return {
      passed: results.length > 0 && results.every((result) => result.status === "passed"),
      results,
      records,
    };
  }
}
