import { and, count, desc, eq, gte, isNotNull, isNull, max, or, sql, sum } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import type { AdminAuthor, AdminNovel, Invite } from "../../shared/types";
import { createAuth, requireAdmin } from "../auth";
import { ApiError, type AppContext, type AppEnv, type Db, getDb, newId, notFound, readBody, utcDate } from "../lib";
import { chapters, generationJobs, invites, novels, session, usageDaily, user } from "../schema";
import { jobStub } from "./models";
import { providerRoutes } from "./providers";

/** 管理接口只给账号、统计、已发布的作品和全站的模型配置，不返回草稿、设定和完整的 API Key。 */

/** 只找作者。管理员自己不在里面，所以下面的停用、删除都碰不到管理员 */
async function findAuthor(db: Db, id: string) {
  const row = await db.query.user.findFirst({ where: and(eq(user.id, id), eq(user.role, "author")) });
  if (!row) throw notFound("这位作者");
  return row;
}

async function stopJobs(c: AppContext, db: Db, authorId: string) {
  const running = await db
    .select({ id: generationJobs.id, model: generationJobs.model })
    .from(generationJobs)
    .where(and(eq(generationJobs.authorId, authorId), eq(generationJobs.status, "running")));
  await Promise.allSettled(running.map((j) => jobStub(c.env, j.model.region, j.id).cancel()));
}

const inviteColumns = { code: invites.code, note: invites.note, role: invites.role, createdAt: invites.createdAt, usedAt: invites.usedAt, usedBy: invites.usedBy };

export const adminRoutes = new Hono<AppEnv>()
  .use(requireAdmin)
  .route("/", providerRoutes)
  .get("/authors", async (c) => {
    const db = getDb(c.env);
    const since = utcDate(Date.now() - 29 * 24 * 60 * 60 * 1000);
    const [people, works, text, spent, running] = await db.batch([
      db
        .select({ id: user.id, name: user.name, email: user.email, disabledAt: user.disabledAt, createdAt: user.createdAt })
        .from(user)
        .where(eq(user.role, "author"))
        .orderBy(desc(user.createdAt)),
      db.select({ id: novels.authorId, novelCount: count(), lastWroteAt: max(novels.updatedAt) }).from(novels).groupBy(novels.authorId),
      db
        .select({ id: novels.authorId, wordCount: sum(chapters.wordCount).mapWith(Number), publishedCount: count(chapters.publishedAt) })
        .from(chapters)
        .innerJoin(novels, eq(novels.id, chapters.novelId))
        .groupBy(novels.authorId),
      db.select({ id: usageDaily.authorId, costMicros: sum(usageDaily.costMicros).mapWith(Number) }).from(usageDaily).where(gte(usageDaily.date, since)).groupBy(usageDaily.authorId),
      db.select({ id: generationJobs.authorId, runningJobs: count() }).from(generationJobs).where(eq(generationJobs.status, "running")).groupBy(generationJobs.authorId),
    ]);
    const by = <T extends { id: string }>(rows: T[]) => new Map(rows.map((r) => [r.id, r]));
    const [w, t, s, r] = [by(works), by(text), by(spent), by(running)];
    return c.json(
      people.map((p): AdminAuthor => ({
        ...p,
        createdAt: p.createdAt.getTime(),
        lastWroteAt: w.get(p.id)?.lastWroteAt ?? null,
        novelCount: w.get(p.id)?.novelCount ?? 0,
        wordCount: t.get(p.id)?.wordCount ?? 0,
        publishedCount: t.get(p.id)?.publishedCount ?? 0,
        costMicros: s.get(p.id)?.costMicros ?? 0,
        runningJobs: r.get(p.id)?.runningJobs ?? 0,
      })),
    );
  })
  .patch("/authors/:id", async (c) => {
    const { disabled } = await readBody(c, z.object({ disabled: z.boolean() }));
    const db = getDb(c.env);
    const target = await findAuthor(db, c.req.param("id"));
    await db.update(user).set({ disabledAt: disabled ? (target.disabledAt ?? Date.now()) : null }).where(eq(user.id, target.id));
    if (disabled) {
      await db.delete(session).where(eq(session.userId, target.id));
      await stopJobs(c, db, target.id);
    }
    return c.body(null, 204);
  })
  /** 换成一个随机密码，只在这次响应里出现。原来登录着的设备全部退出 */
  .post("/authors/:id/password", async (c) => {
    const db = getDb(c.env);
    const target = await findAuthor(db, c.req.param("id"));
    const password = newId(12);
    const auth = await createAuth(c.env, new URL(c.req.url).origin).$context;
    await auth.internalAdapter.updatePassword(target.id, await auth.password.hash(password));
    await db.delete(session).where(eq(session.userId, target.id));
    return c.json({ password });
  })
  .delete("/authors/:id", async (c) => {
    const { email } = await readBody(c, z.object({ email: z.string() }));
    const db = getDb(c.env);
    const target = await findAuthor(db, c.req.param("id"));
    if (email.trim().toLowerCase() !== target.email) throw new ApiError(400, "email_mismatch", "邮箱和这个账号对不上，没有删除");
    // 先断开登录再停任务，免得删到一半又冒出新的
    await db.delete(session).where(eq(session.userId, target.id));
    await stopJobs(c, db, target.id);
    await db.batch([
      db.delete(user).where(eq(user.id, target.id)),
      db.update(invites).set({ usedBy: null }).where(eq(invites.usedBy, target.email)),
    ]);
    return c.body(null, 204);
  })
  .get("/authors/:id/novels", async (c) => {
    const db = getDb(c.env);
    const target = await findAuthor(db, c.req.param("id"));
    const rows: AdminNovel[] = await db
      .select({
        id: novels.id, title: novels.title, slug: novels.slug, blockedAt: novels.blockedAt,
        publishedCount: count(chapters.publishedAt),
        publishedWords: sql<number>`coalesce(sum(${chapters.publishedWordCount}), 0)`,
        latestAt: max(chapters.publishedAt),
      })
      .from(novels)
      .leftJoin(chapters, and(eq(chapters.novelId, novels.id), isNotNull(chapters.publishedAt)))
      .where(eq(novels.authorId, target.id))
      .groupBy(novels.id)
      // 没发布过的作品不列出来；撤下的要一直列着，否则没法恢复
      .having(or(sql`count(${chapters.publishedAt}) > 0`, isNotNull(novels.blockedAt)))
      .orderBy(desc(max(chapters.publishedAt)));
    return c.json(rows);
  })
  .patch("/novels/:id", async (c) => {
    const { blocked } = await readBody(c, z.object({ blocked: z.boolean() }));
    const res = await getDb(c.env).update(novels).set({ blockedAt: blocked ? Date.now() : null }).where(eq(novels.id, c.req.param("id")));
    if (res.meta.changes === 0) throw notFound("这部作品");
    return c.body(null, 204);
  })
  .get("/invites", async (c) => {
    const rows: Invite[] = await getDb(c.env).select(inviteColumns).from(invites).orderBy(desc(invites.createdAt)).limit(300);
    return c.json(rows);
  })
  .post("/invites", async (c) => {
    const { note } = await readBody(c, z.object({ note: z.string().trim().max(60, "备注太长").default("") }));
    const [row] = await getDb(c.env).insert(invites).values({ code: newId(16), note, createdAt: Date.now() }).returning(inviteColumns);
    return c.json(row satisfies Invite | undefined, 201);
  })
  .delete("/invites/:code", async (c) => {
    const res = await getDb(c.env).delete(invites).where(and(eq(invites.code, c.req.param("code")), isNull(invites.usedAt)));
    if (res.meta.changes === 0) throw new ApiError(404, "not_found", "这个邀请码不存在或已经用掉了");
    return c.body(null, 204);
  });
