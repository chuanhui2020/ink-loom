import { and, asc, desc, eq, gt, inArray, ne, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { proseToPlain } from "../../shared/prose";
import { ZERO_USAGE } from "../../shared/tokens";
import { type Action, type GenerateInput, HELPER_ACTIONS, type Job, type ModelParams, PROSE_ACTIONS } from "../../shared/types";
import { assemble, isProse } from "../ai/context";
import { gather } from "../ai/gather";
import { helperPrompt } from "../ai/helpers";
import type { ContextManifest, ModelSnapshot } from "../ai/types";
import { recordFailure } from "../failures";
import type { JobPlan } from "../jobs/runner";
import { ApiError, type AppContext, type AppEnv, type Db, getDb, newId, notFound, readBody, utcDate } from "../lib";
import { actionDefaults, aiModels, aiProviders, chapterBodies, chapters, generationJobs, usageDaily } from "../schema";
import { ownChapter } from "./chapters";
import { findModel, jobStub, loadLimits, ParamsSchema, snapshotOf } from "./models";
import { ownNovel, ownVolume } from "./novels";

const TEXT_MAX = 300_000;
const InputSchema = z.object({
  action: z.enum([...PROSE_ACTIONS, ...HELPER_ACTIONS]),
  modelId: z.string().optional(),
  params: ParamsSchema.optional(),
  instruction: z.string().max(2000, "补充说明太长了").optional(),
  words: z.number().int().min(50).max(10_000).optional(),
  mode: z.enum(["oneshot", "segmented"]).optional(),
  before: z.string().max(TEXT_MAX).optional(),
  selection: z.string().max(30_000, "选中的文字太多，请分几次处理").optional(),
  after: z.string().max(TEXT_MAX).optional(),
  anchor: z
    .object({ from: z.number().int(), to: z.number().int(), version: z.number().int(), before: z.string().max(200), after: z.string().max(200), original: z.string().max(60_000) })
    .optional(),
  keepEdited: z.boolean().optional(),
  pins: z.array(z.string()).max(200).optional(),
  excludes: z.array(z.string()).max(500).optional(),
}) satisfies z.ZodType<GenerateInput>;

/** 没指定模型时：先用这个动作的默认模型；没设默认的话，写正文用第一个，辅助动作用最便宜的 */
async function pickModel(db: Db, authorId: string, input: Pick<GenerateInput, "action" | "modelId" | "params">): Promise<{ id: string; snapshot: ModelSnapshot }> {
  if (input.modelId) {
    const row = await findModel(db, input.modelId);
    if (!row) throw new ApiError(404, "model_gone", "这个模型已经被管理员撤下，请换一个");
    return { id: row.model.id, snapshot: snapshotOf(row, input.params ?? {}) };
  }
  const preset = await db.query.actionDefaults.findFirst({ where: and(eq(actionDefaults.authorId, authorId), eq(actionDefaults.action, input.action)) });
  let row = preset && (await findModel(db, preset.modelId));
  let params: ModelParams = { ...preset?.params, ...input.params };
  if (!row) {
    params = input.params ?? {};
    const price = sql`json_extract(${aiModels.price}, '$.output')`;
    [row] = await db
      .select({ model: aiModels, provider: aiProviders })
      .from(aiModels)
      .innerJoin(aiProviders, eq(aiProviders.id, aiModels.providerId))
      // 价格没填（0）的排在后面
      .orderBy(...(isProse(input.action) ? [] : [asc(sql`${price} = 0`), asc(price)]), asc(aiModels.createdAt))
      .limit(1);
  }
  if (!row) throw new ApiError(409, "no_model", "管理员还没有提供模型，暂时不能用 AI 写作。请联系管理员");
  return { id: row.model.id, snapshot: snapshotOf(row, params) };
}

const jobColumns = {
  id: generationJobs.id, novelId: generationJobs.novelId, chapterId: generationJobs.chapterId, chapterTitle: sql<string>`coalesce(${chapters.title}, '')`,
  groupId: generationJobs.groupId, action: generationJobs.action, modelLabel: sql<string>`json_extract(${generationJobs.model}, '$.label')`,
  modelId: generationJobs.modelId, status: generationJobs.status, disposition: generationJobs.disposition, anchor: generationJobs.anchor,
  wordCount: generationJobs.wordCount, targetWords: generationJobs.targetWords, usage: generationJobs.usage, usageEstimated: generationJobs.usageEstimated,
  costMicros: generationJobs.costMicros, error: generationJobs.error, createdAt: generationJobs.createdAt, finishedAt: generationJobs.finishedAt,
} satisfies Record<Exclude<keyof Job, "text">, unknown>;

const selectJobs = (db: Db) => db.select(jobColumns).from(generationJobs).leftJoin(chapters, eq(chapters.id, generationJobs.chapterId));
const selectJobsWithText = (db: Db) =>
  db.select({ ...jobColumns, text: generationJobs.text }).from(generationJobs).leftJoin(chapters, eq(chapters.id, generationJobs.chapterId));

async function ownJob(db: Db, id: string, authorId: string) {
  const row = await db.query.generationJobs.findFirst({ where: and(eq(generationJobs.id, id), eq(generationJobs.authorId, authorId)) });
  if (!row) throw notFound("这个生成任务");
  return row;
}

type Launch = {
  novelId: string; chapterId: string | null; volumeId: string | null; action: Action; modelId: string; snapshot: ModelSnapshot;
  input: GenerateInput; groupId?: string; manifest: ContextManifest; plan: Omit<JobPlan, "jobId" | "authorId" | "action" | "model">;
};

async function launch(c: AppContext, job: Launch): Promise<Job> {
  const db = getDb(c.env);
  const authorId = c.var.user.id;
  const id = newId();
  const limits = await loadLimits(db);

  const [spent] = await db
    .select({ total: sql<number>`coalesce(sum(${usageDaily.costMicros}), 0)` })
    .from(usageDaily)
    .where(and(eq(usageDaily.authorId, authorId), eq(usageDaily.date, utcDate())));
  if (spent!.total >= limits.dailyCostLimitMicros) {
    throw new ApiError(429, "daily_limit", "今天的花费已经到上限，北京时间早上 8 点以后可以继续。急用的话请管理员调高");
  }

  await db.insert(generationJobs).values({
    id, authorId, novelId: job.novelId, chapterId: job.chapterId, volumeId: job.volumeId, groupId: job.groupId ?? id, action: job.action,
    modelId: job.modelId, model: job.snapshot, request: job.input, manifest: job.manifest, anchor: job.input.anchor ?? null, status: "running",
    disposition: isProse(job.action) ? "pending" : "auto", targetWords: job.plan.targetWords, usage: ZERO_USAGE, createdAt: Date.now(),
  });
  // 先登记再数，两个请求同时来也不会一起超限
  const running = await db.$count(generationJobs, and(eq(generationJobs.authorId, authorId), eq(generationJobs.status, "running")));
  if (running > limits.maxConcurrentJobs) {
    await db.delete(generationJobs).where(eq(generationJobs.id, id));
    throw new ApiError(429, "too_many_jobs", `已经有 ${limits.maxConcurrentJobs} 个任务在生成，等一个结束再开始`);
  }
  try {
    await jobStub(c.env, job.snapshot.region, id).start({ ...job.plan, jobId: id, authorId, action: job.action, model: job.snapshot });
  } catch (error) {
    console.error("start job failed", id, error);
    await recordFailure(db, {
      id: `${id}-start`, createdAt: Date.now(), source: "job", kind: "interrupted", outcome: "failed", message: "任务没能启动，没有向厂商发出请求", detail: String(error).slice(0, 500),
      authorId, jobId: id, action: job.action, providerName: job.snapshot.providerName, modelLabel: job.snapshot.label,
    });
    await db
      .update(generationJobs)
      .set({ status: "failed", error: "任务没能启动，请再试一次", finishedAt: Date.now() })
      .where(eq(generationJobs.id, id));
  }
  const [row] = await selectJobsWithText(db).where(eq(generationJobs.id, id));
  return row!;
}

/** 每种动作缺了什么就没法做 */
function checkInput(input: GenerateInput, points: string[]) {
  if (input.action === "chapter" && points.length === 0) throw new ApiError(400, "no_points", "先写至少一条本章要点");
  if (input.action === "continue" && !input.before?.trim()) throw new ApiError(400, "no_text", "光标前面还没有正文。从头写一章请用“整章生成”");
  if (["rewrite", "polish", "expand", "condense"].includes(input.action) && !input.selection?.trim()) throw new ApiError(400, "no_selection", "先选中要处理的文字");
}

/** 批量和自动写摘要不能盖掉作者改过的。界面上已经跳过了，这里防的是作者刚刚才改 */
function checkEdited(keepEdited: boolean | undefined, current: { summary: string; summaryEdited: boolean }) {
  if (keepEdited && current.summaryEdited && current.summary.trim()) throw new ApiError(409, "summary_edited", "这份摘要你改过，没有重写");
}

async function generateForChapter(c: AppContext, chapterId: string, input: GenerateInput, extra: { groupId?: string; prior?: string } = {}): Promise<Job> {
  const db = getDb(c.env);
  const authorId = c.var.user.id;
  const { source, chapter, novel } = await gather(db, chapterId, authorId);
  const { id: modelId, snapshot } = await pickModel(db, authorId, input);
  const base = { novelId: novel.id, chapterId, volumeId: null, action: input.action, modelId, snapshot, input, groupId: extra.groupId };

  if (isProse(input.action)) {
    const ctx = assemble(source, input, snapshot);
    checkInput(input, ctx.points);
    // 同一章还有没处理的整章稿时，新的一份和它并列成候选
    base.groupId ??= input.action === "chapter" ? await openChapterGroup(db, chapterId) : undefined;
    const segmented = input.action === "chapter" && input.mode === "segmented" && !extra.prior;
    return launch(c, {
      ...base,
      manifest: ctx.items.filter((i) => i.included).map(({ key, kind, title, tokens }) => ({ key, kind, title, tokens })),
      plan: {
        system: ctx.system, user: ctx.user, mode: segmented ? "segmented" : "oneshot", points: ctx.points, targetWords: ctx.targetWords,
        maxOutput: ctx.maxOutput, maxCalls: 4, prior: extra.prior ?? "", sink: null,
      },
    });
  }

  if (input.action === "summarizeVolume") throw new ApiError(400, "bad_request", "卷摘要请从卷发起");
  if (input.action === "outline" && !input.instruction?.trim()) throw new ApiError(400, "no_idea", "先用一句话写下这一章的想法");
  if (input.action === "check" && !source.brief.points.some((p) => p.trim())) throw new ApiError(400, "no_points", "先写本章要点再检查");
  let text = "";
  if (input.action === "summarize") {
    checkEdited(input.keepEdited, chapter);
    text = proseToPlain((await db.query.chapterBodies.findFirst({ where: eq(chapterBodies.chapterId, chapterId) }))!.draft);
    if (!text.trim()) throw new ApiError(400, "no_text", "这一章还没有内容，没法写摘要");
  }
  const prompt = helperPrompt(input.action, source, { instruction: input.instruction, text });
  return launch(c, {
    ...base,
    manifest: [],
    plan: {
      system: prompt.system, user: prompt.user, mode: "oneshot", points: [], targetWords: null, prior: "", maxCalls: 1,
      maxOutput: Math.min(snapshot.caps.maxOutput, prompt.words * 3 + (snapshot.caps.thinking === "none" ? 500 : 16_000)),
      sink: input.action === "summarize" ? { kind: "chapterSummary", id: chapterId, version: chapter.version, was: chapter.summary } : null,
    },
  });
}

async function openChapterGroup(db: Db, chapterId: string): Promise<string | undefined> {
  const row = await db.query.generationJobs.findFirst({
    where: and(eq(generationJobs.chapterId, chapterId), eq(generationJobs.action, "chapter"), eq(generationJobs.disposition, "pending")),
    orderBy: desc(generationJobs.createdAt),
    columns: { groupId: true },
  });
  return row?.groupId;
}

/** 登记了却一直没结束的任务，多半是没能启动。找任务对象核实，不认识就标为失败 */
async function settleStale(c: AppContext, db: Db, jobs: { id: string; status: string; createdAt: number }[]) {
  const old = jobs.filter((j) => j.status === "running" && Date.now() - j.createdAt > 45 * 60 * 1000).slice(0, 5);
  await Promise.all(
    old.map(async (j) => {
      const row = await db.query.generationJobs.findFirst({ where: eq(generationJobs.id, j.id), columns: { model: true, action: true, authorId: true } });
      if (!row || (await jobStub(c.env, row.model.region, j.id).status()) === "running") return;
      await db
        .update(generationJobs)
        .set({ status: "failed", error: "任务没有正常结束", finishedAt: Date.now() })
        .where(and(eq(generationJobs.id, j.id), eq(generationJobs.status, "running")));
      await recordFailure(db, {
        id: `${j.id}-stale`, createdAt: Date.now(), source: "job", kind: "interrupted", outcome: "failed", message: "任务没有正常结束，已经找不到它的进度",
        authorId: row.authorId, jobId: j.id, action: row.action, providerName: row.model.providerName, modelLabel: row.model.label,
      });
    }),
  );
}

export const jobRoutes = new Hono<AppEnv>()
  .post("/chapters/:id/generate", async (c) => c.json(await generateForChapter(c, c.req.param("id"), await readBody(c, InputSchema)), 201))
  .post("/chapters/:id/context", async (c) => {
    const input = await readBody(c, InputSchema);
    const db = getDb(c.env);
    const { source } = await gather(db, c.req.param("id"), c.var.user.id);
    if (!isProse(input.action)) throw new ApiError(400, "bad_request", "这个动作没有上下文预览");
    const { snapshot } = await pickModel(db, c.var.user.id, input);
    const { items, inputTokens, budgetTokens, outputTokens, estimatedCostMicros } = assemble(source, input, snapshot);
    return c.json({ items, inputTokens, budgetTokens, outputTokens, estimatedCostMicros });
  })
  .post("/volumes/:id/summarize", async (c) => {
    const input = await readBody(c, z.object({ modelId: z.string().optional(), params: ParamsSchema.optional(), keepEdited: z.boolean().optional() }));
    const db = getDb(c.env);
    // 在读章摘要之前取时间，之后才变的章摘要都算没包含进来
    const at = Date.now();
    const volume = await ownVolume(db, c.req.param("id"), c.var.user.id);
    checkEdited(input.keepEdited, volume);
    const rows = await db
      .select({ id: chapters.id, title: chapters.title, summary: chapters.summary })
      .from(chapters)
      .where(eq(chapters.volumeId, volume.id))
      .orderBy(asc(chapters.position));
    const summaries = rows.filter((r) => r.summary.trim());
    if (!summaries.length) throw new ApiError(400, "no_summaries", "这一卷还没有章节摘要，先给各章写摘要");
    const { source } = await gather(db, rows[0]!.id, c.var.user.id);
    const { id: modelId, snapshot } = await pickModel(db, c.var.user.id, { action: "summarizeVolume", modelId: input.modelId, params: input.params });
    const prompt = helperPrompt("summarizeVolume", source, { summaries });
    return c.json(
      await launch(c, {
        novelId: volume.novelId, chapterId: null, volumeId: volume.id, action: "summarizeVolume", modelId, snapshot, input: { action: "summarizeVolume" }, manifest: [],
        plan: {
          system: prompt.system, user: prompt.user, mode: "oneshot", points: [], targetWords: null, prior: "", maxCalls: 1,
          maxOutput: Math.min(snapshot.caps.maxOutput, 18_000), sink: { kind: "volumeSummary", id: volume.id, at, was: volume.summary },
        },
      }),
      201,
    );
  })
  .get("/novels/:id/jobs", async (c) => {
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    const recent = Date.now() - 7 * 86_400_000;
    const list = () =>
      selectJobs(db)
        .where(and(eq(generationJobs.novelId, novel.id), or(gt(generationJobs.createdAt, recent), eq(generationJobs.disposition, "pending"))))
        .orderBy(desc(generationJobs.createdAt))
        .limit(100);
    const jobs = await list();
    const stale = jobs.some((j) => j.status === "running" && Date.now() - j.createdAt > 45 * 60 * 1000);
    if (!stale) return c.json(jobs satisfies Job[]);
    await settleStale(c, db, jobs);
    return c.json((await list()) satisfies Job[]);
  })
  .get("/chapters/:id/jobs", async (c) => {
    const db = getDb(c.env);
    const chapter = await ownChapter(db, c.req.param("id"), c.var.user.id);
    return c.json(
      (await selectJobsWithText(db)
        .where(and(eq(generationJobs.chapterId, chapter.id), eq(generationJobs.disposition, "pending"), inArray(generationJobs.action, [...PROSE_ACTIONS])))
        .orderBy(asc(generationJobs.createdAt))) satisfies Job[],
    );
  })
  .get("/jobs/:id", async (c) => {
    const db = getDb(c.env);
    const [row] = await selectJobsWithText(db).where(and(eq(generationJobs.id, c.req.param("id")), eq(generationJobs.authorId, c.var.user.id)));
    if (!row) throw notFound("这个生成任务");
    return c.json(row satisfies Job);
  })
  .get("/jobs/:id/events", async (c) => {
    const job = await ownJob(getDb(c.env), c.req.param("id"), c.var.user.id);
    const url = new URL("https://job/events");
    url.searchParams.set("from", c.req.query("from") ?? "0");
    const last = c.req.header("last-event-id");
    const res = await jobStub(c.env, job.model.region, job.id).fetch(url, { headers: last ? { "last-event-id": last } : {}, signal: c.req.raw.signal });
    if (!res.ok) throw notFound("这个任务的实时进度");
    return new Response(res.body, { headers: { "content-type": "text/event-stream; charset=utf-8", "x-accel-buffering": "no" } });
  })
  .post("/jobs/:id/cancel", async (c) => {
    const job = await ownJob(getDb(c.env), c.req.param("id"), c.var.user.id);
    await jobStub(c.env, job.model.region, job.id).cancel();
    return c.body(null, 204);
  })
  .post("/jobs/:id/settle", async (c) => {
    const { disposition } = await readBody(c, z.object({ disposition: z.enum(["accepted", "discarded", "pending"]) }));
    const db = getDb(c.env);
    const job = await ownJob(db, c.req.param("id"), c.var.user.id);
    if (job.status === "running") {
      if (disposition !== "discarded") throw new ApiError(409, "still_running", "还在生成，先停止或等它写完");
      await jobStub(c.env, job.model.region, job.id).cancel();
    }
    const batch: [ReturnType<typeof settle>, ...ReturnType<typeof settle>[]] = [settle(db, eq(generationJobs.id, job.id), disposition)];
    // 采用了一份，同组的其他候选就不用再处理，还在写的也停掉
    if (disposition === "accepted") {
      const running = await db
        .select({ id: generationJobs.id, model: generationJobs.model })
        .from(generationJobs)
        .where(and(eq(generationJobs.groupId, job.groupId), eq(generationJobs.status, "running")));
      await Promise.all(running.map((r) => jobStub(c.env, r.model.region, r.id).cancel()));
      batch.push(settle(db, and(eq(generationJobs.groupId, job.groupId), ne(generationJobs.id, job.id), eq(generationJobs.disposition, "pending")), "discarded"));
    }
    await db.batch(batch);
    return c.body(null, 204);
  })
  .post("/jobs/:id/again", async (c) => {
    const input = await readBody(c, z.object({ mode: z.enum(["regenerate", "resume"]), modelId: z.string().optional(), params: ParamsSchema.optional(), instruction: z.string().max(2000).optional() }));
    const db = getDb(c.env);
    const job = await ownJob(db, c.req.param("id"), c.var.user.id);
    if (!job.chapterId || !isProse(job.action)) throw new ApiError(400, "bad_request", "这个任务不能重新生成");
    if (job.status === "running") throw new ApiError(409, "still_running", "还在生成，先停止或等它写完");
    const original = job.request as GenerateInput;
    const next: GenerateInput = {
      ...original,
      // 没换模型时沿用原来的模型和参数；原模型已删掉就按默认的来
      modelId: input.modelId ?? (job.modelId && (await findModel(db, job.modelId)) ? job.modelId : undefined),
      params: input.params ?? (input.modelId && input.modelId !== job.modelId ? undefined : job.model.params),
      ...(input.instruction === undefined ? {} : { instruction: input.instruction }),
    };
    const resume = input.mode === "resume";
    if (resume && !job.text.trim()) throw new ApiError(400, "no_text", "没有可以接着写的内容，请重新生成");
    const created = await generateForChapter(c, job.chapterId, next, { groupId: job.groupId, prior: resume ? job.text : undefined });
    // 续写的结果包含了原来那份，原来的就不用再处理
    if (resume && created.status === "running") await settle(db, eq(generationJobs.id, job.id), "discarded");
    return c.json(created, 201);
  });

function settle(db: Db, where: Parameters<ReturnType<ReturnType<Db["update"]>["set"]>["where"]>[0], disposition: "accepted" | "discarded" | "pending") {
  return db.update(generationJobs).set({ disposition }).where(where);
}

