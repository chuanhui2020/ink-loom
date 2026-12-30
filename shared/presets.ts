import type { Effort, ModelCaps, ModelPrice, Protocol, Region } from "./types";

/**
 * 内置的供应商和模型。参数和价格查自各家官方文档（2026-12-28），价格会变，管理员可以改。
 * 官方文档没写明价格或参数的不猜：价格填 0，界面会提示补上。
 */
export type ModelPreset = { modelName: string; label: string; note: string; caps: ModelCaps; price: ModelPrice };
export type ProviderPreset = {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  region: Region;
  keyHelp: string;
  models: ModelPreset[];
};

const ALL: Effort[] = ["low", "medium", "high", "xhigh", "max"];
// GPT-6.x 在 Chat Completions 接口上最高到 xhigh
const GPT: Effort[] = ["low", "medium", "high", "xhigh"];
const M = 1_000_000;

const claude = (thinking: ModelCaps["thinking"]): ModelCaps => ({ contextWindow: M, maxOutput: 128_000, thinking, efforts: ALL, sampling: false });
const gpt = (thinking: ModelCaps["thinking"]): ModelCaps => ({ contextWindow: 1_050_000, maxOutput: 128_000, thinking, efforts: GPT, sampling: false });
/** OpenAI 输入超过 272K 后，输入翻倍、输出 1.5 倍 */
const gptPrice = (input: number, cacheRead: number, output: number): ModelPrice => ({
  input, output, cacheRead, cacheWrite: input * 1.25,
  long: { above: 272_000, input: input * 2, output: output * 1.5, cacheRead: cacheRead * 2, cacheWrite: input * 2.5 },
});

const ASTRA: ModelPreset = { modelName: "gpt-6.3-astra", label: "GPT-6.3 Astra", note: "最强，也最贵", caps: { ...gpt("always"), maxInput: 922_000 }, price: gptPrice(8, 0.4, 40) };

/** 填的人可能只粘贴域名，也可能粘贴完整的接口地址，统一成 SDK 要的 https://…/v1 */
export function relayBaseUrl(address: string): string {
  const typed = address.trim();
  const url = /^[a-z][a-z\d+.-]*:\/\//i.test(typed) ? typed : `https://${typed}`;
  const root = url.replace(/[?#].*$/, "").replace(/\/+$/, "").replace(/\/(chat\/completions|responses|messages|models)$/, "").replace(/\/v1$/, "");
  return `${root}/v1`;
}

export const PROVIDER_PRESETS: ProviderPreset[] = [
  { id: "sub2api", name: "sub2api 反向代理", protocol: "openai", baseUrl: "", region: "auto", keyHelp: "在 sub2api 后台创建，分组要选 GPT 的", models: [ASTRA] },
  {
    id: "anthropic",
    name: "Anthropic（Claude）",
    protocol: "anthropic",
    baseUrl: "https://api.anthropic.com",
    region: "us",
    keyHelp: "在 platform.claude.com 创建",
    models: [
      { modelName: "claude-opus-5-6", label: "Claude Opus 5.6", note: "写正文首选", caps: claude("always"), price: { input: 4, output: 20, cacheRead: 0.2, cacheWrite: 5 } },
      { modelName: "claude-fable-5-2", label: "Claude Fable 5.2", note: "最强，也最贵", caps: claude("always"), price: { input: 8, output: 40, cacheRead: 0.2, cacheWrite: 10 } },
      { modelName: "claude-sonnet-5-6", label: "Claude Sonnet 5.6", note: "价格折中", caps: claude("always"), price: { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 } },
      {
        modelName: "claude-haiku-5-5", label: "Claude Haiku 5.5", note: "便宜，适合写摘要", caps: claude("optional"),
        price: { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0.125, long: { above: 100_000, input: 0.5, output: 2.5, cacheRead: 0.05, cacheWrite: 0.625 } },
      },
    ],
  },
  {
    id: "openai",
    name: "OpenAI（GPT）",
    protocol: "openai",
    baseUrl: "https://api.openai.com/v1",
    region: "us",
    keyHelp: "在 platform.openai.com 创建",
    models: [
      ASTRA,
      { modelName: "gpt-6.2-sol", label: "GPT-6.2 Sol", note: "写正文首选", caps: gpt("always"), price: gptPrice(2, 0.1, 10) },
      { modelName: "gpt-6.1-terra", label: "GPT-6.1 Terra", note: "价格折中", caps: gpt("optional"), price: gptPrice(1, 0.05, 5) },
      { modelName: "gpt-6-luna", label: "GPT-6 Luna", note: "便宜，适合写摘要", caps: gpt("optional"), price: gptPrice(0.1, 0.01, 0.5) },
    ],
  },
  {
    id: "deepseek",
    name: "DeepSeek",
    protocol: "openai",
    baseUrl: "https://api.deepseek.com",
    region: "apac",
    keyHelp: "在 platform.deepseek.com 创建",
    models: [
      // 分高峰和非高峰两档，这里填高峰价，预估只会偏高
      { modelName: "deepseek-v4-pro", label: "DeepSeek V4 Pro", note: "写正文", caps: { contextWindow: M, maxOutput: 384_000, thinking: "optional", efforts: ["low", "high", "max"], sampling: true }, price: { input: 1.32, output: 3.96, cacheRead: 0.044, cacheWrite: 1.32 } },
      { modelName: "deepseek-flash", label: "DeepSeek Flash", note: "便宜，适合写摘要", caps: { contextWindow: M, maxOutput: 384_000, thinking: "optional", efforts: ["low", "high", "max"], sampling: true }, price: { input: 0.3, output: 1.2, cacheRead: 0.006, cacheWrite: 0.3 } },
    ],
  },
  {
    id: "kimi",
    name: "Kimi（月之暗面）",
    protocol: "openai",
    baseUrl: "https://api.moonshot.ai/v1",
    region: "apac",
    keyHelp: "在 platform.kimi.ai 创建。国内账号把地址改成 api.moonshot.cn",
    models: [
      { modelName: "kimi-k3.1-pro", label: "Kimi K3.1 Pro", note: "写正文，价格需自己填", caps: { contextWindow: M, maxOutput: 131_072, thinking: "always", efforts: ["low", "high", "max"], sampling: false }, price: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 } },
    ],
  },
  { id: "qwen", name: "通义千问", protocol: "openai", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1", region: "apac", keyHelp: "在阿里云百炼控制台创建", models: [] },
  { id: "doubao", name: "豆包（火山方舟）", protocol: "openai", baseUrl: "https://ark.cn-beijing.volces.com/api/v3", region: "apac", keyHelp: "在火山方舟控制台创建", models: [] },
  { id: "openrouter", name: "OpenRouter（聚合多家）", protocol: "openai", baseUrl: "https://openrouter.ai/api/v1", region: "us", keyHelp: "在 openrouter.ai 创建", models: [] },
  { id: "custom", name: "其他兼容接口", protocol: "openai", baseUrl: "", region: "auto", keyHelp: "向服务商索取", models: [] },
];

/** 不认识的模型用的保守参数 */
export const DEFAULT_CAPS: ModelCaps = { contextWindow: 128_000, maxOutput: 8_000, thinking: "none", efforts: [], sampling: true };
export const DEFAULT_PRICE: ModelPrice = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
