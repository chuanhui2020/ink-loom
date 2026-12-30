import { estimateTokens, tokenTail } from "../../shared/tokens";
import type { ModelCaps } from "../../shared/types";

import { ModelError } from "./errors";
import type { ChatMessage } from "./types";

export class ContextOverflow extends Error {}

/** 把条目之间的空行也算进去，不能在选完材料后才加一批没算过的标题和分隔符。 */
export const itemTokens = (text: string) => estimateTokens(text) + 1;

/** 预留协议和估算误差；小窗口下先缩小过宽的输出预留，必需内容仍放不下就不发请求。 */
export function promptLimits(caps: ModelCaps, desiredOutput: number, required: number, budget = Infinity) {
  const window = caps.contextWindow - Math.min(2000, Math.ceil(caps.contextWindow / 10));
  const maxOutput = Math.min(caps.maxOutput, desiredOutput, Math.max(500, window - Math.max(required, Math.min(4000, Math.floor(window / 2)))));
  const budgetTokens = Math.min(budget, caps.maxInput ?? Infinity, window - maxOutput);
  if (required > budgetTokens) {
    throw new ContextOverflow(`必需内容约 ${required} token，超过本次输入上限 ${budgetTokens} token。请缩短内容、调整上下文预算或换用更大窗口的模型。`);
  }
  return { budgetTokens, maxOutput };
}

/** 逐段写、补写和断点续写会再次发送已写内容。超限时保留最近的文字，不能截断用户指令。 */
export function fitMessages(system: string[], messages: ChatMessage[], limit: number) {
  const size = () => estimateTokens([...system, ...messages.map((m) => m.content)].join("\n\n"));
  const tokens = size();
  if (tokens <= limit) return tokens;
  const history = messages.find((m) => m.role === "assistant");
  const available = history ? limit - tokens + estimateTokens(history.content) - 1 : 0;
  if (!history || available < 4) throw new ModelError("bad_request", "输入上限放不下续写需要的内容，请减少发送的材料或换个模型。");
  history.content = tokenTail(history.content, available);
  return size();
}
