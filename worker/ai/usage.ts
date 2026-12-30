import { estimateTokens } from "../../shared/tokens";
import type { ContextUsage, Job, Usage } from "../../shared/types";

/** 有些兼容接口只报了输出或缓存。按字段补算，缺一轮实际输入的任务不能用于估算校准。 */
export function callUsage(usage: Usage | null, inputTokens: number, output: string) {
  const valid = (n: number | undefined): n is number => n !== undefined && Number.isSafeInteger(n) && n >= 0;
  const cacheRead = valid(usage?.cacheRead) ? usage.cacheRead : 0;
  const cacheWrite = valid(usage?.cacheWrite) ? usage.cacheWrite : 0;
  const cached = cacheRead + cacheWrite;
  const known = valid(usage?.input) && (usage.input + cached > 0) && valid(usage.cacheRead) && valid(usage.cacheWrite);
  const input = known ? usage.input : Math.max(0, inputTokens - cached);
  const guessed = estimateTokens(output);
  const reported = usage?.output;
  const outputKnown = valid(reported) && reported >= guessed / 3;
  return {
    used: { input, cacheRead, cacheWrite, output: outputKnown ? reported : guessed },
    actual: known ? input + cached : undefined,
    estimated: !known || !outputKnown,
  };
}

type Sample = Pick<Job, "status" | "modelLabel" | "usage" | "summaryResult"> & { providerName: string };

/** 用相同任务的合计输入比较，长短任务按实际 token 数加权。缺失用量不能拿估算和自己比较。 */
export function contextUsage(jobs: Sample[]) {
  const models = new Map<string, ContextUsage>();
  for (const { status, modelLabel, providerName, usage, summaryResult } of jobs) {
    if (status !== "done") continue;
    const key = JSON.stringify([providerName, modelLabel]);
    const row = models.get(key) ?? {
      modelLabel, providerName, compared: 0, estimated: 0, actual: 0,
      summaries: 0, invalid: 0, budget: 0, storyChanged: 0,
    };
    const actual = usage.input + usage.cacheRead + usage.cacheWrite;
    if (usage.inputEstimated === false && usage.estimatedInput && actual > 0) {
      row.compared++;
      row.estimated += usage.estimatedInput;
      row.actual += actual;
    }
    // 未采用的摘要无法判断提取是否成功。卷摘要也不需要提取。
    if (summaryResult && summaryResult !== "skipped" && summaryResult !== "saved") {
      row.summaries++;
      if (summaryResult === "invalid" || summaryResult === "budget" || summaryResult === "storyChanged") row[summaryResult]++;
    }
    if (row.compared || row.summaries) models.set(key, row);
  }
  return [...models.values()];
}
