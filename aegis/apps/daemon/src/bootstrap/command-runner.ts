/**
 * 固定命令执行器（M4a 阶段 C/D 共用）
 *
 * ToolBroker 的 `cmd.run` 与 VerificationService 的 DoD 命令都必须走这里：
 * 不经过 shell、固定 cwd、最小环境变量、超时与输出上限硬杀进程。
 * 放在独立模块是为了让验证与工具执行共享同一套安全边界，而不是各写一份。
 */
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";

/** 一次进程执行的结果；超时/输出超限也通过标志返回，不抛错 */
export interface ProcessOutcome {
  stdout: string;
  stderr: string;
  exitCode: number | null;
  signal: NodeJS.Signals | null;
  truncated: boolean;
  timedOut: boolean;
  spawnError: Error | null;
}

/**
 * 用 execFile 语义执行固定命令。
 *
 * `timeoutMs` 到期或输出超过 `maxOutputBytes` 时立即 SIGKILL，
 * 避免一个疯狂打印/卡死的进程拖垮常驻 daemon。
 */
export function runProcess(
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
