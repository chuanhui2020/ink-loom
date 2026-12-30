import type { ModelPrice, Usage } from "./types";

// 按十分之一 token 计算，截取历史与估算整段时使用同一规则。
const tenths = (unit: number) => unit > 0x2e7f ? 13 : 4;

/** 粗估 token 数，宁多勿少。实际用量以模型返回的为准 */
export function estimateTokens(text: string): number {
  let total = 0;
  for (let i = 0; i < text.length; i++) total += tenths(text.charCodeAt(i));
  return Math.ceil(total / 10);
}

/** 截取能放下的最长结尾，避免割断代理对。 */
export function tokenTail(text: string, limit: number): string {
  let at = text.length;
  let left = limit * 10;
  while (at > 0 && (left -= tenths(text.charCodeAt(at - 1))) >= 0) at--;
  return text.slice(at).replace(/^[\uDC00-\uDFFF]/, "");
}

export const ZERO_USAGE: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
export const addUsage = (a: Usage, b: Usage): Usage => ({
  input: a.input + b.input,
  output: a.output + b.output,
  cacheRead: a.cacheRead + b.cacheRead,
  cacheWrite: a.cacheWrite + b.cacheWrite,
});

/** 一次模型调用的花费，单位是百万分之一美元。每次调用单独算，因为长输入会整单换价 */
export function costMicros(usage: Usage, price: ModelPrice): number {
  const totalInput = usage.input + usage.cacheRead + usage.cacheWrite;
  const rate = price.long && totalInput > price.long.above ? price.long : price;
  return Math.ceil(
    usage.input * rate.input + usage.output * rate.output + usage.cacheRead * rate.cacheRead + usage.cacheWrite * rate.cacheWrite,
  );
}
