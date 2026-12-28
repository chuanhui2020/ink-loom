import type { FailureKind } from "../../shared/types";

/** 模型调用的失败，已经分好类 */
export class ModelError extends Error {
  constructor(
    readonly kind: FailureKind,
    message: string,
    /** 给作者看的说法。Key、地址和额度归管理员管，厂商的原话只给管理员看 */
    readonly forAuthor: string = message,
    /** 厂商要求等多久再试，毫秒 */
    readonly retryAfter: number | null = null,
  ) {
    super(message);
  }
  get retryable() {
    return this.kind === "transient";
  }
}

type SdkError = { status?: number; code?: unknown; type?: unknown; message?: string; name?: string; headers?: unknown; error?: unknown };

const header = (headers: unknown, name: string): string | null => {
  if (headers instanceof Headers) return headers.get(name);
  const value = (headers as Record<string, unknown> | undefined)?.[name];
  return typeof value === "string" ? value : null;
};

const ASK_ADMIN = "请告诉管理员，或先换一个模型";

/** 把两家 SDK 抛的错误归到同一套分类。两家的错误对象都带 status 和 message */
export function classifyError(error: unknown): ModelError {
  if (error instanceof ModelError) return error;
  const e = (error ?? {}) as SdkError;
  const raw = String(e.message ?? error).replace(/\s+/g, " ").slice(0, 300);
  const text = `${raw} ${String(e.code ?? "")} ${String(e.type ?? "")}`.toLowerCase();
  const status = typeof e.status === "number" ? e.status : 0;

  if (/unsupported_country|country, region, or territory|not available in your (country|region)|unsupported.{0,20}region/.test(text)) {
    return new ModelError("region", "厂商不接受从这个地区发起的请求。可以在模型设置里把这家的运行地区改成美国再试；如果你所在的地区本来就不在厂商的服务范围内，改了也可能没用", `厂商不接受从这个地区发起的请求。${ASK_ADMIN}`);
  }
  // 网关自己出错（5xx）时也常回一个网页，那种留给后面当临时故障重试
  if (/html_page/.test(text) && status < 500 && status !== 429) {
    return status === 403
      ? new ModelError("auth", "请求被对方网站的防护拦下了，没有到达模型接口。请让中转站放行来自 Cloudflare Workers 的请求", `这个模型现在连不上。${ASK_ADMIN}`)
      : new ModelError("not_found", "这个地址打开的是网页，不是模型接口。请检查接口地址", `这个模型现在用不了。${ASK_ADMIN}`);
  }
  if (/insufficient_quota|insufficient (account )?balance|no active subscription|credit balance is too low|exceeded_current_quota|arrearage/.test(text) || status === 402) {
    return new ModelError("quota", `账户余额不足或额度用完了：${raw}`, `这个模型的额度用完了。${ASK_ADMIN}`);
  }
  if (/content_policy|content_filter|content exists risk|data_inspection_failed|sensitive_?words?|high risk/.test(text)) {
    return new ModelError("refused", `厂商的内容审核没有通过：${raw}`);
  }
  if (status === 401 || status === 403) return new ModelError("auth", `API Key 无效或没有权限：${raw}`, `这个模型的接入信息失效了。${ASK_ADMIN}`);
  if (status === 404) return new ModelError("not_found", `找不到这个模型，请检查模型名和接口地址：${raw}`, `这个模型现在用不了。${ASK_ADMIN}`);
  if (status === 408 || status === 409 || status === 429 || status >= 500 || status === 0) {
    const seconds = Number(header(e.headers, "retry-after"));
    const label = status === 429 ? "厂商限流" : status === 529 || /overloaded/.test(text) ? "厂商过载" : status ? `厂商服务异常（${status}）` : e.error ? "厂商写到一半报错" : "连不上厂商";
    return new ModelError("transient", `${label}：${raw}`, `${label}。请过一会儿再试，或先换一个模型`, Number.isFinite(seconds) && seconds > 0 ? seconds * 1000 : null);
  }
  return new ModelError("bad_request", `厂商拒绝了请求参数：${raw}`, `厂商没有接受这次请求。${ASK_ADMIN}`);
}

/** 有的厂商报错时会把 Key 原样带回来，存之前抹掉 */
export function scrub(text: string, apiKey: string): string {
  const known = apiKey.length >= 6 ? text.replaceAll(apiKey, `…${apiKey.slice(-4)}`) : text;
  return known.replace(/\b(sk|rk|pk)-[\w*.-]{6,}/g, "$1-…").replace(/\bBearer\s+\S+/gi, "Bearer …");
}
