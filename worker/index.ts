import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { ContextOverflow } from "./ai/budget";
import { authRoutes, requireAuthor, requireUser } from "./auth";
import { ApiError, type AppEnv } from "./lib";
import { readerRoutes } from "./reader";
import { adminRoutes } from "./routes/admin";
import { bibleRoutes } from "./routes/bible";
import { chapterRoutes } from "./routes/chapters";
import { jobRoutes } from "./routes/jobs";
import { modelRoutes } from "./routes/models";
import { novelRoutes } from "./routes/novels";
import { storyRoutes } from "./routes/story";

export { GenerationJob } from "./jobs/runner";

const api = new Hono<AppEnv>()
  .use(async (c, next) => {
    // 会话 Cookie 是 SameSite=Lax；再挡一道跨站写请求
    const origin = c.req.header("origin");
    if (c.req.method !== "GET" && origin && origin !== new URL(c.req.url).origin) {
      throw new ApiError(403, "cross_origin", "不接受跨站请求");
    }
    await next();
    c.header("Cache-Control", "no-store");
  })
  .route("/", authRoutes)
  .use(requireUser)
  .get("/me", (c) => c.json(c.var.user))
  .route("/admin", adminRoutes)
  .use(requireAuthor)
  .route("/", novelRoutes)
  .route("/", chapterRoutes)
  .route("/", bibleRoutes)
  .route("/", storyRoutes)
  .route("/", modelRoutes)
  .route("/", jobRoutes)
  .all("*", () => {
    throw new ApiError(404, "not_found", "没有这个接口");
  });

const LOCAL = /^(localhost|127\.|10\.|192\.168\.|\[::1\])/;

const app = new Hono<AppEnv>()
  // 登录和 Cookie 不能走明文。workers.dev 由浏览器强制 https，自己的域名要自己转
  .use(async (c, next) => {
    const url = new URL(c.req.url);
    if (url.protocol !== "http:" || LOCAL.test(url.hostname)) return next();
    url.protocol = "https:";
    return c.redirect(url.href, c.req.method === "GET" || c.req.method === "HEAD" ? 301 : 308);
  })
  .get("/", (c) => c.redirect("/n"))
  .on(["GET", "HEAD"], ["/studio", "/studio/*"], (c) => c.env.ASSETS.fetch(c.req.raw))
  .route("/api", api)
  .route("/n", readerRoutes)
  .onError((error, c) => {
    if (error instanceof ContextOverflow) return c.json({ code: "context_overflow", message: error.message }, 400);
    if (error instanceof ApiError) {
      return c.json({ code: error.code, message: error.message, ...error.extra }, error.status);
    }
    if (error instanceof HTTPException) return error.getResponse();
    console.error("unhandled", error);
    return c.json({ code: "internal", message: "服务器出错了，请稍后再试" }, 500);
  });

export default app;
