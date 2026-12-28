import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { APIError, betterAuth } from "better-auth";
import { and, eq, isNull, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import { ApiError, type AppEnv, getDb, readBody } from "./lib";
import * as schema from "./schema";

export function createAuth(env: Env, origin: string) {
  return betterAuth({
    appName: "InkLoom",
    baseURL: origin,
    basePath: "/api/auth",
    secret: env.BETTER_AUTH_SECRET,
    trustedOrigins: [origin],
    // D1 不支持交互式事务，适配器默认就是关的
    database: drizzleAdapter(getDb(env), { provider: "sqlite", schema }),
    emailAndPassword: { enabled: true, minPasswordLength: 8, maxPasswordLength: 128 },
    session: { expiresIn: 60 * 60 * 24 * 30, updateAge: 60 * 60 * 24 },
    // input: false 表示注册和修改资料时传了也不收
    user: { additionalFields: { role: { type: "string", required: false, input: false }, disabledAt: { type: "number", required: false, input: false } } },
    databaseHooks: {
      session: {
        create: {
          // 密码核对之后才走到这里，不会泄露某个邮箱是否被停用
          before: async ({ userId }) => {
            const row = await getDb(env).query.user.findFirst({ where: eq(schema.user.id, userId), columns: { disabledAt: true } });
            if (row?.disabledAt) throw new APIError("FORBIDDEN", { code: "ACCOUNT_DISABLED", message: "这个账号已被停用，请联系管理员" });
          },
        },
      },
    },
    // 每个 isolate 的内存互不相通，限流计数要放数据库
    rateLimit: { enabled: true, storage: "database", window: 60, max: 100 },
    advanced: { ipAddress: { ipAddressHeaders: ["cf-connecting-ip"] } },
    telemetry: { enabled: false },
  });
}

const RegisterBody = z.object({
  inviteCode: z.string().trim().min(1, "请填写邀请码"),
  name: z.string().trim().min(1, "请填写笔名").max(40, "笔名太长"),
  email: z.email("邮箱格式不对"),
  password: z.string().min(8, "密码至少 8 位").max(128, "密码太长"),
});

export const authRoutes = new Hono<AppEnv>()
  .post("/register", async (c) => {
    const input = await readBody(c, RegisterBody);
    const db = getDb(c.env);
    const code = input.inviteCode.toLowerCase();
    // 先占住邀请码再建账号，两个人同时用同一个码只有一个能成功
    const email = input.email.toLowerCase();
    const [invite] = await db
      .update(schema.invites)
      .set({ usedAt: Date.now(), usedBy: email })
      .where(and(eq(schema.invites.code, code), isNull(schema.invites.usedAt)))
      .returning({ role: schema.invites.role });
    if (!invite) throw new ApiError(403, "bad_invite", "邀请码无效或已被使用");

    const release = () =>
      db.update(schema.invites).set({ usedAt: null, usedBy: null }).where(eq(schema.invites.code, code));
    try {
      const auth = createAuth(c.env, new URL(c.req.url).origin);
      const res = await auth.api.signUpEmail({
        body: { name: input.name, email, password: input.password },
        headers: c.req.raw.headers,
        asResponse: true,
      });
      if (!res.ok) {
        await release();
        const taken = res.status === 422;
        throw new ApiError(taken ? 409 : 400, taken ? "email_taken" : "signup_failed", taken ? "这个邮箱已经注册过" : "注册失败，请检查填写的内容");
      }
      if (invite.role === "admin") {
        // 全站只有一个管理员。接任和卸任写在一条语句里，不会同时有两个，也不会一个都没有
        await db
          .update(schema.user)
          .set({ role: sql`case when ${schema.user.email} = ${email} then 'admin' else 'author' end` })
          .where(or(eq(schema.user.email, email), eq(schema.user.role, "admin")));
      }
      return res;
    } catch (error) {
      if (!(error instanceof ApiError)) await release();
      throw error;
    }
  })
  // 注册只能走上面带邀请码的入口
  .all("/auth/sign-up/*", () => {
    throw new ApiError(403, "invite_required", "注册需要邀请码");
  })
  .on(["GET", "POST"], "/auth/*", (c) => createAuth(c.env, new URL(c.req.url).origin).handler(c.req.raw));

export const requireUser = createMiddleware<AppEnv>(async (c, next) => {
  const session = await createAuth(c.env, new URL(c.req.url).origin).api.getSession({ headers: c.req.raw.headers });
  if (!session || session.user.disabledAt) throw new ApiError(401, "unauthorized", "请先登录");
  c.set("user", { id: session.user.id, name: session.user.name, email: session.user.email, role: session.user.role === "admin" ? "admin" : "author" });
  await next();
});

export const requireAdmin = createMiddleware<AppEnv>(async (c, next) => {
  if (c.var.user.role !== "admin") throw new ApiError(403, "admin_only", "只有管理员能用");
  await next();
});

/** 管理员只管理作者，不写作 */
export const requireAuthor = createMiddleware<AppEnv>(async (c, next) => {
  if (c.var.user.role === "admin") throw new ApiError(403, "author_only", "管理员账号只用来管理作者，写小说请用作者账号");
  await next();
});
