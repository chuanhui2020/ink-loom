import Anthropic from "@anthropic-ai/sdk";
import OpenAI from "openai";
import type { Usage } from "../../shared/types";
import { ModelError } from "./errors";
import type { ModelEvent, ModelRequest, ModelSnapshot } from "./types";

/**
 * 每个协议一个函数，对上只输出四种事件。
 * 只发送这个模型接受的参数；重试由任务运行器统一做，所以 SDK 自带的重试关掉。
 */
export function streamModel(model: ModelSnapshot, apiKey: string, request: ModelRequest, signal: AbortSignal, reply = noReply()): AsyncGenerator<ModelEvent> {
  return model.protocol === "anthropic" ? streamAnthropic(model, apiKey, request, signal, reply) : streamOpenAI(model, apiKey, request, signal, reply);
}

/** 对方这一次实际回了什么。SDK 会把报错改写得面目全非，失败记录要的是原文 */
export type Reply = { status: number | null; requestId: string | null; body: string };
export const noReply = (): Reply => ({ status: null, requestId: null, body: "" });

const REQUEST_IDS = ["x-request-id", "request-id", "x-oneapi-request-id", "cf-ray"];
/** 发请求，把状态码、请求编号记进 reply，再交给 read 处理内容 */
const watch = (reply: Reply, read: (res: Response, reply: Reply) => Promise<Response>) => async (url: RequestInfo | URL, init?: RequestInit) => {
  const res = await fetch(url, init);
  reply.status = res.status;
  reply.requestId = REQUEST_IDS.map((name) => res.headers.get(name)).find(Boolean) ?? null;
  return read(res, reply);
};
const isPage = (res: Response) => (res.headers.get("content-type") ?? "").includes("text/html");
/** 网页只留看得见的文字，比如“502 Bad Gateway” */
const pageText = (html: string) => html.replace(/<(script|style)[\s\S]*?<\/\1>/gi, " ").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

async function keepBody(res: Response, reply: Reply): Promise<Response> {
  if (res.ok) return res;
  const text = await res.text();
  reply.body = isPage(res) ? pageText(text) : text;
  return new Response(text, res);
}

const CALL_TIMEOUT = 10 * 60 * 1000;

const anthropicClient = (model: Pick<ModelSnapshot, "baseUrl">, apiKey: string, reply: Reply) =>
  new Anthropic({ apiKey, authToken: null, baseURL: model.baseUrl, maxRetries: 0, timeout: CALL_TIMEOUT, fetch: watch(reply, keepBody) });
const openaiClient = (model: Pick<ModelSnapshot, "baseUrl">, apiKey: string, reply: Reply) =>
  new OpenAI({ apiKey, baseURL: model.baseUrl, maxRetries: 0, timeout: CALL_TIMEOUT, fetch: watch(reply, readable) });

/**
 * SDK 只认 { error: { message } } 这种报错。sub2api 之类的中转站会直接回 { code, message }，
 * 地址填错时还会回一个网页，也有状态码写着 200、内容却是报错的，都整理成 SDK 能读出原因的样子。
 */
export async function readable(res: Response, reply = noReply()): Promise<Response> {
  const failed = (status: number, error: Record<string, unknown>) => {
    const headers = new Headers({ "content-type": "application/json" });
    const wait = res.headers.get("retry-after");
    if (wait) headers.set("retry-after", wait);
    return new Response(JSON.stringify({ error }), { status, headers });
  };
  if (isPage(res)) {
    reply.body = pageText(await res.text());
    return failed(res.ok ? 404 : res.status, { message: `对方返回了一个网页（HTTP ${res.status}）`, code: "html_page" });
  }
  const isJson = (res.headers.get("content-type") ?? "").includes("json");
  if (res.ok && !isJson) return res;
  const text = await res.clone().text();
  let body: { error?: unknown; message?: unknown; code?: unknown } | null = null;
  try {
    if (isJson) body = JSON.parse(text);
  } catch {
    // 不是合法的 JSON，原样交给 SDK
  }
  const plain = body && !body.error && typeof body.message === "string" ? { message: body.message, code: body.code } : null;
  if (res.ok) {
    const error: Record<string, unknown> | null = body?.error ? (typeof body.error === "object" ? (body.error as Record<string, unknown>) : { message: String(body.error) }) : plain;
    if (!error) return res;
    reply.body = text;
    const code = Number(error.status ?? error.code);
    return failed(code >= 400 && code < 600 ? code : 502, error);
  }
  reply.body = text;
  return plain ? failed(res.status, plain) : res;
}

async function* streamAnthropic(model: ModelSnapshot, apiKey: string, request: ModelRequest, signal: AbortSignal, reply: Reply): AsyncGenerator<ModelEvent> {
  const { caps, params } = model;
  const off = caps.thinking === "optional" && params.thinking === false;
  // 关闭思考时最高只能用到 high
  const effort = off && (params.effort === "xhigh" || params.effort === "max") ? "high" : params.effort;
  const stream = await anthropicClient(model, apiKey, reply).messages.create(
    {
      model: model.modelName,
      max_tokens: request.maxOutput,
      // 每一块都比后一块更稳定，各设一个缓存点
      system: request.system.map((text) => ({ type: "text" as const, text, cache_control: { type: "ephemeral" as const } })),
      messages: request.messages,
      ...(caps.thinking === "optional" ? { thinking: off ? { type: "disabled" as const } : { type: "adaptive" as const } } : {}),
      ...(effort && caps.efforts.includes(effort) ? { output_config: { effort } } : {}),
      ...(caps.sampling && params.temperature !== undefined ? { temperature: params.temperature } : {}),
      stream: true,
    },
    { signal },
  );

  const usage: Usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
  let ended = false;
  for await (const event of stream) {
    if (event.type === "message_start") {
      const u = event.message.usage;
      usage.input = u.input_tokens;
      usage.output = u.output_tokens;
      usage.cacheRead = u.cache_read_input_tokens ?? 0;
      usage.cacheWrite = u.cache_creation_input_tokens ?? 0;
      yield { type: "usage", usage: { ...usage } };
    } else if (event.type === "content_block_start") {
      if (event.content_block.type === "thinking" || event.content_block.type === "redacted_thinking") yield { type: "thinking" };
    } else if (event.type === "content_block_delta") {
      if (event.delta.type === "text_delta") yield { type: "text", text: event.delta.text };
      else if (event.delta.type === "thinking_delta" || event.delta.type === "signature_delta") yield { type: "thinking" };
    } else if (event.type === "message_delta") {
      const u = event.usage;
      usage.output = u.output_tokens;
      usage.input = u.input_tokens ?? usage.input;
      usage.cacheRead = u.cache_read_input_tokens ?? usage.cacheRead;
      usage.cacheWrite = u.cache_creation_input_tokens ?? usage.cacheWrite;
      yield { type: "usage", usage: { ...usage } };
      const reason = event.delta.stop_reason;
      if (reason) {
        ended = true;
        if (reason === "refusal") yield { type: "end", reason: "refusal", detail: event.delta.stop_details?.explanation ?? undefined };
        else if (reason === "end_turn" || reason === "stop_sequence") yield { type: "end", reason: "stop" };
        else if (reason === "max_tokens" || reason === "model_context_window_exceeded") yield { type: "end", reason: "length" };
        else yield { type: "end", reason: "other", detail: reason };
      }
    }
  }
  if (!ended && !signal.aborted) throw new ModelError("transient", "连接在写完之前断开了");
}

type Dialect = "openai" | "deepseek" | "kimi" | "qwen" | "openrouter" | "generic";
export function dialectOf(baseUrl: string): Dialect {
  const host = new URL(baseUrl).hostname;
  if (host === "api.openai.com" || host.endsWith(".api.openai.com")) return "openai";
  if (host.endsWith("deepseek.com")) return "deepseek";
  if (host.includes("moonshot")) return "kimi";
  if (host.includes("dashscope")) return "qwen";
  if (host.endsWith("openrouter.ai")) return "openrouter";
  return "generic";
}

/** 各家"兼容接口"不一样的那部分：输出上限叫什么、思考怎么开关 */
export function openaiParams(model: ModelSnapshot, maxOutput: number): Record<string, unknown> {
  const { caps, params } = model;
  const dialect = dialectOf(model.baseUrl);
  const off = caps.thinking === "optional" && params.thinking === false;
  const out: Record<string, unknown> = {
    [dialect === "openai" || dialect === "kimi" ? "max_completion_tokens" : "max_tokens"]: maxOutput,
  };
  if (caps.sampling && params.temperature !== undefined) out.temperature = params.temperature;
  const effort = params.effort && caps.efforts.includes(params.effort) ? params.effort : undefined;
  if (off) {
    if (dialect === "openai") out.reasoning_effort = "none";
    else if (dialect === "deepseek") out.thinking = { type: "disabled" };
    else if (dialect === "qwen") out.enable_thinking = false;
    else if (dialect === "openrouter") out.reasoning = { enabled: false };
  } else {
    if (caps.thinking === "optional" && dialect === "qwen") out.enable_thinking = true;
    if (effort) {
      if (dialect === "openrouter") out.reasoning = { effort };
      else out.reasoning_effort = effort;
    }
  }
  return out;
}

async function* streamOpenAI(model: ModelSnapshot, apiKey: string, request: ModelRequest, signal: AbortSignal, reply: Reply): AsyncGenerator<ModelEvent> {
  const body = {
    model: model.modelName,
    messages: [{ role: "system" as const, content: request.system.join("\n\n") }, ...request.messages],
    stream: true as const,
    stream_options: { include_usage: true },
    ...openaiParams(model, request.maxOutput),
  };
  const stream = await openaiClient(model, apiKey, reply).chat.completions.create(body as OpenAI.ChatCompletionCreateParamsStreaming, { signal });

  let ended = false;
  let refusal = "";
  for await (const chunk of stream) {
    const choice = chunk.choices?.[0];
    // reasoning_content 和 reasoning 是各家加的字段，SDK 的类型里没有
    const delta = choice?.delta as (OpenAI.ChatCompletionChunk.Choice.Delta & { reasoning_content?: string; reasoning?: string }) | undefined;
    if (delta?.reasoning_content || delta?.reasoning) yield { type: "thinking" };
    if (delta?.content) yield { type: "text", text: delta.content };
    if (delta?.refusal) refusal += delta.refusal;
    if (choice?.finish_reason) {
      ended = true;
      const reason = choice.finish_reason as string;
      if (refusal || reason === "content_filter" || reason === "sensitive") yield { type: "end", reason: "refusal", detail: refusal || undefined };
      else if (reason === "stop") yield { type: "end", reason: "stop" };
      else if (reason === "length") yield { type: "end", reason: "length" };
      else yield { type: "end", reason: "other", detail: reason };
    }
    if (chunk.usage) {
      const u = chunk.usage as OpenAI.CompletionUsage & { prompt_cache_hit_tokens?: number };
      const cacheRead = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
      const cacheWrite = u.prompt_tokens_details?.cache_write_tokens ?? 0;
      yield { type: "usage", usage: { input: Math.max(0, u.prompt_tokens - cacheRead - cacheWrite), output: u.completion_tokens, cacheRead, cacheWrite } };
    }
  }
  if (!ended && !signal.aborted) throw new ModelError("transient", "连接在写完之前断开了");
}

export type DiscoveredModel = { modelName: string; label: string; contextWindow?: number; maxInput?: number; maxOutput?: number; input?: number; output?: number };

/** 向供应商要模型列表。能拿到多少参数取决于各家返回什么 */
export async function listModels(model: Pick<ModelSnapshot, "protocol" | "baseUrl">, apiKey: string, reply = noReply()): Promise<DiscoveredModel[]> {
  const found: DiscoveredModel[] = [];
  if (model.protocol === "anthropic") {
    for await (const m of anthropicClient(model, apiKey, reply).models.list({ limit: 100 })) {
      found.push({ modelName: m.id, label: m.display_name, contextWindow: m.max_input_tokens ?? undefined, maxInput: m.max_input_tokens ?? undefined, maxOutput: m.max_tokens ?? undefined });
      if (found.length >= 500) break;
    }
    return found;
  }
  type Extended = OpenAI.Model & {
    name?: string; context_length?: number; top_provider?: { max_completion_tokens?: number | null }; pricing?: { prompt?: string; completion?: string };
  };
  for await (const item of openaiClient(model, apiKey, reply).models.list()) {
    const m = item as Extended;
    // OpenRouter 按单个 token 报价；-1 表示动态路由，没有固定价
    const perMillion = (value?: string) => (value !== undefined && Number(value) >= 0 ? Number((Number(value) * 1_000_000).toFixed(4)) : undefined);
    found.push({
      modelName: m.id,
      label: m.name ?? m.id,
      contextWindow: m.context_length,
      maxOutput: m.top_provider?.max_completion_tokens ?? undefined,
      input: perMillion(m.pricing?.prompt),
      output: perMillion(m.pricing?.completion),
    });
    if (found.length >= 1000) break;
  }
  return found;
}
