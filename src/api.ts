/** 接口请求。断网和业务错误都变成 ApiFailure，界面只处理这一种。 */
export class ApiFailure extends Error {
  constructor(
    /** 0 表示没连上服务器 */
    readonly status: number,
    readonly code: string,
    message: string,
    readonly data: Record<string, unknown> = {},
  ) {
    super(message);
  }
}

export async function api<T = void>(method: string, path: string, body?: unknown, init: RequestInit = {}): Promise<T> {
  let res: Response;
  try {
    res = await fetch(`/api${path}`, {
      method,
      ...(body === undefined ? {} : { body: JSON.stringify(body), headers: { "content-type": "application/json" } }),
      ...init,
    });
  } catch {
    throw new ApiFailure(0, "offline", "连不上服务器，请检查网络");
  }
  const text = await res.text();
  let data: unknown;
  try {
    data = text ? JSON.parse(text) : undefined;
  } catch {
    throw new ApiFailure(res.status, "bad_response", `服务器返回了看不懂的内容（${res.status}）`);
  }
  if (!res.ok) {
    const { code, message, ...rest } = (data ?? {}) as Record<string, unknown>;
    throw new ApiFailure(res.status, String(code ?? "error"), String(message ?? `请求失败（${res.status}）`), rest);
  }
  return data as T;
}

export const errorText = (error: unknown) => (error instanceof Error ? error.message : "出错了，请再试一次");
