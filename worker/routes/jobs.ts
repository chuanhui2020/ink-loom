import { and, asc, desc, eq, exists, gt, inArray, ne, or, sql } from "drizzle-orm";
import { Hono } from "hono";
import { z } from "zod";
import { proseToPlain } from "../../shared/prose";
import { ZERO_USAGE } from "../../shared/tokens";
import {
  type Action, type ContextCoverage, type ContextPreview, type GenerateInput, HELPER_ACTIONS, type Job, type JobManifest, type JobResult,
  lastSummaryAt, type ManifestPage, type ModelParams, pausedSummary, PICK_LIMITS, PROSE_ACTIONS, SUMMARY_WARNINGS, type TrayJob,
} from "../../shared/types";
import { assemble, isProse, manifestOf } from "../ai/context";
import { gather, loadAuthorSettings } from "../ai/gather";
import { chapterSummary, volumeSummary } from "../ai/helpers";
import { planRecall, recallEstimate } from "../ai/recall";
import type { ContextManifest, ModelSnapshot } from "../ai/types";
import { contextUsage } from "../ai/usage";
import { recordFailure } from "../failures";
import type { JobPlan } from "../jobs/runner";
import { ApiError, type AppContext, type AppEnv, type Db, getDb, newId, notFound, readBody, utcDate } from "../lib";
import { actionDefaults, aiModels, aiProviders, chapters, generationJobs, usageDaily, volumes } from "../schema";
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
  expectedSummary: z.string().max(4000).optional(),
  pins: z.array(z.string()).max(PICK_LIMITS.pins, `本章最多钉住 ${PICK_LIMITS.pins} 项，请在“发送内容”里取消一些`).optional(),
  excludes: z.array(z.string()).max(PICK_LIMITS.excludes, `本章最多排除 ${PICK_LIMITS.excludes} 项，请在“发送内容”里取消一些`).optional(),
}) satisfies z.ZodType<GenerateInput>;

const AgainSchema = InputSchema.pick({ modelId: true, params: true, instruction: true, pins: true, excludes: true })
  .extend({ mode: z.enum(["regenerate", "resume"]) });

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

const trayColumns = {
  id: generationJobs.id, chapterId: generationJobs.chapterId, chapterTitle: sql<string>`coalesce(${chapters.title}, '')`,
  groupId: generationJobs.groupId, action: generationJobs.action, modelLabel: sql<string>`json_extract(${generationJobs.model}, '$.label')`,
  status: generationJobs.status, disposition: generationJobs.disposition, summaryResult: generationJobs.summaryResult,
  wordCount: generationJobs.wordCount, costMicros: generationJobs.costMicros, createdAt: generationJobs.createdAt,
} satisfies Record<keyof TrayJob, unknown>;

const jobColumns = {
  ...trayColumns, novelId: generationJobs.novelId, modelId: generationJobs.modelId, anchor: generationJobs.anchor,
  targetWords: generationJobs.targetWords, usage: generationJobs.usage, usageEstimated: generationJobs.usageEstimated,
  error: generationJobs.error, finishedAt: generationJobs.finishedAt,
} satisfies Record<Exclude<keyof Job, "text">, unknown>;

const selectJobsWithText = (db: Db) =>
  db.select({ ...jobColumns, text: generationJobs.text }).from(generationJobs).leftJoin(chapters, eq(chapters.id, generationJobs.chapterId));

const historyQuery = z.object({
  filter: z.enum(["all", "attention", ...HELPER_ACTIONS, ...PROSE_ACTIONS]).default("all"),
  chapterId: z.string().min(1).max(64).optional(),
  cursor: z.string().regex(/^\d{1,15}\.[\w.-]{1,100}$/).transform((value) => {
    const at = value.indexOf(".");
    return { createdAt: Number(value.slice(0, at)), id: value.slice(at + 1) };
  }).optional(),
});

/** 清单可回看超过七天的任务。用时间和编号翻页，查阅途中新增任务也不会挤掉页尾。 */
async function manifestHistory(db: Db, novelId: string, query: Record<string, string | undefined>): Promise<ManifestPage> {
  const parsed = historyQuery.safeParse(query);
  if (!parsed.success) throw new ApiError(400, "bad_request", "清单筛选条件或页码不正确");
  const { filter, chapterId, cursor } = parsed.data;
  const { id, action, modelLabel, status, createdAt, summaryResult } = trayColumns;
  const size = 20;
  const items = await db.select({
    id, action, modelLabel, status, createdAt, summaryResult,
    title: sql<string>`coalesce(${chapters.title}, ${volumes.title}, '')`,
  }).from(generationJobs)
    .leftJoin(chapters, eq(chapters.id, generationJobs.chapterId))
    .leftJoin(volumes, eq(volumes.id, generationJobs.volumeId))
    .where(and(
      eq(generationJobs.novelId, novelId), ne(status, "running"),
      chapterId ? eq(generationJobs.chapterId, chapterId) : undefined,
      filter === "attention" ? inArray(summaryResult, SUMMARY_WARNINGS) : filter !== "all" ? eq(action, filter) : undefined,
      cursor ? sql`(${createdAt}, ${id}) < (${cursor.createdAt}, ${cursor.id})` : undefined,
    )).orderBy(desc(createdAt), desc(id)).limit(size + 1);
  if (items.length <= size) return { items };
  items.pop();
  const last = items.at(-1)!;
  return { items, next: `${last.createdAt}.${last.id}` };
}

async function ownJob(db: Db, id: string, authorId: string) {
  // 订阅、停止和处理任务不需要再把生成请求、稿件和清单读进 Worker。
  const row = await db.query.generationJobs.findFirst({
    where: and(eq(generationJobs.id, id), eq(generationJobs.authorId, authorId)),
    columns: { id: true, status: true, model: true, groupId: true },
  });
  if (!row) throw notFound("这个生成任务");
  return row;
}

type Launch = {
  novelId: string; chapterId: string | null; volumeId: string | null; action: Action; modelId: string; snapshot: ModelSnapshot;
  input: GenerateInput; groupId?: string; manifest: ContextManifest; plan: Omit<JobPlan, "jobId" | "authorId" | "action" | "model">;
};

/** 单章、批量和发布可能同时发起相同的摘要。仅复用模型、材料和写入条件都一致的在途任务。 */
async function summaryKey({ modelId, snapshot, plan }: Launch) {
  const { system, user, maxOutput, sink } = plan;
  if (!sink) return;
  // 卷摘要的 at 是本次发起时间，来源版本由 orderVersion 和 lastSummaryAt 确定。
  const source = sink.kind === "volumeSummary" ? { ...sink, at: undefined } : sink;
  const bytes = new TextEncoder().encode(JSON.stringify([modelId, snapshot, system, user, maxOutput, source]));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return btoa(String.fromCharCode(...new Uint8Array(digest)));
}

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

  const key = await summaryKey(job);
  const row = {
    id, authorId, novelId: job.novelId, chapterId: job.chapterId, volumeId: job.volumeId, groupId: job.groupId ?? id, action: job.action,
    modelId: job.modelId, model: job.snapshot, request: key ? { action: job.action, summaryKey: key } : job.input, manifest: job.manifest, anchor: job.input.anchor ?? null, status: "running",
    disposition: isProse(job.action) ? "pending" : "auto", targetWords: job.plan.targetWords, usage: ZERO_USAGE, createdAt: Date.now(),
  } satisfies typeof generationJobs.$inferInsert;
  const running = and(eq(generationJobs.authorId, authorId), eq(generationJobs.status, "running"));
  const prior = key && db.select({ id: generationJobs.id }).from(generationJobs).where(and(
    running, ne(generationJobs.id, id), eq(generationJobs.action, job.action),
    sql`json_extract(${generationJobs.request}, '$.summaryKey') = ${key}`,
  )).limit(1);
  // 登记、去重和限额检查在同一个事务里完成。其他请求看不到将被拒绝的记录，也不会同时争抢最后一个名额。
  const overLimit = db.select({ id: generationJobs.id }).from(generationJobs).where(running).limit(1).offset(limits.maxConcurrentJobs);
  const reject = db.delete(generationJobs).where(and(
    eq(generationJobs.id, id), or(exists(overLimit), prior ? exists(prior) : undefined),
  )).returning({ id: generationJobs.id });
  const [, rejected, matches] = await db.batch([db.insert(generationJobs).values(row), reject, ...(prior ? [prior] : [])]);
  if (matches?.[0]) {
    const [existing] = await selectJobsWithText(db).where(eq(generationJobs.id, matches[0].id));
    if (!existing) throw notFound("这个生成任务");
    return existing;
  }
  if (rejected.length) {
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
  const [created] = await selectJobsWithText(db).where(eq(generationJobs.id, id));
  return created!;
}

/** 每种动作缺了什么就没法做 */
function checkInput(input: GenerateInput, points: string[]) {
  if (input.action === "chapter" && points.length === 0) throw new ApiError(400, "no_points", "先写至少一条本章要点");
  if (input.action === "continue" && !input.before?.trim()) throw new ApiError(400, "no_text", "光标前面还没有正文。从头写一章请用“整章生成”");
  if (["rewrite", "polish", "expand", "condense"].includes(input.action) && !input.selection?.trim()) throw new ApiError(400, "no_selection", "先选中要处理的文字");
}

/** 批量和自动写摘要不能盖掉作者改过的。主动重写也要核对它还是作者看到的那一份。 */
function checkSummary({ keepEdited, expectedSummary }: Pick<GenerateInput, "keepEdited" | "expectedSummary">, current: { summary: string; summaryEdited: boolean }) {
  if (keepEdited && current.summaryEdited && current.summary.trim()) throw new ApiError(409, "summary_edited", "这份摘要你改过，没有重写");
  if (expectedSummary !== undefined && current.summary !== expectedSummary) {
    throw new ApiError(409, "summary_changed", "摘要在别处改过了，请核对最新内容后再重写");
  }
}

async function generateForChapter(c: AppContext, chapterId: string, input: GenerateInput, extra: { groupId?: string; prior?: string } = {}): Promise<Job> {
  const db = getDb(c.env);
  const authorId = c.var.user.id;
  const { source, chapter, novel, current, history, draft } = await gather(db, chapterId, authorId, input.action === "summarize" ? "summary" : "generation");
  const { id: modelId, snapshot } = await pickModel(db, authorId, input);
  const base = { novelId: novel.id, chapterId, volumeId: null, action: input.action, modelId, snapshot, input, groupId: extra.groupId };

  if (input.action === "summarizeVolume") throw new ApiError(400, "bad_request", "卷摘要请从卷发起");
  if (input.action === "outline" && !input.instruction?.trim()) throw new ApiError(400, "no_idea", "先用一句话写下这一章的想法");
  if (input.action === "check" && !source.brief.points.some((p) => p.trim())) throw new ApiError(400, "no_points", "先写本章要点再检查");
  if (input.action !== "summarize") {
    const ctx = assemble(source, input, snapshot, extra.prior);
    checkInput(input, ctx.points);
    // 同一章还有没处理的整章稿时，新的一份和它并列成候选
    base.groupId ??= input.action === "chapter" ? await openChapterGroup(db, chapterId) : undefined;
    const segmented = input.action === "chapter" && input.mode === "segmented" && !extra.prior;
    const recall = planRecall(source, ctx, input);
    // 先记第一轮。只有确实进入第二轮，才把检查材料和命中段落写进清单。
    const manifest = recall ? [{ key: "keywords", kind: "brief" as const, title: "回查关键词请求", tokens: recall.keywordTokens, included: true, pinned: false }] : manifestOf(ctx.items);
    return launch(c, {
      ...base,
      manifest,
      plan: {
        recall: recall && { ...recall, manifest: [...manifest, ...manifestOf(ctx.items)] }, priorLength: ctx.priorLength,
        system: ctx.system, user: ctx.user, mode: segmented ? "segmented" : "oneshot", points: ctx.points, targetWords: ctx.targetWords,
        maxOutput: ctx.maxOutput, budgetTokens: ctx.budgetTokens, maxCalls: segmented ? ctx.points.length : isProse(input.action) ? 4 : recall ? 2 : 1,
        prior: extra.prior ?? "", sink: null,
      },
    });
  }

  checkSummary(input, chapter);
  if (input.keepEdited && input.expectedSummary !== undefined && chapter.summary.trim() && chapter.summaryVersion === chapter.version) {
    throw new ApiError(409, "summary_current", "这一章已经有最新的摘要了，没有重复生成");
  }
  const text = proseToPlain(draft);
  if (!text.trim()) throw new ApiError(400, "no_text", "这一章还没有内容，没法写摘要");
  const prompt = chapterSummary(source, text, current, snapshot.caps);
  return launch(c, {
    ...base,
    manifest: prompt.manifest,
    plan: {
      system: prompt.system, user: prompt.user, mode: "oneshot", points: [], targetWords: null, prior: "", maxCalls: 1,
      maxOutput: prompt.maxOutput, budgetTokens: prompt.budgetTokens,
      sink: { kind: "chapterSummary", id: chapterId, version: chapter.version, was: chapter.summary, wasAt: chapter.summaryAt, story: prompt.story, history: prompt.story && history },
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
    if (input.action === "summarize" || input.action === "summarizeVolume") throw new ApiError(400, "bad_request", "这个动作没有上下文预览");
    const { snapshot } = await pickModel(db, c.var.user.id, input);
    const ctx = assemble(source, input, snapshot);
    const { items, inputTokens, budgetTokens, outputTokens, estimatedCostMicros, segments } = ctx;
    const outdatedStory = source.story?.outdated.map((ch) => ch.title);
    // 生成单只需要提醒，不把整份设定和前几章正文传到浏览器。
    if (c.req.query("coverage") === "1") {
      const inactive = new Set(input.pins);
      for (const item of items) inactive.delete(item.key);
      return c.json({
        fullChapters: items.filter((i) => i.kind === "previous" && i.included && !i.partial).map((i) => i.key.slice("previous:".length)),
        includedVolumes: items.filter((i) => i.included && i.key.startsWith("volume:")).map((i) => i.key.slice("volume:".length)),
        missingPins: items.filter((i) => i.pinned && i.reason === "budget").map((i) => i.title),
        inactivePins: inactive.size || undefined,
        partialPin: items.find((i) => i.pinned && i.included && i.partial)?.title,
        outdatedStory,
      } satisfies ContextCoverage);
    }
    const recall = planRecall(source, ctx, input);
    if (c.req.query("view") === "compact") {
      // 切动作、改选区和钉住材料都会刷新预览。不要把数十万字的候选原文反复传给浏览器。
      for (const item of items) {
        if (item.kind !== "previous" || item.partial || item.text.length <= 2000) continue;
        const chapterId = item.key.slice("previous:".length);
        const chapter = source.written?.find((ch) => ch.id === chapterId);
        if (!chapter) continue;
        item.deferred = { chapterId, version: chapter.version };
        item.text = item.text.slice(0, item.text.indexOf("\n") + 1);
      }
    }
    return c.json({ items, inputTokens, budgetTokens, outputTokens, estimatedCostMicros, segments, outdatedStory, recall: recall && recallEstimate(recall, ctx, snapshot) } satisfies ContextPreview);
  })
  .post("/volumes/:id/summarize", async (c) => {
    const input = await readBody(c, InputSchema.pick({ modelId: true, params: true, keepEdited: true })
      .extend({ expectedSummary: z.string().max(10000).optional() }));
    const db = getDb(c.env);
    // 在读章摘要之前取时间，之后才变的章摘要都算没包含进来
    const at = Date.now();
    const volume = await ownVolume(db, c.req.param("id"), c.var.user.id);
    checkSummary(input, volume);
    const rows = await db
      .select({
        id: chapters.id, title: chapters.title, summary: chapters.summary, summaryAt: chapters.summaryAt, wordCount: chapters.wordCount,
        version: chapters.version, summaryVersion: chapters.summaryVersion, summaryEdited: chapters.summaryEdited,
      })
      .from(chapters)
      .where(eq(chapters.volumeId, volume.id))
      .orderBy(asc(chapters.position));
    const summaries = rows.filter((r) => r.summary.trim() && !pausedSummary(r));
    if (!summaries.length) throw new ApiError(400, "no_summaries", "这一卷还没有章节摘要，先给各章写摘要");
    const last = lastSummaryAt(rows);
    if (input.keepEdited && input.expectedSummary !== undefined && volume.summary.trim() &&
      volume.orderVersion === volume.summaryOrderVersion && (last ?? 0) <= (volume.summaryAt ?? 0)) {
      throw new ApiError(409, "summary_current", "这一卷已经有最新的摘要了，没有重复生成");
    }
    const { contextBudget } = await loadAuthorSettings(db, c.var.user.id);
    const { id: modelId, snapshot } = await pickModel(db, c.var.user.id, { action: "summarizeVolume", modelId: input.modelId, params: input.params });
    const prompt = volumeSummary(volume.title, summaries, snapshot.caps, contextBudget);
    return c.json(
      await launch(c, {
        novelId: volume.novelId, chapterId: null, volumeId: volume.id, action: "summarizeVolume", modelId, snapshot, input: { action: "summarizeVolume" }, manifest: prompt.manifest,
        plan: {
          system: prompt.system, user: prompt.user, mode: "oneshot", points: [], targetWords: null, prior: "", maxCalls: 1,
          maxOutput: prompt.maxOutput, budgetTokens: prompt.budgetTokens,
          sink: { kind: "volumeSummary", id: volume.id, at, was: volume.summary, orderVersion: volume.orderVersion, lastSummaryAt: last },
        },
      }),
      201,
    );
  })
  .get("/novels/:id/context-usage", async (c) => {
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    // 用作品和创建时间的索引，只在作者打开统计时读取最近任务。不取正文、选区、完整清单或请求。
    const { modelLabel, usage, summaryResult, status } = jobColumns;
    const jobs = await db.select({
      modelLabel, usage, summaryResult, status,
      providerName: sql<string>`json_extract(${generationJobs.model}, '$.providerName')`,
    }).from(generationJobs).where(eq(generationJobs.novelId, novel.id))
      .orderBy(desc(generationJobs.createdAt)).limit(100);
    return c.json(contextUsage(jobs));
  })
  .get("/novels/:id/jobs", async (c) => {
    const db = getDb(c.env);
    const novel = await ownNovel(db, c.req.param("id"), c.var.user.id);
    if (c.req.query("view") === "history") return c.json(await manifestHistory(db, novel.id, c.req.query()));
    const recent = Date.now() - 7 * 86_400_000;
    const columns = c.req.query("view") === "tray" ? trayColumns : jobColumns;
    const list = () =>
      db.select(columns).from(generationJobs).leftJoin(chapters, eq(chapters.id, generationJobs.chapterId))
        .where(and(eq(generationJobs.novelId, novel.id), or(gt(generationJobs.createdAt, recent), eq(generationJobs.disposition, "pending"))))
        .orderBy(desc(generationJobs.createdAt))
        .limit(100);
    const jobs = await list();
    const stale = jobs.some((j) => j.status === "running" && Date.now() - j.createdAt > 45 * 60 * 1000);
    if (!stale) return c.json(jobs satisfies TrayJob[]);
    await settleStale(c, db, jobs);
    return c.json((await list()) satisfies TrayJob[]);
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
    const where = and(eq(generationJobs.id, c.req.param("id")), eq(generationJobs.authorId, c.var.user.id));
    const view = c.req.query("view");
    // 辅助动作收尾和断流恢复只需要任务结果，不下载清单、选区或其余元数据。
    if (view === "result") {
      const { id, status, error, text, summaryResult } = generationJobs;
      const [result] = await db.select({ id, status, error, text, summaryResult }).from(generationJobs).where(where);
      if (!result) throw notFound("这个生成任务");
      return c.json({ ...result, summaryResult: result.summaryResult ?? undefined } satisfies JobResult);
    }
    // 清单弹窗只读快照。长篇稿件和定位用的选区原文都留在数据库里。
    const { action, modelLabel, createdAt, status, usage, usageEstimated, summaryResult } = jobColumns;
    const [row] = view === "manifest"
      ? await db.select({
          action, modelLabel, createdAt, status, usage, usageEstimated, summaryResult, manifest: generationJobs.manifest,
          checkResult: sql<string | null>`case when ${action} = 'check' then ${generationJobs.text} end`,
          outlineResult: sql<string | null>`case when ${action} = 'outline' then ${generationJobs.text} end`,
        }).from(generationJobs).where(where)
      : await db.select({ ...jobColumns, text: generationJobs.text, manifest: generationJobs.manifest })
          .from(generationJobs).leftJoin(chapters, eq(chapters.id, generationJobs.chapterId)).where(where);
    if (!row) throw notFound("这个生成任务");
    const manifest = row.manifest.map((item) => ({ included: true, pinned: false, ...item }));
    const estimatedInputTokens = manifest.reduce((sum, item) => sum + (item.included ? item.tokens : 0), 0);
    return c.json({ ...row, manifest, estimatedInputTokens } satisfies JobManifest);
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
    const input = await readBody(c, AgainSchema);
    const db = getDb(c.env);
    const job = await db.query.generationJobs.findFirst({
      where: and(eq(generationJobs.id, c.req.param("id")), eq(generationJobs.authorId, c.var.user.id)),
      columns: { id: true, chapterId: true, action: true, groupId: true, status: true, modelId: true, model: true, request: true, text: true },
    });
    if (!job) throw notFound("这个生成任务");
    if (!job.chapterId || !isProse(job.action)) throw new ApiError(400, "bad_request", "这个任务不能重新生成");
    if (job.status === "running") throw new ApiError(409, "still_running", "还在生成，先停止或等它写完");
    const original = job.request as GenerateInput;
    const next: GenerateInput = {
      ...original,
      // 新候选重读本章前情，按作者现在的选择取舍。旧客户端没传时保留原任务的选择。
      pins: input.pins ?? original.pins,
      excludes: input.excludes ?? original.excludes,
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
