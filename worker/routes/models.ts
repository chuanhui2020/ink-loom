import { and, asc, desc, eq, gte, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import {
  type ActionDefault, DEFAULT_LIMITS, EFFORTS, HELPER_ACTIONS, type Limits, type ModelOption, PROSE_ACTIONS, type Region,
} from "../../shared/types";
import { loadAuthorSettings } from "../ai/gather";
import type { ModelSnapshot } from "../ai/types";
import type { GenerationJob } from "../jobs/runner";
import { type AppEnv, type Db, getDb, notFound, readBody, utcDate } from "../lib";
import { actionDefaults, aiModels, aiProviders, authorSettings, siteSettings, usageDaily } from "../schema";

/** 作者这边只能看和选。配置供应商、Key 和模型的接口在 providers.ts，只有管理员能用 */

export const ParamsSchema = z.object({
  effort: z.enum(EFFORTS).optional(),
  temperature: z.number().min(0).max(2).optional(),
  thinking: z.boolean().optional(),
});

/** 按供应商的运行地区取一个对象。us 和 eu 是硬约束，apac 只是尽力而为 */
export function jobStub(env: Env, region: Region, name: string): DurableObjectStub<GenerationJob> {
  if ((region === "us" || region === "eu") && env.USE_JURISDICTION === "true") {
    const ns = env.JOBS.jurisdiction(region);
    return ns.get(ns.idFromName(name));
  }
  return env.JOBS.get(env.JOBS.idFromName(name), region === "apac" ? { locationHint: "apac" } : undefined);
}

export async function findModel(db: Db, id: string) {
  const [row] = await db
    .select({ model: aiModels, provider: aiProviders })
    .from(aiModels)
    .innerJoin(aiProviders, eq(aiProviders.id, aiModels.providerId))
    .where(eq(aiModels.id, id));
  return row;
}

export const snapshotOf = (row: NonNullable<Awaited<ReturnType<typeof findModel>>>, params: ModelSnapshot["params"]): ModelSnapshot => ({
  providerId: row.provider.id, providerName: row.provider.name, protocol: row.provider.protocol, baseUrl: row.provider.baseUrl,
  region: row.provider.region, modelName: row.model.modelName, label: row.model.label, caps: row.model.caps, price: row.model.price, params,
});

export async function loadLimits(db: Db): Promise<Limits> {
  const row = await db.query.siteSettings.findFirst({ where: eq(siteSettings.key, "limits") });
  return { ...DEFAULT_LIMITS, ...(row?.value as Partial<Limits> | undefined) };
}

export const modelRoutes = new Hono<AppEnv>()
  .get("/models", async (c) => {
    const rows = await getDb(c.env)
      .select({ id: aiModels.id, label: aiModels.label, caps: aiModels.caps, price: aiModels.price, providerName: aiProviders.name })
      .from(aiModels)
      .innerJoin(aiProviders, eq(aiProviders.id, aiModels.providerId))
      .orderBy(asc(aiModels.createdAt));
    return c.json(rows satisfies ModelOption[]);
  })
  .get("/action-defaults", async (c) => {
    const rows = await getDb(c.env)
      .select({ action: actionDefaults.action, modelId: actionDefaults.modelId, params: actionDefaults.params })
      .from(actionDefaults)
      .where(eq(actionDefaults.authorId, c.var.user.id));
    return c.json(rows satisfies ActionDefault[]);
  })
  .put("/action-defaults/:action", async (c) => {
    const action = z.enum([...PROSE_ACTIONS, ...HELPER_ACTIONS]).safeParse(c.req.param("action"));
    if (!action.success) throw notFound("这个动作");
    const input = await readBody(c, z.object({ modelId: z.string().nullable(), params: ParamsSchema.default({}) }));
    const db = getDb(c.env);
    const authorId = c.var.user.id;
    if (input.modelId === null) {
      await db.delete(actionDefaults).where(and(eq(actionDefaults.authorId, authorId), eq(actionDefaults.action, action.data)));
      return c.body(null, 204);
    }
    if (!(await findModel(db, input.modelId))) throw notFound("这个模型");
    const value = { modelId: input.modelId, params: input.params };
    await db.insert(actionDefaults).values({ authorId, action: action.data, ...value }).onConflictDoUpdate({ target: [actionDefaults.authorId, actionDefaults.action], set: value });
    return c.body(null, 204);
  })
  .get("/author-settings", async (c) => c.json(await loadAuthorSettings(getDb(c.env), c.var.user.id)))
  .patch("/author-settings", async (c) => {
    const patch = await readBody(
      c,
      z.object({
        contextBudget: z.number().int().min(4000).max(1_000_000),
        recentChapters: z.number().int().min(1).max(10),
        templates: z.partialRecord(z.enum(PROSE_ACTIONS), z.string().max(8000)),
      }).partial(),
    );
    const db = getDb(c.env);
    // 相邻字段失焦时可能同时保存。让数据库只合并各自修改的字段，保留其他动作的模板。
    const authorId = c.var.user.id;
    await db.insert(authorSettings).values({ authorId, settings: patch }).onConflictDoUpdate({
      target: authorSettings.authorId, set: { settings: sql`json_patch(${authorSettings.settings}, excluded.settings)` },
    });
    return c.json(await loadAuthorSettings(db, authorId));
  })
  .get("/usage", async (c) => {
    const db = getDb(c.env);
    const since = utcDate(Date.now() - 29 * 86_400_000);
    const [limits, rows] = await Promise.all([
      loadLimits(db),
      db
        .select({
          date: usageDaily.date, modelLabel: usageDaily.modelLabel, jobs: usageDaily.jobs,
          inputTokens: usageDaily.inputTokens, outputTokens: usageDaily.outputTokens, costMicros: usageDaily.costMicros,
        })
        .from(usageDaily)
        .where(and(eq(usageDaily.authorId, c.var.user.id), gte(usageDaily.date, since)))
        .orderBy(desc(usageDaily.date), desc(sql`${usageDaily.costMicros}`)),
    ]);
    return c.json({ today: utcDate(), limits, rows });
  });
