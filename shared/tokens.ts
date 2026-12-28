import type { ModelPrice, Usage } from "./types";

/** 粗估 token 数，宁多勿少。实际用量以模型返回的为准 */
export function estimateTokens(text: string): number {
  let wide = 0;
  for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x2e7f) wide++;
  return Math.ceil(wide * 1.3 + (text.length - wide) * 0.4);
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
