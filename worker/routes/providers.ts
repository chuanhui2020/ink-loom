import { asc, eq } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { EFFORTS, type Limits, type Provider } from "../../shared/types";
import { openKey, sealKey } from "../ai/secrets";
import { ApiError, type AppEnv, type Db, getDb, newId, notFound, readBody } from "../lib";
import { aiModels, aiProviders, siteSettings } from "../schema";
import { findModel, jobStub, loadLimits, snapshotOf } from "./models";

/** 全站的供应商、Key、模型和用量上限。挂在 /admin 下面，只有管理员能用 */

const Rates = { input: z.number().min(0).max(10_000), output: z.number().min(0).max(10_000), cacheRead: z.number().min(0).max(10_000), cacheWrite: z.number().min(0).max(10_000) };
const ModelBody = z.object({
  modelName: z.string().trim().min(1, "请填写模型名").max(200),
  label: z.string().trim().min(1, "请填写显示名").max(80),
  caps: z.object({
    contextWindow: z.number().int().min(4000).max(20_000_000),
    maxInput: z.number().int().positive().max(20_000_000).optional(),
    maxOutput: z.number().int().min(500).max(2_000_000),
    thinking: z.enum(["none", "optional", "always"]),
    efforts: z.array(z.enum(EFFORTS)),
    sampling: z.boolean(),
  }),
  price: z.object({ ...Rates, long: z.object({ above: z.number().int().min(1), ...Rates }).optional() }),
});

export function checkBaseUrl(env: Pick<Env, "ALLOW_HTTP_PROVIDERS">, value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ApiError(400, "bad_url", "接口地址不对，应该以 https:// 开头");
  }
  if (env.ALLOW_HTTP_PROVIDERS !== "true") {
    if (url.protocol === "http:") throw new ApiError(400, "bad_url", "接口地址必须以 https:// 开头。如果服务只有 http，要先给它配上域名和证书");
    if (/^[\d.]+$|^\[/.test(url.hostname)) throw new ApiError(400, "bad_url", "不能直接填 IP 地址，Cloudflare 不允许访问。请先给服务配一个域名");
  }
  const allowed = url.protocol === "https:" || (url.protocol === "http:" && env.ALLOW_HTTP_PROVIDERS === "true");
  if (!allowed || url.username || url.password) throw new ApiError(400, "bad_url", "接口地址必须以 https:// 开头，且不能带账号密码");
  return `${url.origin}${url.pathname}`.replace(/\/+$/, "");
}

async function findProvider(db: Db, id: string) {
  const row = await db.query.aiProviders.findFirst({ where: eq(aiProviders.id, id) });
  if (!row) throw notFound("这家供应商");
  return row;
}

const hint = (key: string) => (key.length > 8 ? `…${key.slice(-4)}` : "已填写");

async function listProviders(db: Db): Promise<Provider[]> {
  const rows = await db
    .select({ provider: aiProviders, model: aiModels })
    .from(aiProviders)
    .leftJoin(aiModels, eq(aiModels.providerId, aiProviders.id))
    .orderBy(asc(aiProviders.createdAt), asc(aiModels.createdAt));
  const out = new Map<string, Provider>();
  for (const { provider: p, model: m } of rows) {
    if (!out.has(p.id)) out.set(p.id, { id: p.id, name: p.name, protocol: p.protocol, baseUrl: p.baseUrl, region: p.region, keyHint: p.keyHint, models: [] });
    if (m) out.get(p.id)!.models.push({ id: m.id, providerId: m.providerId, modelName: m.modelName, label: m.label, caps: m.caps, price: m.price });
  }
  return [...out.values()];
}

const ProviderFields = {
  name: z.string().trim().min(1, "请填写名称").max(60),
  baseUrl: z.string().trim().min(1, "请填写接口地址").max(300),
  region: z.enum(["us", "eu", "apac", "auto"]),
};
const ApiKey = z.string().trim().min(1, "请填写 API Key").max(500).regex(/^[\x21-\x7e]+$/, "API Key 里有不该出现的字符，请重新复制");

export const providerRoutes = new Hono<AppEnv>()
  .get("/providers", async (c) => c.json(await listProviders(getDb(c.env))))
  .post("/providers", async (c) => {
    const input = await readBody(c, z.object({ ...ProviderFields, protocol: z.enum(["anthropic", "openai"]), apiKey: ApiKey, models: z.array(ModelBody).max(30) }));
    const db = getDb(c.env);
    const id = newId();
    const now = Date.now();
    const provider = {
      id, name: input.name, protocol: input.protocol, baseUrl: checkBaseUrl(c.env, input.baseUrl), region: input.region,
      keyCipher: await sealKey(c.env, id, input.apiKey), keyHint: hint(input.apiKey), createdAt: now,
    };
    await db.batch([
      db.insert(aiProviders).values(provider),
      ...input.models.map((m, i) => db.insert(aiModels).values({ id: newId(), providerId: id, ...m, createdAt: now + i })),
    ]);
    return c.json({ id }, 201);
  })
  .patch("/providers/:id", async (c) => {
    const patch = await readBody(c, z.object({ ...ProviderFields, apiKey: ApiKey }).partial());
    const db = getDb(c.env);
    const provider = await findProvider(db, c.req.param("id"));
    const { apiKey, baseUrl, ...rest } = patch;
    const nextUrl = baseUrl === undefined ? provider.baseUrl : checkBaseUrl(c.env, baseUrl);
    // 换了域名就要重新填 Key，避免把旧 Key 发给别的服务
    if (new URL(nextUrl).origin !== new URL(provider.baseUrl).origin && !apiKey) {
      throw new ApiError(400, "key_required", "换了接口地址，请重新填写 API Key");
    }
    await db
      .update(aiProviders)
      .set({ ...rest, baseUrl: nextUrl, ...(apiKey ? { keyCipher: await sealKey(c.env, provider.id, apiKey), keyHint: hint(apiKey) } : {}) })
      .where(eq(aiProviders.id, provider.id));
    return c.body(null, 204);
  })
  .delete("/providers/:id", async (c) => {
    const db = getDb(c.env);
    const provider = await findProvider(db, c.req.param("id"));
    await db.delete(aiProviders).where(eq(aiProviders.id, provider.id));
    return c.body(null, 204);
  })
  .get("/providers/:id/discover", async (c) => {
    const provider = await findProvider(getDb(c.env), c.req.param("id"));
    const apiKey = await openKey(c.env, provider.id, provider.keyCipher);
    const res = await jobStub(c.env, provider.region, `probe:${provider.id}`).discover({ protocol: provider.protocol, baseUrl: provider.baseUrl, providerName: provider.name }, apiKey);
    if (!res.ok) throw new ApiError(502, "provider_error", res.message);
    return c.json(res.models);
  })
  .post("/providers/:id/models", async (c) => {
    const input = await readBody(c, ModelBody);
    const db = getDb(c.env);
    const provider = await findProvider(db, c.req.param("id"));
    const id = newId();
    await db.insert(aiModels).values({ id, providerId: provider.id, ...input, createdAt: Date.now() });
    return c.json({ id }, 201);
  })
  .put("/models/:id", async (c) => {
    const input = await readBody(c, ModelBody);
    const db = getDb(c.env);
    const row = await findModel(db, c.req.param("id"));
    if (!row) throw notFound("这个模型");
    await db.update(aiModels).set(input).where(eq(aiModels.id, row.model.id));
    return c.body(null, 204);
  })
  .delete("/models/:id", async (c) => {
    const db = getDb(c.env);
    const row = await findModel(db, c.req.param("id"));
    if (!row) throw notFound("这个模型");
    await db.delete(aiModels).where(eq(aiModels.id, row.model.id));
    return c.body(null, 204);
  })
  .post("/models/:id/test", async (c) => {
    const row = await findModel(getDb(c.env), c.req.param("id"));
    if (!row) throw notFound("这个模型");
    const apiKey = await openKey(c.env, row.provider.id, row.provider.keyCipher);
    const params = row.model.caps.efforts.includes("low") ? { effort: "low" as const } : {};
    return c.json(await jobStub(c.env, row.provider.region, `probe:${row.provider.id}`).probe(snapshotOf(row, params), apiKey));
  })
  .get("/limits", async (c) => c.json(await loadLimits(getDb(c.env))))
  .patch("/limits", async (c) => {
    const patch = await readBody(c, z.object({ dailyCostLimitMicros: z.number().int().min(0).max(1_000_000_000), maxConcurrentJobs: z.number().int().min(1).max(10) }).partial());
    const db = getDb(c.env);
    const value: Limits = { ...(await loadLimits(db)), ...patch };
    await db.insert(siteSettings).values({ key: "limits", value }).onConflictDoUpdate({ target: siteSettings.key, set: { value } });
    return c.json(value);
  });
