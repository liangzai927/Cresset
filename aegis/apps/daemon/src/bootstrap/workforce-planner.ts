/**
 * 员工执行计划生成器（M4a 阶段 E）
 *
 * 把任务、岗位边界与可用工具交给模型，要求它只返回结构化计划 JSON。
 * 这里只做**格式解析**；工具是否允许、步骤数、DoD 是否被改写由
 * `ExecutionLoop` 再校验一遍 —— 模型输出永远不被信任为最终裁决。
 *
 * 数据边界：任务描述与岗位信息可能包含用户内容，统一走 `LlmService`
 * 的脱敏网关；来源标记为 `team-doc`（L1），命中敏感信息时由网关拒绝外发。
 */

import type { ExecutionPlan, Planner, PlannerContext } from "./execution-loop.js";
import type { LlmService } from "./llm-service.js";

/** 单次计划允许的最大步骤数；与 ExecutionLoop 默认上限一致 */
const MAX_STEPS = 50;

/** 计划解析失败；消息会进入任务 last_error，必须可读 */
export class PlannerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PlannerError";
  }
}

/** 把模型文本解析成计划；只接受 `{steps:[{kind:"tool",tool,args}]}` */
export function parsePlanText(text: string, context: PlannerContext): ExecutionPlan {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) throw new PlannerError("模型没有返回 JSON 计划");
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new PlannerError("模型返回的计划不是合法 JSON");
  }
  if (typeof raw !== "object" || raw === null || !("steps" in raw)) {
    throw new PlannerError("计划缺少 steps 数组");
  }
  const steps = (raw as { steps: unknown }).steps;
  if (!Array.isArray(steps) || steps.length === 0) throw new PlannerError("计划步骤为空");
  if (steps.length > MAX_STEPS) throw new PlannerError(`计划步骤超过上限 ${MAX_STEPS}`);

  const parsed = steps.map((step, index) => {
    if (typeof step !== "object" || step === null) {
      throw new PlannerError(`第 ${index + 1} 步不是对象`);
    }
    const record = step as Record<string, unknown>;
    if (record.kind !== "tool") throw new PlannerError(`第 ${index + 1} 步不是工具调用`);
    if (typeof record.tool !== "string" || !record.tool.trim()) {
      throw new PlannerError(`第 ${index + 1} 步缺少工具名`);
    }
    const args = record.args ?? {};
    if (typeof args !== "object" || args === null || Array.isArray(args)) {
      throw new PlannerError(`第 ${index + 1} 步的 args 必须是对象`);
    }
    return { kind: "tool" as const, tool: record.tool.trim(), args };
  });

  // DoD 由任务决定，模型无权改写；ExecutionLoop 还会再比对一次。
  return { steps: parsed, expectedDod: [...context.dod] };
}

/** 组装提示词；明确列出可用工具与 DoD，避免模型臆造能力 */
function buildPrompt(context: PlannerContext): string {
  const role = context.role;
  const tools = context.allowedTools.length > 0 ? context.allowedTools.join(", ") : "（无可用工具）";
  const dod = context.dod.length > 0 ? context.dod.join(", ") : "（无 DoD）";
  return [
    "你是 Aegis 的桌面员工，需要把任务拆成可执行的最小步骤。",
    "只返回 JSON，不要解释、不要 Markdown 代码块。",
    '格式：{"steps":[{"kind":"tool","tool":"工具名","args":{}}]}',
    "规则：",
    "1. steps 必须非空，每步 kind 只能是 tool。",
    "2. tool 必须从「可用工具」中原样选择，不能臆造。",
    "3. 先用 fs.list / fs.read 了解工作区，再决定是否写入。",
    "4. 不要尝试访问工作区外的路径。",
    "5. DoD 是验收标准，你无法修改；请在计划中安排必要的命令或文件产出。",
    "",
    `岗位：${role?.name ?? "未知"}`,
    `岗位职责：${(role?.scope ?? []).join("；") || "未声明"}`,
    `禁止事项：${(role?.prohibited ?? []).join("；") || "未声明"}`,
    `可用工具：${tools}`,
    `DoD：${dod}`,
    "",
    `任务标题：${context.workItem.title}`,
    `任务说明：${context.workItem.brief.slice(0, 8_000) || "（无）"}`,
  ].join("\n");
}

/** 用 LLM 生成计划的 Planner；模型不可用时抛出可读错误 */
export function createLlmPlanner(llm: LlmService): Planner {
  return async (context: PlannerContext): Promise<ExecutionPlan> => {
    const result = await llm.completeForPlanning(buildPrompt(context));
    if (!result.ok) throw new PlannerError(result.reason);
    return parsePlanText(result.text, context);
  };
}
