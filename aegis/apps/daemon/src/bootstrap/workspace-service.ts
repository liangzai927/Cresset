/**
 * WorkspaceService（M4a 阶段 C）
 *
 * 员工工作区的唯一入口：按 `<dataDir>/employees/<employeeId>/workspace/` 创建目录，
 * 并把"相对路径 → 绝对路径"的解析收拢到一处。所有文件工具在真正读写前都必须
 * 经过这里，避免每个工具各自实现一套路径判断。
 *
 * 安全约束（对应《M4a详细设计》§7）：
 *   - 员工 id 只允许字母、数字、下划线与连字符，禁止路径分隔符；
 *   - 工作区根目录必须真实位于 `<dataDir>/employees/` 下，symlink 指向别处会被拒绝；
 *   - 相对路径先按词法解析，再对已存在的目标做 `realpath`，防止 `..` 与 symlink 逃逸；
 *   - 写入只允许落在已存在的父目录下，父目录本身也要通过 `realpath` 校验。
 *
 * M4a 不实现容器；这里解决的是"路径不能逃出工作区"，不是完整的进程沙箱。
 */

import { closeSync, lstatSync, mkdirSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/** WorkspaceService 可区分的失败原因；工具层会映射成更细的工具错误码 */
export type WorkspaceErrorCode =
  | "INVALID_EMPLOYEE_ID"
  | "INVALID_PATH"
  | "WORKSPACE_ESCAPE"
  | "NOT_FOUND"
  | "NOT_A_DIRECTORY";

/**
 * 工作区错误。
 *
 * 用独立类型而不是普通 Error：工具层需要把"路径逃逸"与"文件不存在"分开上报，
 * 只靠中文消息匹配会在改文案时悄悄失效。
 */
export class WorkspaceError extends Error {
  /** 稳定的机器可读错误码 */
  readonly code: WorkspaceErrorCode;

  constructor(code: WorkspaceErrorCode, message: string) {
    super(message);
    this.name = "WorkspaceError";
    this.code = code;
  }
}

/** 构造 WorkspaceService 的依赖 */
export interface WorkspaceServiceOptions {
  /** Aegis 的用户数据目录；工作区固定放在其 `employees/` 子目录下 */
  dataDir: string;
}

/** 员工 id 的安全形状：UUID 也满足该规则 */
const EMPLOYEE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;

/** 判断 errno 是否为"不存在" */
function isNotFound(err: unknown): boolean {
  return (
    typeof err === "object" && err !== null && "code" in err && (err as { code?: unknown }).code === "ENOENT"
  );
}

/** 工作区服务：创建员工目录、解析并校验工作区内路径 */
export class WorkspaceService {
  readonly #dataDir: string;

  constructor(options: WorkspaceServiceOptions) {
    if (!options.dataDir || options.dataDir.trim().length === 0) {
      throw new WorkspaceError("INVALID_PATH", "dataDir 不能为空");
    }
    this.#dataDir = resolve(options.dataDir);
  }

  /**
   * 计算员工工作区的约定路径（尚未创建）。
   *
   * 只做形状校验，不访问文件系统；需要真实路径时用 `ensureWorkspace`。
   */
  pathFor(employeeId: string): string {
    this.#assertEmployeeId(employeeId);
    return join(this.#dataDir, "employees", employeeId, "workspace");
  }

  /**
   * 创建并返回员工工作区的真实路径。
   *
   * 目录以 0700 创建；如果 `employees/<id>/workspace` 已存在且是 symlink，
   * `realpath` 会落到别处，随后被"必须等于约定路径"的检查拒绝。
   */
  ensureWorkspace(employeeId: string): string {
    const target = this.pathFor(employeeId);
    const employeesDir = join(this.#dataDir, "employees");
    mkdirSync(employeesDir, { recursive: true, mode: 0o700 });

    const employeesReal = this.#employeesReal();
    const employeeDir = join(employeesDir, employeeId);
    try {
      if (lstatSync(employeeDir).isSymbolicLink()) {
        throw new WorkspaceError("WORKSPACE_ESCAPE", "员工目录不能是 symlink");
      }
    } catch (err) {
      if (!isNotFound(err)) throw err;
    }
    mkdirSync(employeeDir, { recursive: true, mode: 0o700 });
    const employeeReal = this.#realpath(employeeDir, "员工目录");
    if (employeeReal !== join(employeesReal, employeeId)) {
      throw new WorkspaceError("WORKSPACE_ESCAPE", "员工目录不是约定的真实路径");
    }

    mkdirSync(target, { recursive: true, mode: 0o700 });
    const expected = join(employeesReal, employeeId, "workspace");
    const actual = this.#realpath(target, "工作区目录");
    if (actual !== expected) {
      throw new WorkspaceError("WORKSPACE_ESCAPE", "工作区目录不是约定的真实路径");
    }
    return actual;
  }

  /**
   * 校验一个已存在的工作区根目录，并返回其真实路径。
   *
   * 接受数据库中保存的 `workspace_root`；它必须位于
   * `<dataDir>/employees/<合法 id>/workspace`，否则拒绝。
   */
  resolveWorkspace(workspaceRoot: string): string {
    if (!isAbsolute(workspaceRoot)) {
      throw new WorkspaceError("INVALID_PATH", "工作区根目录必须是绝对路径");
    }
    const actual = this.#realpath(workspaceRoot, "工作区根目录");
    const stat = statSync(actual);
    if (!stat.isDirectory()) {
      throw new WorkspaceError("NOT_A_DIRECTORY", "工作区根目录不是目录");
    }

    const employeesReal = this.#employeesReal();
    const rel = relative(employeesReal, actual);
    this.#assertInside(employeesReal, actual);
    const parts = rel.split(sep);
    if (parts.length !== 2 || parts[1] !== "workspace" || !EMPLOYEE_ID_PATTERN.test(parts[0] ?? "")) {
      throw new WorkspaceError("WORKSPACE_ESCAPE", "工作区根目录不在员工目录约定下");
    }
    return actual;
  }

  /**
   * 解析一个已存在的读取目标。
   *
   * 先拒绝绝对路径与 NUL，再按词法解析并检查是否在根目录内；最后对目标本身做
   * `realpath`，因此 symlink 指向工作区外也会被拒绝。目标不存在时抛 NOT_FOUND。
   */
  resolveRead(workspaceRoot: string, relativePath: string): string {
    const root = this.resolveWorkspace(workspaceRoot);
    const candidate = this.#candidate(root, relativePath);
    const real = this.#realpath(candidate, "读取路径");
    this.#assertInside(root, real);
    return real;
  }

  /**
   * 解析一个写入目标。
   *
   * 与读取不同，目标文件可以尚不存在，但**父目录必须已经存在**；父目录与
   * 已存在的目标文件都会经过 `realpath` 校验。这样写文件不会顺带创建目录，
   * 也不会跟随一个指向工作区外的 symlink。
   */
  resolveWrite(workspaceRoot: string, relativePath: string): string {
    const root = this.resolveWorkspace(workspaceRoot);
    if (relativePath.trim() === "" || relativePath === ".") {
      throw new WorkspaceError("INVALID_PATH", "写入路径不能为空");
    }
    const candidate = this.#candidate(root, relativePath);
    if (candidate === root) {
      throw new WorkspaceError("INVALID_PATH", "不能写入工作区根目录");
    }

    const parentReal = this.#realpath(dirname(candidate), "写入路径的父目录");
    this.#assertInside(root, parentReal);
    const final = join(parentReal, basename(candidate));
    this.#assertInside(root, final);

    try {
      const existing = this.#realpath(final, "写入目标");
      this.#assertInside(root, existing);
      return existing;
    } catch (err) {
      if (err instanceof WorkspaceError && err.code === "NOT_FOUND") return final;
      throw err;
    }
  }

  /** 把绝对路径转成工作区相对路径；目标在根目录外时抛 WORKSPACE_ESCAPE */
  relativePath(workspaceRoot: string, absolutePath: string): string {
    const root = this.resolveWorkspace(workspaceRoot);
    const target = resolve(absolutePath);
    this.#assertInside(root, target);
    return relative(root, target);
  }

  /** 读取一个小文件的前若干字节；工具层用它实现输出上限，避免整文件读入内存 */
  readPrefix(absolutePath: string, maxBytes: number): { content: string; truncated: boolean } {
    const stat = statSync(absolutePath);
    if (!stat.isFile()) {
      throw new WorkspaceError("NOT_FOUND", "读取目标不是普通文件");
    }
    const size = Number(stat.size);
    const length = Math.min(size, Math.max(0, maxBytes));
    const fd = openSync(absolutePath, "r");
    try {
      if (length === 0) return { content: "", truncated: size > 0 };
      const buffer = Buffer.alloc(length);
      const read = readSync(fd, buffer, 0, length, 0);
      return {
        content: buffer.subarray(0, read).toString("utf8"),
        truncated: size > read,
      };
    } finally {
      closeSync(fd);
    }
  }

  /** 校验员工 id 形状；不合法时抛 INVALID_EMPLOYEE_ID */
  #assertEmployeeId(employeeId: string): void {
    if (!EMPLOYEE_ID_PATTERN.test(employeeId)) {
      throw new WorkspaceError(
        "INVALID_EMPLOYEE_ID",
        `员工 id 只能包含字母、数字、下划线与连字符：${employeeId}`,
      );
    }
  }

  /** `<dataDir>/employees` 的真实路径；目录不存在时抛 NOT_FOUND */
  #employeesReal(): string {
    const actual = this.#realpath(join(this.#dataDir, "employees"), "员工根目录");
    const expected = join(this.#realpath(this.#dataDir, "数据目录"), "employees");
    // 只校验 employeeId 不够：`employees` 自己被替换成 symlink 时，
    // 所有员工工作区都会整体搬到 dataDir 之外，必须在根目录这一层拦住。
    if (actual !== expected) {
      throw new WorkspaceError("WORKSPACE_ESCAPE", "员工根目录不能是 symlink");
    }
    return actual;
  }

  /** 把相对路径转成绝对路径，并先做一次词法边界检查 */
  #candidate(root: string, relativePath: string): string {
    if (typeof relativePath !== "string" || relativePath.trim() === "") {
      throw new WorkspaceError("INVALID_PATH", "路径不能为空");
    }
    if (relativePath.includes("\0")) {
      throw new WorkspaceError("INVALID_PATH", "路径不能包含 NUL");
    }
    if (isAbsolute(relativePath)) {
      throw new WorkspaceError("INVALID_PATH", "只接受工作区内的相对路径");
    }
    const candidate = resolve(root, relativePath);
    this.#assertInside(root, candidate);
    return candidate;
  }

  /** realpath 包装：把 ENOENT 转成稳定的 NOT_FOUND */
  #realpath(path: string, label: string): string {
    try {
      return realpathSync(path);
    } catch (err) {
      if (isNotFound(err)) {
        throw new WorkspaceError("NOT_FOUND", `${label}不存在：${path}`);
      }
      throw err;
    }
  }

  /** 目标必须等于 root 或位于其下；不满足时抛 WORKSPACE_ESCAPE */
  #assertInside(root: string, target: string): void {
    if (target === root) return;
    const rel = relative(root, target);
    if (rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new WorkspaceError("WORKSPACE_ESCAPE", "路径逃出了工作区");
    }
  }
}
