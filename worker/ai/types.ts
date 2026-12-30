import type { ManifestItem, ModelCaps, ModelParams, ModelPrice, Protocol, Region, Usage } from "../../shared/types";

/** 任务创建时给模型拍的快照。之后改配置不影响正在跑的任务。 */
export type ModelSnapshot = {
  providerId: string;
  providerName: string;
  protocol: Protocol;
  baseUrl: string;
  region: Region;
  modelName: string;
  label: string;
  caps: ModelCaps;
  price: ModelPrice;
  params: ModelParams;
};

/** 任务带了哪些上下文，只记标题和大小，不记全文 */
// 早期的任务只有发出去的条目，没有 included 和 pinned。
export type ContextManifest = (Omit<ManifestItem, "included" | "pinned"> & Partial<Pick<ManifestItem, "included" | "pinned">>)[];

export type ChatMessage = { role: "user" | "assistant"; content: string };

export type ModelRequest = {
  /** 稳定的内容放前面的块，用来命中提示词缓存 */
  system: string[];
  messages: ChatMessage[];
  maxOutput: number;
};

/** 适配层对上只输出这四种事件 */
export type ModelEvent =
  | { type: "text"; text: string }
  | { type: "thinking" }
  | { type: "usage"; usage: Usage }
  | { type: "end"; reason: "stop" | "length" | "refusal" | "other"; detail?: string };
