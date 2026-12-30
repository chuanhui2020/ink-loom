import { runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { estimateTokens } from "../../shared/tokens";
import { CAST_MAX, DEFAULT_AUTHOR_SETTINGS, EMPTY_BRIEF, PICK_LIMITS, type BibleEntry, type ContextCoverage, type ContextPreview, type Job, type JobDetail, type JobManifest, type ManifestPage } from "../../shared/types";
import { gather } from "../../worker/ai/gather";
import { findPassages, passageQuery } from "../../worker/jobs/recall";
import { getDb } from "../../worker/lib";
import { Author } from "./helpers";
import { Kit, stub, tools } from "./kit";

const scenario = async () => {
  const kit = await Kit.create();
  const { author, novelId, chapterId } = kit;
  const add = (volume: string, title: string) => author.call<{ id: string }>("POST", `/volumes/${volume}/chapters`, { title }).then((c) => c.id);
  const first = (await author.detail(novelId)).volumes[0]!.id;
  await author.write(chapterId, "第一个夜晚。");
  await author.call("PATCH", `/chapters/${chapterId}`, { summary: "首章摘要" });
  const second = await add(first, "门外");
  await author.write(second, "她走出门去。");
  const { id: volume } = await author.call<{ id: string }>("POST", `/novels/${novelId}/volumes`, { title: "新卷" });
  const third = await add(volume, "院中");
  await author.write(third, "她抬头看见了老陆。");
  await add(volume, "预留空章");
  const current = await add(volume, "交手");
  await author.call("PATCH", `/chapters/${current}`, { brief: { ...EMPTY_BRIEF, points: ["拔刀交手"], targetWords: 500 } });
  const future = await add(volume, "未来");
  await author.write(future, "未发生的事。");
  const person = await author.call<BibleEntry>("POST", `/novels/${novelId}/bible`, {
    kind: "character", name: "陆沉", aliases: ["老陆"], content: "旧事".repeat(400) + "左手已废。", pinned: false,
  });
  return { ...tools(kit), first, current, second, third, person, path: `/chapters/${current}` };
};

describe.concurrent("发送的上下文", () => {
  test("定位目录后修改正文，摘要任务和最近前章都按同一批次的正文、版本读取，目标章移位要重查", async ({ expect }) => {
    const { author, novelId, third, current } = await scenario();
    const authorId = (await env.DB.prepare("select author_id from novels where id = ?").bind(novelId).first<string>("author_id"))!;
    const db = getDb(env);
    const batch = db.batch.bind(db);
    let beforeRead: () => Promise<unknown> = () => author.write(third, "改稿时她没有出门。");
    db.batch = async (queries) => {
      await beforeRead();
      return batch(queries);
    };
    const { source } = await gather(db, current, authorId);
    expect(source.recent.at(-1)).toMatchObject({ id: third, body: "改稿时她没有出门。" });
    expect(source.written?.at(-1)?.version).toBe((await author.chapter(third)).chapter.version);
    beforeRead = () => author.write(third, "第二次改稿。");
    const summary = await gather(db, third, authorId, "summary");
    expect(summary.draft).toBe("第二次改稿。");
    expect(summary.chapter.version).toBe((await author.chapter(third)).chapter.version);
    expect(summary.source.recent).toEqual([]);
    beforeRead = () => env.DB.prepare("update chapters set position = 0 where id = ?").bind(current).run();
    await expect(gather(db, current, authorId)).rejects.toMatchObject({ status: 409, code: "chapter_moved" });
  });

  test("本书用量只统计最近 100 个任务，返回按模型汇总的数字，不返回个人稿件或模型配置", async ({ expect }) => {
    const { author, novelId, chapterId, model, generate, follow, seen } = tools(await Kit.create());
    const usage = () => author.call("GET", `/novels/${novelId}/context-usage`);
    expect(await usage()).toEqual([]);
    await author.write(chapterId, "沈砚赴约。");
    const created = await generate({ modelId: await model("fake-bad-story"), action: "summarize" });
    expect((await follow(created.id)).status).toBe("done");
    // 生成任务里保留了合法的模型快照。复制元数据构造老任务，不需要实际调用 101 次。
    const insert = env.DB.prepare(`insert into generation_jobs
      (id, author_id, novel_id, group_id, action, model, request, manifest, status, disposition, usage, summary_result, created_at)
      select 'usage-' || ? || id, author_id, novel_id, group_id, action, model, request, manifest, status, disposition, ?, ?, created_at + ?
      from generation_jobs where id = ?`);
    const tokens = JSON.stringify({ input: 4, cacheRead: 3, cacheWrite: 1, output: 2, estimatedInput: 10, inputEstimated: false });
    for (let start = 1; start <= 100; start += 20) await env.DB.batch(Array.from({ length: 20 }, (_, offset) => {
      const i = start + offset;
      return insert.bind(i, tokens, i === 1 ? "invalid" : "noChanges", i, created.id);
    }));
    expect(await usage()).toEqual([{
      modelLabel: "fake-bad-story", providerName: "假模型", compared: 100, estimated: 1000, actual: 800,
      summaries: 100, invalid: 1, budget: 0, storyChanged: 0,
    }]);
    expect(await seen()).toHaveLength(1);
    const other = await author.novel();
    expect(await author.call("GET", `/novels/${other.id}/context-usage`)).toEqual([]);
  });

  test("打开清单不下载稿件和选区，等待任务结束不下载清单，完整详情仍兼容旧调用方", async ({ expect }) => {
    const { author, model, generate, job, follow, novelId, chapterId } = tools(await Kit.create());
    const selection = "选中的旧稿。".repeat(200);
    const anchor = { from: 1, to: selection.length + 1, version: 1, before: "", after: "", original: selection };
    const { id } = await generate({ modelId: await model("fake-plain"), action: "polish", selection, anchor });
    expect((await follow(id)).status).toBe("done");
    const full = await job(id);
    expect(full.text).toBeTruthy();
    expect(full.anchor).toEqual(anchor);
    const tray = await author.call("GET", `/novels/${novelId}/jobs?view=tray`);
    expect(tray).toMatchObject([{ id, chapterId, action: "polish", status: "done", groupId: full.groupId }]);
    expect(JSON.stringify(tray)).not.toMatch(/选中的旧稿|anchor|manifest|usage|"text"/);
    expect(await author.call("GET", `/novels/${novelId}/jobs`)).toMatchObject([{ id, anchor }]);
    expect(await author.call("GET", `/chapters/${chapterId}/jobs`)).toMatchObject([{ id, anchor, text: full.text }]);
    const view = await author.call<JobManifest>("GET", `/jobs/${id}?view=manifest`);
    expect(view.manifest).toEqual(full.manifest);
    expect(view.estimatedInputTokens).toEqual(full.estimatedInputTokens);
    expect(view.checkResult).toBeNull();
    expect(view.outlineResult).toBeNull();
    expect(view).not.toHaveProperty("text");
    expect(view).not.toHaveProperty("anchor");
    expect(JSON.stringify(view)).not.toContain("选中的旧稿");
    expect(await author.call("GET", `/jobs/${id}?view=result`)).toEqual({ id, text: full.text, status: "done", error: null });
  });

  test("按页找回超过七天的清单，同一时间的任务不重不漏，支持本章、动作和异常筛选", async ({ expect }) => {
    const { author, novelId, chapterId, model, generate, follow, seen } = tools(await Kit.create());
    const task = await generate({ modelId: await model("fake-plain"), action: "check" });
    await follow(task.id);
    const insert = env.DB.prepare(`insert into generation_jobs
      (id, author_id, novel_id, chapter_id, group_id, action, model, request, manifest, status, disposition, usage, summary_result, created_at)
      select 'past-' || ? || id, author_id, novel_id, chapter_id, group_id, 'summarize', model, request, manifest, status, disposition, usage, ?, 1000
      from generation_jobs where id = ?`);
    for (let n = 0; n < 3; n++) await env.DB.batch(Array.from({ length: 15 }, (_, offset) =>
      insert.bind(n * 15 + offset, offset === 0 ? "invalid" : "noChanges", task.id)));
    const path = `/novels/${novelId}/jobs?view=history`;
    const page = (args = "") => author.call<ManifestPage>("GET", path + args);
    const first = await page();
    expect(first.items).toHaveLength(20);
    expect(first.items[0]).toMatchObject({ action: "check", id: task.id, title: "第一章" });
    expect(JSON.stringify(first)).not.toMatch(/anchor|request|manifest|usage|checkResult|"text"|providerId|baseUrl/);
    // 查阅中多一份新结果，不会把旧页末尾挤到第二页。
    await insert.bind("more", "skipped", task.id).run();
    await env.DB.prepare("update generation_jobs set created_at = 2000 where id = ?").bind("past-more" + task.id).run();
    const second = await page("&cursor=" + first.next);
    const third = await page("&cursor=" + second.next);
    expect(second.items).toHaveLength(20);
    expect(third.items).toHaveLength(6);
    expect(third.next).toBeUndefined();
    const ids = new Set([...first.items, ...second.items, ...third.items].map((j) => j.id));
    expect(ids.size).toBe(46);
    expect(ids.has("past-more" + task.id)).toBe(false);
    expect((await page("&filter=attention")).items.map((j) => j.summaryResult)).toEqual(["skipped", "invalid", "invalid", "invalid"]);
    expect((await page("&filter=check&chapterId=" + chapterId)).items).toEqual([first.items[0]]);
    const other = await author.novel();
    expect((await page("&chapterId=" + other.chapterId)).items).toHaveLength(0);
    expect(await author.call("GET", `/novels/${other.id}/jobs?view=history`)).toEqual({ items: [] });
    expect((await author.raw("GET", path + "&filter=other")).status).toBe(400);
    expect((await author.raw("GET", path + "&cursor=bad")).status).toBe(400);
    expect(await author.call("GET", `/novels/${novelId}/jobs?view=tray`)).toHaveLength(1);
    expect(await seen()).toHaveLength(1);
  });

  test("长章按需展开，拼接后与完整预览相同，已排除的长章不下载，原稿更新需重新预览", async ({ expect }) => {
    const { author, chapterId, third, path, model, seen } = await scenario();
    const modelId = await model("fake-plain");
    const second = await Author.create();
    await author.write(chapterId, "前文内容".repeat(1100));
    await author.call("PATCH", `/chapters/${third}`, { title: "第三章\r\n院中" });
    const { version } = await author.write(third, "   长夜行。" + "窗外，雨落了下来。".repeat(400) + "老陆站在门外。  \n");
    const input = { modelId, action: "chapter", excludes: [`previous:${chapterId}`] };
    const full = await author.call<ContextPreview>("POST", path + "/context", input);
    const compact = await author.call<ContextPreview>("POST", path + "/context?view=compact", input);
    expect(compact.inputTokens).toBe(full.inputTokens);
    expect(compact.estimatedCostMicros).toBe(full.estimatedCostMicros);
    expect(JSON.stringify(compact)).not.toMatch(/前文内容|长夜行|窗外/);
    expect(compact.items.filter((c) => c.deferred).map((c) => c.included)).toEqual([false, true]);
    expect(compact.items.find((c) => c.deferred?.chapterId === third)?.text).toBe("【上一章原文：第三章 院中】\n");
    for (const item of compact.items.filter((i) => i.deferred)) {
      const { chapterId, version } = item.deferred!;
      const { draft } = await author.call<{ draft: string }>("GET", `/chapters/${chapterId}/context-body?version=${version}`);
      expect(full.items.find((i) => i.key === item.key)?.text).toBe(item.text + draft);
    }
    const body = `/chapters/${third}/context-body`;
    expect((await author.raw("GET", body)).status).toBe(400);
    expect((await second.raw("GET", body + "?version=" + version)).status).toBe(404);
    await author.write(third, "另一窗口的新正文。");
    const mismatch = await author.raw("GET", body + "?version=" + version);
    expect(mismatch.status).toBe(409);
    expect(await mismatch.text()).not.toContain("新正文");
    expect(await seen()).toHaveLength(0);
  });

  test("首轮只返回输出用量时会补算输入，第二轮保留实际用量，整次任务不参与偏差比较", async ({ expect }) => {
    const { author, novelId, generate, model, job, follow } = tools(await Kit.create());
    const { id } = await generate({ action: "chapter", modelId: await model("fake-partial-usage"), mode: "segmented" });
    expect((await follow(id)).status).toBe("done");
    const { usage, usageEstimated, costMicros } = await job(id);
    expect(usageEstimated).toBe(true);
    expect(usage).toMatchObject({ calls: 2, inputEstimated: true });
    const [first, second] = usage.rounds!;
    expect(first?.input).toBeUndefined();
    expect(second?.input).toBeGreaterThan(0);
    expect(usage.input).toBe(first!.estimatedInput + second!.input!);
    expect(costMicros).toBe(usage.input + usage.output * 10);
    expect(await author.call("GET", `/novels/${novelId}/context-usage`)).toEqual([]);
  });

  test("预算、原文章数和不同动作的模板同时保存时互不覆盖", async ({ expect }) => {
    const { author } = await Kit.create();
    const patches = [{ contextBudget: 9100 }, { recentChapters: 7 }, { templates: { chapter: "写{{要点}}" } }, { templates: { continue: "接{{前文}}" } }];
    await Promise.all(patches.map((patch) => author.call("PATCH", "/author-settings", patch)));
    const expected = { contextBudget: 9100, recentChapters: 7, templates: { chapter: "写{{要点}}", continue: "接{{前文}}" } };
    expect(await author.call("GET", "/author-settings")).toEqual(expected);
    expect(await author.call("PATCH", "/author-settings", { templates: { continue: "" } })).toEqual({
      ...expected, templates: { chapter: "写{{要点}}", continue: "" },
    });
  });

  test.each(["fake-plain", "fake-length", "fake-short"])("小输入上限的 %s 逐段写或补写时，后续请求也遵守上限", async (name) => {
    const { author, chapterId, model, generate, seen, follow, job } = tools(await Kit.create());
    const caps = { contextWindow: 4000, maxOutput: 3000, maxInput: 950, thinking: "none", efforts: [], sampling: true };
    const modelId = await model(name, "openai", { caps });
    const segmented = name === "fake-plain";
    const points = ["沈砚赴约", "发现旧印" + (segmented ? "要点".repeat(55) : "")];
    await author.call("PATCH", `/chapters/${chapterId}`, { brief: { ...EMPTY_BRIEF, points, targetWords: 3000 } });
    const input = { modelId, action: "chapter", mode: segmented ? "segmented" : "oneshot" } as const;
    const preview = await author.call<ContextPreview>("POST", `/chapters/${chapterId}/context`, input);
    expect(preview.segments).toEqual(segmented ? { calls: 2, inputTokens: preview.inputTokens + caps.maxInput } : undefined);
    const created = await generate(input);
    expect((await follow(created.id)).status).toBe("done");
    const calls = await seen();
    // 截断后接写的部分较短，未到目标六成时还会补写一次。
    expect(calls).toHaveLength(name === "fake-length" ? 3 : 2);
    for (const call of calls.slice(1)) expect(call.body.messages.at(-2)!.content).toBeTruthy();
    if (segmented) expect(calls[1]!.body.messages.at(-1)!.content).toContain(points[1]);
    const estimates = calls.map((c) => estimateTokens(c.body.messages.map((m) => m.content).join("\n\n")));
    for (const n of estimates) expect(n).toBeLessThanOrEqual(caps.maxInput);
    const { usage } = await job(created.id);
    expect(usage).toMatchObject({ calls: calls.length, estimatedInput: estimates.reduce((sum, n) => sum + n, 0) });
    expect(usage.rounds?.map((r) => r.estimatedInput)).toEqual(estimates);
    expect(usage.rounds?.reduce((n, r) => n + r.input!, 0)).toBe(usage.input + usage.cacheRead + usage.cacheWrite);
    expect(usage.rounds?.[0]?.history).toBeUndefined();
    for (const [i, call] of calls.entries()) {
      if (i) expect(usage.rounds![i]!.history).toBe(estimateTokens(call.body.messages.at(-2)!.content));
    }
  });

  test("换到小窗口断点续写只发送末尾，清单记录实际截取的长度，原稿仍完整保留", async ({ expect }) => {
    const { author, model, generate, seen, follow } = tools(await Kit.create());
    const first = await generate({ action: "chapter", modelId: await model("fake-cut") });
    const cut = await follow(first.id);
    const caps = { contextWindow: 4000, maxOutput: 3000, maxInput: 720, thinking: "none", efforts: [], sampling: true };
    const modelId = await model("fake-plain", "openai", { caps });
    const resume = await author.call<Job>("POST", `/jobs/${first.id}/again`, { mode: "resume", modelId });
    const result = await follow(resume.id);
    expect(result.status).toBe("done");
    expect(result.text.startsWith(cut.text.slice(0, 90))).toBe(true);
    const messages = (await seen())[1]!.body.messages;
    expect(estimateTokens(messages.map((m) => m.content).join("\n\n"))).toBeLessThanOrEqual(caps.maxInput);
    const sent = messages.at(-2)!.content;
    expect(sent.length).toBeLessThan(cut.text.length);
    expect(cut.text).toContain(sent);
    const job = await author.call<JobDetail>("GET", `/jobs/${resume.id}`);
    expect(job.manifest.find((i) => i.key === "prior")).toMatchObject({ title: "断点前已写内容（结尾部分）", tokens: estimateTokens(sent) + 1 });
    expect(job.estimatedInputTokens).toBeLessThanOrEqual(caps.maxInput);
  });
  test("跨卷跳过空章，按目录顺序带原文，改完设置和材料后仍能读到旧清单", async ({ expect }) => {
    const { author, model, seen, follow, path, novelId, person, chapterId } = await scenario();
    const modelId = await model("fake-plain");
    const input = { action: "chapter", modelId };
    const preview = await author.call<ContextPreview>("POST", `${path}/context`, input);
    const created = await author.call<Job>("POST", `${path}/generate`, input);
    await follow(created.id);
    const sent = (await seen())[0]!.body.messages[0]!.content;
    expect(sent).toMatch(/第一个夜晚。[\s\S]+她走出门去。[\s\S]+她抬头看见了老陆。/);
    expect(sent).not.toMatch(/首章摘要|未发生的事/);
    expect(sent).toContain("左手已废。");
    const get = () => author.call<JobDetail>("GET", `/jobs/${created.id}`);
    const old = await get();
    expect(old.estimatedInputTokens).toBe(preview.inputTokens);
    expect(old.manifest.map((i) => i.key)).toEqual(preview.items.filter((i) => i.included).map((i) => i.key));
    expect(old.manifest.every((i) => !("text" in i))).toBe(true);
    expect(old.usage.input).toBeGreaterThan(0);
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    await author.call("PATCH", `/chapters/${chapterId}`, { summary: "后来重写" });
    await author.call("PATCH", `/bible/${person.id}`, { name: "新名字" });
    expect((await get()).manifest).toEqual(old.manifest);
    const after = await author.call<ContextPreview>("POST", `${path}/context`, input);
    expect(after.items.filter((i) => i.kind === "previous")).toHaveLength(1);
    expect(after.items.find((i) => i.key === `summary:${chapterId}`)?.text).toContain("后来重写");
    for (const list of [`/novels/${novelId}/jobs`, `${path}/jobs`]) {
      expect((await author.call<Job[]>("GET", list))[0]).not.toHaveProperty("manifest");
    }
    const legacy = [{ key: "old", title: "旧条目", kind: "bible", tokens: 30 }];
    await env.DB.prepare("update generation_jobs set manifest = ? where id = ?").bind(JSON.stringify(legacy), created.id).run();
    expect(await get()).toMatchObject({ estimatedInputTokens: 30, manifest: [{ ...legacy[0], included: true, pinned: false }] });
  });

  test("再写一份和断点续写采用当前选择，旧请求沿用原选择，历史清单不变", async ({ expect }) => {
    const { author, path, chapterId, person, model, follow, job, seen } = await scenario();
    const modelId = await model("fake-plain");
    const summary = `summary:${chapterId}`;
    const character = `bible:${person.id}`;
    const first = await author.call<Job>("POST", `${path}/generate`, { action: "chapter", modelId, pins: [summary], excludes: [character] });
    await follow(first.id);
    const original = (await job(first.id)).manifest;
    const again = async (mode: "regenerate" | "resume", picks?: { pins: string[]; excludes: string[] }) => {
      const next = await author.call<Job>("POST", `/jobs/${first.id}/again`, { mode, ...picks });
      expect((await follow(next.id)).status).toBe("done");
      expect(next.groupId).toBe(first.groupId);
      return (await job(next.id)).manifest;
    };
    expect(await again("regenerate")).toEqual(original);
    const fresh = await again("regenerate", { pins: [], excludes: [] });
    expect(fresh.some((i) => i.key === character && i.included)).toBe(true);
    expect(fresh.some((i) => i.key === summary)).toBe(false);
    expect(JSON.stringify((await seen()).at(-1)!.body)).toContain("第一个夜晚。");
    const resumed = await again("resume", { pins: [character], excludes: [`previous:${chapterId}`, summary] });
    expect(resumed.find((i) => i.key === character)).toMatchObject({ included: true, pinned: true });
    expect(JSON.stringify((await seen()).at(-1)!.body)).not.toMatch(/第一个夜晚。|首章摘要/);
    expect((await job(first.id)).manifest).toEqual(original);
  });

  test("前卷有卷摘要时不用章摘要，清空卷摘要后按顺序退回到各章摘要", async ({ expect }) => {
    const { author, model, path, first, second, third, chapterId } = await scenario();
    const modelId = await model("fake-plain");
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    await author.call("PATCH", `/chapters/${second}`, { summary: "第二章摘要" });
    for (const summary of ["前卷概括", "　 \n　"]) {
      await author.call("PATCH", `/volumes/${first}`, { summary });
      const ctx = await author.call<ContextPreview>("POST", `${path}/context`, { action: "chapter", modelId });
      const past = ctx.items.filter((i) => i.included && (i.kind === "summary" || i.kind === "previous"));
      const earlier = summary.trim() ? [`volume:${first}`] : [`summary:${chapterId}`, `summary:${second}`];
      expect(past.map((i) => i.key)).toEqual([...earlier, `previous:${third}`]);
      const coverage = await author.call<ContextCoverage>("POST", `${path}/context?coverage=1`, { action: "chapter", modelId });
      expect(coverage.includedVolumes).toEqual(summary.trim() ? [first] : []);
      expect(coverage.fullChapters).toEqual([third]);
    }
  });

  test("确认摘要只标记看过的版本，不能覆盖其他窗口的新摘要或目录，别的作者不能操作", async ({ expect }) => {
    const { author, novelId, first, chapterId, second } = await scenario();
    const other = (await Kit.create()).author;
    const chapterPath = `/chapters/${chapterId}`;
    const volumePath = `/volumes/${first}`;
    const volume = async () => (await author.detail(novelId)).volumes[0]!;
    const old = (await author.chapter(chapterId)).chapter;
    await author.call("PATCH", volumePath, { summary: "作者核对过的卷摘要" });
    const { orderVersion, summary } = await volume();
    const review = { summary, orderVersion, lastSummaryAt: old.summaryAt };
    const chapterReview = { summary: old.summary, version: old.version };
    expect((await other.raw("POST", `${chapterPath}/confirm-summary`, chapterReview)).status).toBe(404);
    expect((await other.raw("POST", `${volumePath}/confirm-summary`, review)).status).toBe(404);
    const { version } = await author.write(chapterId, "另一个窗口改过的正文。");
    expect((await author.raw("POST", `${chapterPath}/confirm-summary`, chapterReview)).status).toBe(409);
    await author.call("POST", `${chapterPath}/confirm-summary`, { ...chapterReview, version });
    expect((await author.chapter(chapterId)).chapter).toMatchObject({ summaryVersion: version, summaryAt: old.summaryAt, summaryEdited: true });
    await author.call("PATCH", chapterPath, { summary: "另一个窗口的新摘要" });
    expect((await author.raw("POST", `${chapterPath}/confirm-summary`, { ...chapterReview, version })).status).toBe(409);
    expect((await author.raw("POST", `${volumePath}/confirm-summary`, review)).status).toBe(409);
    const latest = (await author.chapter(chapterId)).chapter;
    expect(latest.summary).toBe("另一个窗口的新摘要");
    const changed = { ...review, lastSummaryAt: latest.summaryAt };
    await author.call("DELETE", `/chapters/${second}`);
    expect((await author.raw("POST", `${volumePath}/confirm-summary`, changed)).status).toBe(409);
    expect((await volume()).summaryOrderChanged).toBe(true);
    await author.call("POST", `${volumePath}/confirm-summary`, { ...changed, orderVersion: (await volume()).orderVersion });
    expect(await volume()).toMatchObject({ summary, summaryEdited: true, summaryOrderChanged: false });
    await author.call("PATCH", chapterPath, { summary: "" });
    await author.call("POST", `${volumePath}/confirm-summary`, { summary, orderVersion: (await volume()).orderVersion, lastSummaryAt: null });
    expect((await volume()).summaryOrderChanged).toBe(false);
  });

  test("清空正文后保留旧自动摘要供核对，暂停章、卷摘要，作者确认或手写后可以继续使用", async ({ expect }) => {
    const { author, novelId, first, chapterId, second, path, model, follow } = await scenario();
    const modelId = await model("fake-plain");
    const summarize = async () => {
      const job = await author.call<Job>("POST", `/volumes/${first}/summarize`, { modelId });
      await follow(job.id);
    };
    const past = async () => {
      const ctx = await author.call<ContextPreview>("POST", `${path}/context`, { action: "check", modelId });
      return ctx.items.filter((i) => i.included && i.kind === "summary").map((i) => i.key);
    };
    const chapter = `/chapters/${chapterId}`;
    await follow((await author.call<Job>("POST", `${chapter}/generate`, { action: "summarize", modelId })).id);
    const { summary } = (await author.chapter(chapterId)).chapter;
    await summarize();
    expect(await past()).toEqual([`volume:${first}`]);
    await author.write(chapterId, "");
    expect((await author.chapter(chapterId)).chapter).toMatchObject({ summary, summaryEdited: false, wordCount: 0 });
    expect((await author.detail(novelId)).volumes[0]?.summaryOrderChanged).toBe(true);
    expect(await past()).toEqual([]);
    const blocked = await author.raw("POST", `/volumes/${first}/summarize`, { modelId });
    expect(await blocked.json()).toMatchObject({ code: "no_summaries" });
    await author.call("PATCH", chapter, { summary });
    expect(await past()).toEqual([`summary:${chapterId}`]);
    await summarize();
    await author.call("PATCH", chapter, { summary: "" });
    expect(await past()).toEqual([]);
    await author.call("PATCH", `/chapters/${second}`, { summary: "作者保留的情节" });
    await author.write(second, "");
    expect(await past()).toEqual([`summary:${second}`]);
    await summarize();
    expect(await past()).toEqual([`volume:${first}`]);
  });

  test("跨卷移动后不泄露后文，晚到的旧卷摘要不覆盖，确认或重写后恢复使用", async ({ expect }) => {
    const { author, novelId, model, path, first, second, chapterId, follow } = await scenario();
    const modelId = await model("fake-plain");
    const novel = await author.detail(novelId);
    const next = novel.volumes[1]!.id;
    const rest = novel.chapters.filter((c) => c.volumeId === next).map((c) => c.id);
    const order = (volumes: { id: string; chapters: string[] }[]) => author.call("PUT", `/novels/${novelId}/order`, { volumes });
    const volumePath = `/volumes/${first}`;
    const old = "她走出门去，门外就是凶手。";
    const confirm = () => author.call("PATCH", volumePath, { summary: old });
    const past = async (action = "chapter") => {
      const ctx = await author.call<ContextPreview>("POST", `${path}/context`, { action, modelId, pins: [`volume:${first}`] });
      return ctx.items.filter((i) => i.included && i.kind === "summary").map((i) => i.text).join("\n");
    };
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    await author.call("PATCH", `/chapters/${second}`, { summary: "门外就是凶手" });
    await confirm();
    await author.call("PATCH", `/volumes/${next}`, { summary: "一场夜雨" });
    // 历史库的卷摘要没有时间，目录没有改过时仍可用。
    await env.DB.prepare("update volumes set summary_at = null where id = ?").bind(first).run();
    expect(await past()).toContain(old);
    const slow = await author.call<Job>("POST", `${volumePath}/summarize`, { modelId: await model("fake-slow") });
    await order([{ id: first, chapters: [chapterId] }, { id: next, chapters: [...rest, second] }]);
    expect((await follow(slow.id)).status).toBe("done");
    expect(await author.call("GET", `/jobs/${slow.id}?view=result`)).toMatchObject({ summaryResult: "skipped" });
    const detail = await author.detail(novelId);
    expect(detail.volumes).toMatchObject([
      { id: first, summary: old, summaryEdited: true, summaryOrderChanged: true },
      { id: next, summary: "一场夜雨", summaryOrderChanged: true },
    ]);
    for (const action of ["chapter", "outline", "check"]) {
      const sent = await past(action);
      expect(sent).toContain("首章摘要");
      expect(sent).not.toContain("凶手");
    }
    expect((await author.raw("POST", `${volumePath}/summarize`, { modelId, keepEdited: true })).status).toBe(409);
    await confirm();
    expect(await past()).toContain(old);
    const job = await author.call<Job>("POST", `${volumePath}/summarize`, { modelId });
    const written = await follow(job.id);
    expect(await past()).toContain(written.text);
    await author.call("DELETE", `/chapters/${chapterId}`);
    expect(await past()).toBe("");
    expect((await author.detail(novelId)).volumes[0]).toMatchObject({ summary: written.text, summaryOrderChanged: true });
  });

  test("整卷移动不影响卷摘要，卷内调序、追加章节后暂停，重写后继续使用", async ({ expect }) => {
    const { author, novelId, model, first, second, chapterId, follow } = await scenario();
    const modelId = await model("fake-plain");
    const novel = await author.detail(novelId);
    const next = novel.volumes[1]!.id;
    const other = { id: next, chapters: novel.chapters.filter((c) => c.volumeId === next).map((c) => c.id) };
    const volumePath = `/volumes/${first}`;
    const changed = async () => (await author.detail(novelId)).volumes.find((v) => v.id === first)!.summaryOrderChanged;
    const rewrite = async () => {
      const job = await author.call<Job>("POST", `${volumePath}/summarize`, { modelId, keepEdited: true });
      expect((await follow(job.id)).status).toBe("done");
      expect(await changed()).toBe(false);
    };
    await rewrite();
    for (const ids of [[chapterId, second], [second, chapterId]]) {
      await author.call("PUT", `/novels/${novelId}/order`, { volumes: [other, { id: first, chapters: ids }] });
      expect(await changed()).toBe(ids[0] === second);
    }
    await rewrite();
    await author.call("POST", `${volumePath}/chapters/batch`, { chapters: [{ title: "外传", body: "天亮了。" }] });
    expect(await changed()).toBe(true);
    await rewrite();
    await author.call("POST", `${volumePath}/chapters`, { title: "尾声" });
    expect(await changed()).toBe(true);
  });

  test.each(["outline", "check"] as const)("%s 同样带上完整设定和上一章原文，保存清单", async (action) => {
    const { author, path, model, seen, follow, job } = await scenario();
    const input = { action, modelId: await model("fake-plain"), instruction: "两人交手" };
    const preview = await author.call<ContextPreview>("POST", `${path}/context`, input);
    expect(await seen()).toEqual([]);
    const created = await author.call<Job>("POST", `${path}/generate`, input);
    const result = await follow(created.id);
    expect(result.status).toBe("done");
    const calls = await seen();
    const sent = calls.at(-1)!.body.messages[0]!.content;
    expect(sent).toContain("左手已废。");
    expect(sent).toContain("她抬头看见了老陆。");
    expect(sent).not.toMatch(/只写正文|未发生的事/);
    expect(sent).toContain(preview.items.find((i) => i.kind === "previous" && i.included)!.text);
    const view = await author.call<JobManifest>("GET", `/jobs/${created.id}?view=manifest`);
    expect(view.outlineResult).toBe(action === "outline" ? result.text : null);
    expect(view.checkResult).toBe(action === "check" ? result.text : null);
    if (action === "outline") expect(calls[0]!.body.messages.at(-1)!.content).toBe(preview.items.find((i) => i.key === "request")!.text);
    expect((await job(created.id)).manifest.filter((i) => i.kind === "previous")).toHaveLength(3);
  });

  test("原文范围缩小或卷摘要替代章摘要时，提醒清单外的钉住，不算作预算不足", async ({ expect }) => {
    const { author, model, chapterId, path, first, second, third, seen } = await scenario();
    const input = { action: "chapter", modelId: await model("fake-plain"), pins: [`summary:${chapterId}`, `previous:${second}`, `previous:${third}`] };
    const coverage = () => author.call<ContextCoverage>("POST", `${path}/context?coverage=1`, input);
    expect((await coverage()).inactivePins).toBeUndefined();
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    expect(await coverage()).toMatchObject({ inactivePins: 1, missingPins: [] });
    await author.call("PATCH", `/volumes/${first}`, { summary: "前卷已有概括。" });
    expect(await coverage()).toMatchObject({ inactivePins: 2, missingPins: [] });
    for (const [key, limit] of Object.entries(PICK_LIMITS)) {
      const res = await author.raw("POST", `${path}/generate`, { ...input, [key]: Array(limit + 1).fill("sample") });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ message: expect.stringContaining("发送内容") });
    }
    expect((await author.raw("PATCH", path, { brief: { ...EMPTY_BRIEF, characters: Array(CAST_MAX + 1).fill("x") } })).status).toBe(400);
    expect(await seen()).toEqual([]);
  });

  test("钉住原文却只放得下结尾时，提醒和清单区分部分带上与完全没带", async ({ expect }) => {
    const { author, model, path, third, follow, job } = await scenario();
    await author.write(third, "起笔" + "雪".repeat(5000) + "收尾");
    await author.call("PATCH", "/author-settings", { contextBudget: 4800 });
    const input = { action: "chapter", modelId: await model("fake-plain"), pins: [`previous:${third}`] };
    const coverage = await author.call<ContextCoverage>("POST", `${path}/context?coverage=1`, input);
    const title = "上一章原文：院中（结尾部分）";
    expect(coverage.partialPin).toBe(title);
    expect(coverage.missingPins).toEqual([]);
    expect(coverage.fullChapters).not.toContain(third);
    const created = await author.call<Job>("POST", `${path}/generate`, input);
    expect((await follow(created.id)).status).toBe("done");
    expect((await job(created.id)).manifest.find((i) => i.pinned)).toMatchObject({ included: true, title });
  });

  test("旧设置补默认值，超界设置不保存，模型输入限制和钉住提醒都落实到发送", async ({ expect }) => {
    const { author, path, model, seen, follow, person } = await scenario();
    expect(await author.call("GET", "/author-settings")).toEqual(DEFAULT_AUTHOR_SETTINGS);
    for (const recentChapters of [0, 11, 2.5]) expect((await author.raw("PATCH", "/author-settings", { recentChapters })).status).toBe(400);
    expect(await author.call("PATCH", "/author-settings", { recentChapters: 10 })).toMatchObject({ recentChapters: 10 });
    await author.call("PATCH", `/bible/${person.id}`, { pinned: true });
    const caps = { contextWindow: 9000, maxOutput: 3000, maxInput: 750, thinking: "none", efforts: [], sampling: true };
    const modelId = await model("fake-plain", "openai", { caps });
    const input = { action: "chapter", modelId };
    const coverage = await author.call<ContextCoverage>("POST", `${path}/context?coverage=1`, input);
    expect(coverage.missingPins).toEqual(["人物：陆沉"]);
    const created = await author.call<Job>("POST", `${path}/generate`, input);
    await follow(created.id);
    const done = await author.call<JobDetail>("GET", `/jobs/${created.id}`);
    expect(done.manifest.find((i) => i.pinned)).toMatchObject({ included: false, reason: "budget", title: "人物：陆沉" });
    expect(done.estimatedInputTokens).toBeLessThanOrEqual(750);
    const sent = (await seen())[0]!.body.messages.map((m) => m.content).join("\n\n");
    expect(sent).not.toContain("左手已废。");
    expect(estimateTokens(sent)).toBeLessThanOrEqual(750);
    for (const route of ["context", "generate"]) {
      const res = await author.raw("POST", `${path}/${route}`, { action: "polish", modelId, selection: "字".repeat(1000) });
      expect(await res.json()).toMatchObject({ code: "context_overflow" });
    }
    expect(await seen()).toHaveLength(1);
  });
});

test("三章合计超过 2 MiB 的前情可完整发送，任务重启记录不重复存提示词", async () => {
  const { author, novelId, chapterId, model, follow, job } = tools(await Kit.create());
  const caps = { contextWindow: 1_000_000, maxInput: 922_000, maxOutput: 32000, thinking: "none", efforts: [], sampling: true };
  const modelId = await model("fake-plain", "openai", { caps });
  await author.call("PATCH", "/author-settings", { contextBudget: 1_000_000 });
  const volume = (await author.detail(novelId)).volumes[0]!;
  let id = chapterId;
  for (let i = 0; i < 3; i++) {
    await author.write(id, "夜雨".repeat(118_000));
    id = (await author.call<{ id: string }>("POST", `/volumes/${volume.id}/chapters`, { title: `第${i + 2}章` })).id;
  }
  await author.call("PATCH", `/chapters/${id}`, { brief: { ...EMPTY_BRIEF, points: ["雨停"], targetWords: 500 } });
  const preview = await author.call<ContextPreview>("POST", `/chapters/${id}/context?view=compact`, { action: "chapter", modelId });
  expect(preview.items.filter((i) => i.deferred && i.included)).toHaveLength(3);
  expect(new TextEncoder().encode(JSON.stringify(preview)).length).toBeLessThan(4000);
  const task = await author.call<Job>("POST", `/chapters/${id}/generate`, { action: "chapter", modelId });
  expect((await follow(task.id)).status).toBe("done");
  const result = await job(task.id);
  expect(result.manifest.filter((i) => i.kind === "previous" && i.included)).toHaveLength(3);
  expect(result.usage.input).toBeGreaterThan(708_000);
  expect(result.estimatedInputTokens).toBeLessThanOrEqual(caps.maxInput);
  expect(result.estimatedInputTokens).toBe(preview.inputTokens);
  const saved = await runInDurableObject(stub(task.id), (_, state) =>
    state.storage.sql.exec<{ value: string }>("select value from meta where key = 'plan'").one().value);
  expect(JSON.parse(saved)).toMatchObject({ jobId: task.id, action: "chapter", sink: null });
  expect(saved).not.toMatch(/夜雨|雨停|"system"|"user"|"prior"|"points"/);
});

test("百章旧稿按批回查，能找到最早一章，正文生成仍只有一次调用", async () => {
  const { author, chapterId, novelId, model, seen, follow } = tools(await Kit.create());
  const modelId = await model("fake-plain");
  const volume = (await author.detail(novelId)).volumes[0]!;
  await author.write(chapterId, "匣子里只有七枚**铜**针。");
  await author.call("PATCH", `/chapters/${chapterId}`, { title: "初遇", summary: "雨停。" });
  const paragraphs = ("雪落在屋瓦上，檐下的灯亮了起来。远处更鼓响了三声。\n\n").repeat(112);
  for (let i = 0; i < 5; i++) {
    await author.call("POST", `/volumes/${volume.id}/chapters/batch`, {
      chapters: Array.from({ length: 20 }, (_, n) => ({ title: `第${2 + i * 20 + n}章`, body: paragraphs })),
    });
  }
  const { id } = await author.call<{ id: string }>("POST", `/volumes/${volume.id}/chapters`, { title: "归来" });
  await author.call("PATCH", `/chapters/${id}`, { brief: { ...EMPTY_BRIEF, points: ["八枚铜针"], targetWords: 500 } });
  for (const action of ["check", "chapter"]) {
    const task = await author.call<Job>("POST", `/chapters/${id}/generate`, { action, modelId });
    const result = await follow(task.id);
    expect(result.status).toBe("done");
    if (action === "check") expect(result.text).toContain("《初遇》");
  }
  const calls = await seen();
  expect(calls).toHaveLength(3);
  expect(JSON.stringify(calls[2]!.body)).not.toContain("七枚铜针");

  // 在同一批旧稿上用满 8 个关键词和 64 个人名，验证实际 D1 查询参数、每词限额和无命中回退。
  const chapters = (await author.detail(novelId)).chapters.filter((ch) => ch.id !== id).reverse();
  const aliases = Array.from({ length: 64 }, (_, i) => `别名${i}`);
  const scan = (words: string, names = aliases) => findPassages(getDb(env), { chapters, names, maxTokens: 4000 }, words, new AbortController().signal);
  const terms = "信封、玉佩、印章、枫桥、寒山寺、姜维、吕蒙";
  expect(await scan(`小船、${terms}`)).toEqual([]);
  const mixed = await scan(`铜针、${terms}`, ["更鼓", ...aliases]);
  expect(mixed.filter((i) => i.text.includes("更鼓"))).toHaveLength(3);
  expect(mixed.filter((i) => i.text.includes("七枚铜针"))).toHaveLength(1);
  expect(mixed.every((i) => i.included)).toBe(true);
  expect(mixed.reduce((sum, i) => sum + i.tokens, 0)).toBeLessThanOrEqual(4000);
});

describe.concurrent("生成前回查", () => {
  test("上一章只带结尾时，已读的三段不占用命中名额，仍能核实章首的数字", async ({ expect }) => {
    const { author, path, third, model, seen, follow, job } = await scenario();
    const tail = ["铜针从手中滑落。", "找回了铜针。", "收起铜针。"];
    await author.write(third, ["匣子里只有七枚铜针。", "雪".repeat(3100), "雨".repeat(1900), ...tail].join("\n\n"));
    await author.call("PATCH", "/author-settings", { contextBudget: 4800, recentChapters: 1 });
    await author.call("PATCH", path, { brief: { ...EMPTY_BRIEF, points: ["八枚铜针"] } });
    const task = await author.call<Job>("POST", `${path}/generate`, { action: "check", modelId: await model("fake-plain") });
    expect((await follow(task.id)).text).toContain("七枚铜针");
    const detail = await job(task.id);
    expect(detail.manifest.find((i) => i.kind === "previous")).toMatchObject({ included: true, title: "上一章原文：院中（结尾部分）" });
    expect(detail.manifest.filter((i) => i.kind === "passage").map((i) => i.key)).toEqual([`passage:${third}:0:0`]);
    const sent = JSON.stringify((await seen()).at(-1)!.body);
    for (const line of tail) expect(sent.split(line)).toHaveLength(2);
  });

  test("回查有余量时仍最多发送 12 段，清单单独标记因段数上限跳过的摘录", async ({ expect }) => {
    const { author, novelId, chapterId, path, model, follow, seen } = await scenario();
    const modelId = await model("fake-no-keywords");
    const names = ["沈砚", "砚兄", "小砚", "沈先生", "沈公子"];
    const person = await author.call<BibleEntry>("POST", `/novels/${novelId}/bible`, {
      kind: "character", name: names[0], aliases: names.slice(1), content: "渡口的船夫", pinned: false,
    });
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    await author.write(chapterId, names.flatMap((name) => ["甲", "乙", "丙"].map((n) => `${name}的证词${n}。`)).join("\n\n"));
    await author.call("PATCH", path, { brief: { ...EMPTY_BRIEF, points: ["登船"], characters: [person.id] } });
    const task = await author.call<Job>("POST", `${path}/generate`, { action: "check", modelId });
    expect((await follow(task.id)).status).toBe("done");
    const view = await author.call<JobManifest>("GET", `/jobs/${task.id}?view=manifest`);
    const passages = view.manifest.filter((i) => i.kind === "passage");
    expect(passages.filter((i) => i.included)).toHaveLength(12);
    expect(passages.filter((i) => !i.included).map((i) => i.reason)).toEqual(["limit", "limit", "limit"]);
    expect(passages.reduce((sum, i) => sum + i.tokens, 0)).toBeLessThan(4000);
    const sent = JSON.stringify((await seen()).at(-1)!.body);
    expect(sent.match(/的证词/g)).toHaveLength(12);
    expect(sent).not.toContain("沈公子的证词甲");
    expect(view.estimatedInputTokens).toBe(view.manifest.reduce((n, i) => n + (i.included ? i.tokens : 0), 0));
  });

  test("强调和转义只在筛选时略去，发送前按可见的字面符号复核", async ({ expect }) => {
    const { author, chapterId, second, third } = await scenario();
    await author.write(chapterId, "只见**铜**针，编号 A\\-17。");
    await author.write(second, "铜\\*针是**暗号**。");
    await author.write(third, "这一章有*斜体*，没有线索。");
    const chapters = await Promise.all([chapterId, second, third].map(async (id) => (await author.chapter(id)).chapter));
    const db = getDb(env);
    const possible = await passageQuery(db, chapters.map((ch) => ch.id), ["铜针"]);
    expect(possible.map((r) => r.id).sort()).toEqual([chapterId, second].sort());
    const lookup = async (term: string) => (await findPassages(db, { chapters, names: [], maxTokens: 4000 }, term, new AbortController().signal))
      .map((p) => p.key);
    expect(await lookup("铜针")).toEqual([`passage:${chapterId}:0:0`]);
    expect(await lookup("铜*针")).toEqual([`passage:${second}:0:0`]);
    expect(await lookup("A-17")).toEqual([`passage:${chapterId}:0:0`]);
  });

  test("提取关键词期间前章改稿，不把新正文和开始时的旧摘要混用，其他章继续回查", async ({ expect }) => {
    const { author, model, path, chapterId, second, seen, follow, job } = await scenario();
    const modelId = await model("fake-slow-keywords");
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    await author.write(second, "屋外留下了一枚铜针。");
    const task = await author.call<Job>("POST", `${path}/generate`, { action: "check", modelId });
    await author.write(chapterId, "新稿改成了九枚铜针。");
    expect((await follow(task.id)).status).toBe("done");
    const calls = await seen();
    expect(calls).toHaveLength(2);
    const sent = JSON.stringify(calls[1]!.body);
    expect(sent).toContain("首章摘要");
    expect(sent).toContain("屋外留下了一枚铜针。");
    expect(sent).not.toContain("新稿改成了九枚铜针");
    const passages = (await job(task.id)).manifest.filter((m) => m.kind === "passage");
    expect(passages.map((p) => p.key)).toEqual([`passage:${second}:0:0`]);
  });

  test("排除的前卷或章摘要不会经回查再次出现，全部排除时省去第一轮", async ({ expect }) => {
    const { author, path, first, chapterId, model, seen, follow, job } = await scenario();
    const modelId = await model("fake-plain");
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    await author.write(chapterId, "匣子里只有七枚铜针。");
    for (const key of [`summary:${chapterId}`, `volume:${first}`]) {
      const volume = key.startsWith("volume:");
      if (volume) await author.call("PATCH", `/volumes/${first}`, { summary: "前卷概括" });
      const input = { modelId, action: "check", excludes: [key] };
      const preview = await author.call<ContextPreview>("POST", `${path}/context`, input);
      expect(!!preview.recall).toBe(!volume);
      const task = await author.call<Job>("POST", `${path}/generate`, input);
      expect((await follow(task.id)).status).toBe("done");
      expect((await job(task.id)).usage.calls).toBe(volume ? 1 : 2);
      expect(JSON.stringify((await seen()).at(-1)!.body)).not.toMatch(/七枚铜针|前卷概括|首章摘要/);
    }
  });

  test("输入上限较低时只摘命中词附近的长段，两轮请求分别不超限", async ({ expect }) => {
    const { author, path, chapterId, current, person, seen, follow, job, model } = await scenario();
    const caps = { contextWindow: 4000, maxOutput: 2500, maxInput: 520, thinking: "none", efforts: [], sampling: true };
    const modelId = await model("fake-plain", "openai", { caps });
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    await author.write(chapterId, "夜".repeat(800) + "匣子里只有七枚**铜**针。" + "雨".repeat(800));
    await author.call("PATCH", `/chapters/${current}`, { brief: { ...EMPTY_BRIEF, points: ["八枚铜针"] } });
    const input = { action: "check", modelId, excludes: [`bible:${person.id}`] };
    const preview = await author.call<ContextPreview>("POST", `${path}/context`, input);
    expect(preview.recall?.maxTokens).toBeLessThan(380);
    const task = await author.call<Job>("POST", `${path}/generate`, input);
    const result = await follow(task.id);
    expect(result.text).toContain("七枚铜针");
    const calls = await seen();
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(estimateTokens(call.body.messages.map((m) => m.content).join("\n\n"))).toBeLessThanOrEqual(caps.maxInput);
    }
    const detail = await job(task.id);
    const passage = detail.manifest.find((i) => i.kind === "passage")!;
    expect(passage.title).toContain("节选");
    expect(passage.included).toBe(true);
    expect(passage.tokens).toBeLessThanOrEqual(preview.recall!.maxTokens);
    expect(detail.estimatedInputTokens).toBe(preview.inputTokens + preview.recall!.keywordTokens + passage.tokens);
  });

  test.each(["openai", "anthropic"] as const)("%s 能查到摘要没提过的数字和出处，关键词不会混进检查结果，合并两轮计费", async (protocol) => {
    const { author, model, chapterId, current, path, seen, follow, novelId } = await scenario();
    const modelId = await model("fake-plain", protocol);
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    await author.call("PATCH", `/chapters/${chapterId}`, { title: "第一章 失物" });
    await author.write(chapterId, "第一夜。\n\n匣子里只有七枚铜针。\n\n不相关的段落。");
    await author.call("PATCH", `/chapters/${current}`, { brief: { ...EMPTY_BRIEF, points: ["她从匣中找出八枚铜针"] } });
    const later = (await author.detail(novelId)).chapters.at(-1)!;
    await author.write(later.id, "铜针留在未来。");
    const input = { action: "check", modelId };
    const preview = await author.call<ContextPreview>("POST", `${path}/context`, input);
    expect(preview.recall?.maxTokens).toBe(4000);
    expect(await seen()).toHaveLength(0);
    const task = await author.call<Job>("POST", `${path}/generate`, input);
    const result = await follow(task.id);
    expect(result.status).toBe("done");
    expect(result.text).toMatch(/^- 《第一章 失物》.*七枚铜针.*八枚铜针/);
    const calls = await seen();
    expect(calls).toHaveLength(2);
    expect(JSON.stringify(calls[0]!.body)).not.toContain("七枚铜针");
    const sent = JSON.stringify(calls[1]!.body);
    expect(sent).toContain("匣子里只有七枚铜针。");
    expect(sent).not.toMatch(/不相关的段落|铜针留在未来/);
    const done = await author.call<JobDetail>("GET", `/jobs/${task.id}`);
    expect(done.manifest.filter((i) => i.kind === "passage")).toEqual([expect.objectContaining({ title: expect.stringContaining("第一章 失物") })]);
    const view = await author.call<JobManifest>("GET", `/jobs/${task.id}?view=manifest`);
    expect(view.checkResult).toBe(result.text);
    expect(view.manifest).toEqual(done.manifest);
    expect(done.manifest.find((i) => i.key === "keywords")).toBeDefined();
    expect(done.usage.calls).toBe(2);
    expect(view.usage.rounds).toHaveLength(2);
    expect(view.usage.rounds!.reduce((n, r) => n + r.estimatedInput, 0)).toBe(done.usage.estimatedInput);
    expect(view.usage.rounds!.reduce((n, r) => n + r.input!, 0)).toBe(done.usage.input + done.usage.cacheRead + done.usage.cacheWrite);
    expect(view.usage.rounds!.every((r) => r.history === undefined)).toBe(true);
    expect(done.costMicros).toBe(done.usage.input + done.usage.output * 10);
    const usage = await author.call<{ rows: { jobs: number; costMicros: number }[] }>("GET", "/usage");
    expect(usage.rows).toEqual([expect.objectContaining({ jobs: 1, costMicros: done.costMicros })]);
  });

  test("出场人物别名直接匹配，排除的章不会借回查带入，没有命中时正常检查", async ({ expect }) => {
    const { author, model, path, current, person, chapterId, seen, follow } = await scenario();
    const modelId = await model("fake-no-keywords");
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    await author.write(chapterId, "老陆原来姓周。");
    await author.call("PATCH", `/chapters/${current}`, { brief: { ...EMPTY_BRIEF, points: ["两人交手"], characters: [person.id] } });
    for (const excludes of [[], [`previous:${chapterId}`]]) {
      const task = await author.call<Job>("POST", `${path}/generate`, { modelId, action: "check", excludes });
      expect((await follow(task.id)).status).toBe("done");
      const sent = JSON.stringify((await seen()).at(-1)!.body);
      expect(sent.includes("老陆原来姓周。")).toBe(excludes.length === 0);
    }
    expect(await seen()).toHaveLength(4);
  });

  test("没有旧章时不调用关键词模型，遇到临时故障也不会突破两次上限", async ({ expect }) => {
    const { author, model, path, seen, follow, novelId } = await scenario();
    const modelId = await model("fake-keyword-error");
    const run = async () => {
      const task = await author.call<Job>("POST", `${path}/generate`, { action: "check", modelId });
      return (await follow(task.id)).status;
    };
    expect(await run()).toBe("done");
    expect(await seen()).toHaveLength(1);
    await author.call("PATCH", "/author-settings", { recentChapters: 1 });
    expect(await run()).toBe("failed");
    expect(await seen()).toHaveLength(2);
    const jobs = await author.call<Job[]>("GET", `/novels/${novelId}/jobs`);
    const failed = await author.call<JobDetail>("GET", `/jobs/${jobs.find((j) => j.status === "failed")!.id}`);
    expect(failed.manifest.map((i) => i.key)).toEqual(["keywords"]);
  });
});
