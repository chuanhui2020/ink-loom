import { drizzle } from "drizzle-orm/d1";
import type { Context } from "hono";
import { HTTPException } from "hono/http-exception";
import type { z } from "zod";
import type { Role } from "../shared/types";
import * as schema from "./schema";

export type User = { id: string; name: string; email: string; role: Role };
export type AppEnv = { Bindings: Env; Variables: { user: User } };
export type AppContext = Context<AppEnv>;

export const getDb = (env: Env) => drizzle(env.DB, { schema });
export type Db = ReturnType<typeof getDb>;

const ALPHABET = "23456789abcdefghijkmnpqrstuvwxyz";
/** 去掉了容易看错的字符，可以直接用在链接里 */
export function newId(length = 16): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let id = "";
  for (const b of bytes) id += ALPHABET[b & 31];
  return id;
}

/** 带错误码的业务错误，前端按 code 处理，按 message 展示 */
export class ApiError extends HTTPException {
  constructor(
    status: 400 | 401 | 403 | 404 | 409 | 413 | 422 | 429 | 502,
    readonly code: string,
    message: string,
    readonly extra: Record<string, unknown> = {},
  ) {
    super(status, { message });
  }
}
export const notFound = (what: string) => new ApiError(404, "not_found", `找不到${what}`);

export async function readBody<S extends z.ZodType>(c: AppContext, schema: S): Promise<z.output<S>> {
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new ApiError(400, "bad_json", "请求内容不是合法的 JSON");
  }
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.join(".") ?? "";
    throw new ApiError(400, "bad_request", `${path ? `${path}：` : ""}${issue?.message ?? "请求内容不对"}`);
  }
  return parsed.data;
}

export const utcDate = (time = Date.now()) => new Date(time).toISOString().slice(0, 10);
