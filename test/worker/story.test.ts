import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import { EMPTY_BRIEF, type BibleEntry, type ChapterStory, type ContextPreview, type Job, type JobDetail } from "../../shared/types";
import { Author } from "./helpers";
import { Kit, tools } from "./kit";

async function book() {
  const kit = tools(await Kit.create());
  const { author, novelId, chapterId, model, follow } = kit;
  const modelId = await model("fake-plain");
  const volumeId = (await author.detail(novelId)).volumes[0]!.id;
  const person = await author.call<BibleEntry>("POST", `/novels/${novelId}/bible`, {
    kind: "character", name: "沈砚", aliases: [], content: "惯用左手。", pinned: false,
  });
  const story = (id: string) => author.call<ChapterStory>("GET", `/chapters/${id}/story`);
  const edit = (id: string, op: object) => author.call("PATCH", `/chapters/${id}/story`, op);
  const start = (id: string, selected = modelId) => author.call<Job>("POST", `/chapters/${id}/generate`, { action: "summarize", modelId: selected });
  const summarize = async (id: string, selected = modelId) => {
    const job = await start(id, selected);
    const result = await follow(job.id);
    expect(result.status).toBe("done");
    expect(result.text).not.toContain("【故事变化】");
    return kit.job(job.id);
  };
  const preview = async (id: string, input = {}) => {
    const result = await author.call<ContextPreview>("POST", `/chapters/${id}/context`, { modelId, action: "chapter", ...input });
    return result.items.filter((i) => i.included && ["character", "threads"].includes(i.kind)).map((i) => i.text).join("\n");
  };
  await author.write(chapterId, "沈砚受伤，埋下旧印的伏笔。");
  return { ...kit, person, volumeId, story, edit, start, summarize, preview };
}

describe.concurrent("按章节记录人物和伏笔", () => {
  test("手改按字段核对原值，冲突不覆盖，重发相同内容也不确认已经过时的章、卷摘要", async ({ expect }) => {
    const { author, novelId, chapterId, volumeId, summarize, seen } = await book();
    const chapter = `/chapters/${chapterId}`;
    const volume = `/volumes/${volumeId}`;
    const conflict = async (path: string, field: string, value: unknown, base: unknown, current: unknown) => {
      const res = await author.raw("PATCH", path, { [field]: value, base: { [field]: base } });
      expect(res.status).toBe(409);
      expect(await res.json()).toMatchObject({ code: "material_changed", field, current });
    };
    const brief = (await author.chapter(chapterId)).brief;
    const newer = { ...brief, ending: "船已靠岸" };
    const mine = { ...brief, points: ["拿起船票"] };
    await author.call("PATCH", chapter, { brief: newer, base: { brief } });
    await conflict(chapter, "brief", mine, brief, newer);
    expect((await author.chapter(chapterId)).brief).toEqual(newer);
    await author.call("PATCH", chapter, { brief: mine, base: { brief: newer } });
    await author.call("PATCH", chapter, { brief: mine, base: { brief: newer } });
    const one = (await summarize(chapterId)).text;
    await author.call("PATCH", volume, { outline: "卷大纲", base: { outline: "" } });
    await author.call("PATCH", volume, { summary: "第一份卷摘要", base: { summary: "" } });
    await conflict(volume, "outline", "我的大纲", "", "卷大纲");
    await conflict(volume, "summary", "我的摘要", "", "第一份卷摘要");
    await conflict(chapter, "summary", "", "旧摘要", one);
    const current = await author.detail(novelId);
    expect(current.volumes[0]).toMatchObject({ outline: "卷大纲", summary: "第一份卷摘要", summaryOrderChanged: false });
    expect((await author.chapter(chapterId)).brief).toEqual(mine);
    await author.write(chapterId, "新的一稿。");
    await author.call("PATCH", chapter, { summary: one, base: { summary: "" } });
    const next = await author.call<{ id: string }>("POST", volume + "/chapters", { title: "后章" });
    await author.call("PATCH", `/chapters/${next.id}`, { brief: mine, base: { brief: EMPTY_BRIEF } });
    await author.call("PATCH", volume, { summary: "第一份卷摘要", base: { summary: "" } });
    const after = await author.detail(novelId);
    expect(after.chapters.find((ch) => ch.id === chapterId)?.summaryVersion).toBe(current.chapters[0]!.summaryVersion);
    expect(after.volumes[0]!.summaryOrderChanged).toBe(true);
    expect((await author.chapter(next.id)).brief).toEqual(mine);
    expect(await seen()).toHaveLength(1);
  });

  test("两个窗口同时从同一份摘要开始保存，只有一个成功", async ({ expect }) => {
    const { author, chapterId, volumeId } = await book();
    for (const path of [`/chapters/${chapterId}`, `/volumes/${volumeId}`]) {
      const results = await Promise.all(["窗口一", "窗口二"].map((summary) =>
        author.raw("PATCH", path, { summary, base: { summary: "" } })));
      expect(results.map((r) => r.status).sort()).toEqual([204, 409]);
      const other = await results.find((r) => r.status === 409)!.json();
      expect(other).toMatchObject({ current: results[0]!.ok ? "窗口一" : "窗口二" });
    }
  });

  test("并发只剩一个名额时恰好接纳一个任务，满额仍可复用摘要但不会拿到被拒的任务", async ({ expect }) => {
    const { author, chapterId, novelId, model, start, generate, follow } = await book();
    const modelId = await model("fake-hang");
    const other = await model("fake-plain");
    const first = await start(chapterId, modelId);
    const second = await generate({ action: "chapter", modelId });
    const submit = (action: "chapter" | "summarize", id: string) =>
      author.raw("POST", `/chapters/${chapterId}/generate`, { action, modelId: id });
    const contenders = await Promise.all(Array.from({ length: 4 }, () => submit("chapter", modelId)));
    const reused = await start(chapterId, modelId);
    const rejected = await Promise.all(Array.from({ length: 4 }, () => submit("summarize", other)));
    const jobs = await author.call<Job[]>("GET", `/novels/${novelId}/jobs`);
    await Promise.all(jobs.filter((j) => j.status === "running").map(async (j) => {
      await author.call("POST", `/jobs/${j.id}/cancel`);
      await follow(j.id);
    }));
    expect(contenders.map((r) => r.status).sort()).toEqual([201, 429, 429, 429]);
    expect(reused.id).toBe(first.id);
    expect(rejected.map((r) => r.status)).toEqual([429, 429, 429, 429]);
    const accepted = await contenders.find((r) => r.status === 201)!.json<Job>();
    expect(jobs.map((j) => j.id).sort()).toEqual([first.id, second.id, accepted.id].sort());
  });

  test("单章、批量和自动摘要并发时只发起一次，完成后仍可主动重写", async ({ expect }) => {
    const { author, chapterId, novelId, volumeId, model, follow, seen } = await book();
    const modelId = await model("fake-slow");
    const chapter = (keepEdited: boolean) => author.call<Job>("POST", `/chapters/${chapterId}/generate`, { action: "summarize", modelId, keepEdited });
    const same = await Promise.all([chapter(false), chapter(true), chapter(true)]);
    expect(new Set(same.map((job) => job.id)).size).toBe(1);
    expect((await follow(same[0]!.id)).status).toBe("done");
    expect(await seen()).toHaveLength(1);
    const volume = (keepEdited: boolean) => author.call<Job>("POST", `/volumes/${volumeId}/summarize`, { modelId, keepEdited });
    const first = await volume(true);
    expect((await volume(false)).id).toBe(first.id);
    expect((await follow(first.id)).status).toBe("done");
    expect(await seen()).toHaveLength(2);
    expect(await author.call("GET", `/novels/${novelId}/jobs`)).toHaveLength(2);
    const another = await chapter(false);
    expect(another.id).not.toBe(same[0]!.id);
    expect((await follow(another.id)).status).toBe("done");
    expect(await seen()).toHaveLength(3);
  });

  test("前章伏笔在提取期间变化，新请求会重新提取，即使正文和模型没变", async ({ expect }) => {
    const { author, chapterId, volumeId, model, start, follow, job, edit, story, seen } = await book();
    const id = (await author.call<{ id: string }>("POST", `/volumes/${volumeId}/chapters`, { title: "新章" })).id;
    await author.write(id, "沈砚解开旧印的身世之谜。");
    const slow = await model("fake-slow");
    const before = await start(id, slow);
    await edit(chapterId, { op: "plant", text: "旧印是谁的？" });
    const after = await start(id, slow);
    expect(after.id).not.toBe(before.id);
    await Promise.all([follow(before.id), follow(after.id)]);
    expect(await seen()).toHaveLength(2);
    expect((await job(after.id)).summaryResult).toBe("withChanges");
    expect((await story(id)).changes.map((c) => c.kind)).toEqual(["character", "resolve"]);
    expect((await story(id)).open).toEqual([]);
  });

  test("窗口里的摘要已变或批量队列已有最新结果时，在调用模型前跳过章、卷摘要", async ({ expect }) => {
    const { author, chapterId, volumeId, novelId, model, follow, seen } = await book();
    const modelId = await model("fake-plain");
    const chapter = `/chapters/${chapterId}`;
    const volume = `/volumes/${volumeId}`;
    await author.call("PATCH", chapter, { summary: "刚写的章摘要" });
    await author.call("PATCH", volume, { summary: "刚写的卷摘要" });
    for (const [path, expected] of [[chapter + "/generate", "刚写的章摘要"], [volume + "/summarize", "刚写的卷摘要"]] as const) {
      const input = { modelId, action: "summarize" };
      const calls = (await seen()).length;
      const conflict = await author.raw("POST", path, { ...input, expectedSummary: "" });
      expect(conflict.status).toBe(409);
      expect(await conflict.json()).toMatchObject({ code: "summary_changed" });
      expect(await seen()).toHaveLength(calls);
      const task = await author.call<Job>("POST", path, { ...input, expectedSummary: expected });
      expect((await follow(task.id)).status).toBe("done");
      const detail = await author.detail(novelId);
      const current = (path.startsWith(chapter) ? detail.chapters : detail.volumes)[0]!;
      const queued = await author.raw("POST", path, { ...input, keepEdited: true, expectedSummary: current.summary });
      expect(queued.status).toBe(409);
      expect(await queued.json()).toMatchObject({ code: "summary_current" });
      expect(await seen()).toHaveLength(calls + 1);
    }
  });

  test("只返回 JSON 时只回传文字摘要，无可读摘要时旧摘要和故事变化都保留", async ({ expect }) => {
    const { author, chapterId, story, model, start, follow, job, edit } = await book();
    await edit(chapterId, { op: "plant", text: "旧线索" });
    const before = await story(chapterId);
    const wrapped = await start(chapterId, await model("fake-json-summary"));
    const result = await follow(wrapped.id);
    expect(result.status).toBe("done");
    expect(result.text).toMatch(/^沈砚雨夜赴约/);
    expect(JSON.stringify(result.events)).not.toMatch(/characters|planted|resolved|旧印是谁的/);
    expect(await job(wrapped.id)).toMatchObject({ text: result.text, summaryResult: "invalid" });
    for (const view of ["manifest", "result"]) {
      expect(await author.call("GET", `/jobs/${wrapped.id}?view=${view}`)).toMatchObject({ summaryResult: "invalid" });
    }
    const invalid = await start(chapterId, await model("fake-no-summary"));
    const empty = await follow(invalid.id);
    expect(empty.status).toBe("failed");
    expect((await job(invalid.id)).summaryResult).toBeNull();
    expect(empty.text).toBe("");
    expect((await author.chapter(chapterId)).chapter.summary).toBe(result.text);
    expect(await story(chapterId)).toEqual(before);
  });

  test("小窗口放不下提取格式时仍写摘要，旧记录不丢，章、卷任务的清单都只存元数据", async ({ expect }) => {
    const { author, chapterId, volumeId, story, summarize, model, seen, follow } = await book();
    const before = await summarize(chapterId);
    const existing = await story(chapterId);
    expect(before.summaryResult).toBe("withChanges");
    expect(before.manifest.find((i) => i.key === "story")?.included).toBe(true);
    const caps = { contextWindow: 4000, maxOutput: 2000, maxInput: 350, thinking: "none", efforts: [], sampling: true };
    const modelId = await model("fake-plain", "openai", { caps });
    const small = await summarize(chapterId, modelId);
    expect(small.summaryResult).toBe("budget");
    expect((await seen()).at(-1)!.body.messages.at(-1)!.content).not.toContain("【故事变化】");
    expect(small.manifest.find((i) => i.key === "story")).toMatchObject({ included: false, reason: "budget" });
    expect(small.estimatedInputTokens).toBeLessThanOrEqual(350);
    expect(await story(chapterId)).toEqual(existing);
    const volume = await author.call<Job>("POST", `/volumes/${volumeId}/summarize`, { modelId });
    expect((await follow(volume.id)).status).toBe("done");
    const done = await author.call<JobDetail>("GET", `/jobs/${volume.id}`);
    expect(done.summaryResult).toBe("saved");
    expect(done.manifest.map((i) => i.key)).toEqual(["template", `summary:${chapterId}`]);
    for (const task of [before, small, done]) expect(task.manifest.every((i) => !("text" in i))).toBe(true);
    await author.write(chapterId, "长".repeat(4000));
    const rejected = await author.raw("POST", `/chapters/${chapterId}/generate`, { modelId, action: "summarize" });
    expect(await rejected.json()).toMatchObject({ code: "context_overflow" });
    expect(await seen()).toHaveLength(3);
  });

  test("20 章后仍保留现状，重写时不带本章和未来，收束和目录调整都按故事顺序生效", async ({ expect }) => {
    const { author, chapterId, novelId, volumeId, person, seen, story, summarize, preview } = await book();
    const summary = await summarize(chapterId);
    expect(summary.text).not.toContain("characters");
    expect((await author.chapter(chapterId)).chapter.summary).toBe(summary.text);
    const first = await story(chapterId);
    expect(first.changes.map((c) => c.kind)).toEqual(["character", "plant"]);
    expect(first.open.map((t) => t.text)).toEqual(["旧印是谁的？"]);
    expect(await preview(chapterId)).toBe("");
    await author.call("POST", `/volumes/${volumeId}/chapters/batch`, {
      chapters: Array.from({ length: 20 }, (_, i) => ({ title: `第${i + 2}章`, body: "无事发生。" })),
    });
    const add = async (title: string) => {
      const { id } = await author.call<{ id: string }>("POST", `/volumes/${volumeId}/chapters`, { title });
      await author.call("PATCH", `/chapters/${id}`, { brief: { ...EMPTY_BRIEF, points: ["沈砚到场"] } });
      return id;
    };
    const middle = await add("养伤");
    await author.write(middle, "沈砚养伤，解开旧印之谜。");
    const end = await add("结尾");
    await summarize(middle);
    const calls = await seen();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.messages[0]!.content).toContain("旧印是谁的？");
    expect((await story(middle)).changes.map((c) => c.kind)).toEqual(["character", "resolve"]);
    expect((await story(chapterId)).open).toEqual([]);
    for (const action of ["chapter", "check", "outline"]) {
      const current = await preview(middle, { action });
      expect(current).toContain("左手刚被刀划伤");
      expect(current).toContain("旧印是谁的？");
      expect(current).not.toContain("痊愈");
    }
    const later = await preview(end);
    expect(later).toContain("左手已经痊愈");
    expect(later).not.toMatch(/旧印是谁的|划伤/);
    expect(await preview(end, { excludes: [`bible:${person.id}`] })).toBe("");
    const ids = (await author.detail(novelId)).chapters.map((c) => c.id);
    await author.call("PUT", `/novels/${novelId}/order`, { volumes: [{ id: volumeId, chapters: [middle, ...ids.filter((id) => id !== middle)] }] });
    expect(await preview(middle)).toBe("");
    expect(await preview(end)).toContain("旧印是谁的？");
    await author.call("DELETE", `/chapters/${chapterId}`);
    expect(await env.DB.prepare("select * from chapter_story where chapter_id=?").bind(chapterId).first()).toBeNull();
  });

  test("手改、删除、生成期间的改动不会被重写；解析失败只保留摘要", async ({ expect }) => {
    const { author, chapterId, model, start, follow, story, edit, summarize } = await book();
    await summarize(chapterId);
    const first = await story(chapterId);
    const person = first.changes.find((c) => c.kind === "character")!;
    const thread = first.open[0]!;
    await edit(chapterId, { op: "edit", id: person.id, text: "作者确认伤的是右手" });
    await edit(chapterId, { op: "remove", id: thread.id });
    await summarize(chapterId);
    const edited = await story(chapterId);
    expect(edited.open).toEqual([]);
    expect(edited.changes).toEqual([expect.objectContaining({ edited: true, text: "作者确认伤的是右手" })]);
    const broken = await summarize(chapterId, await model("fake-bad-story"));
    expect(broken.summaryResult).toBe("invalid");
    expect(await story(chapterId)).toEqual(edited);
    expect((await author.chapter(chapterId)).chapter.summary).not.toMatch(/broken|故事变化/);
    const task = await start(chapterId, await model("fake-slow"));
    await edit(chapterId, { op: "plant", text: "作者新写的伏笔" });
    await follow(task.id);
    expect(await author.call("GET", `/jobs/${task.id}?view=result`)).toMatchObject({ summaryResult: "storyChanged" });
    expect((await story(chapterId)).open.map((t) => t.text)).toEqual(["作者新写的伏笔"]);
  });

  test.each(["改记录", "改正文", "重排", "加后章"])("提取期间%s，只有依赖的前文变化才放弃本次提取", async (change) => {
    const { author, chapterId, volumeId, novelId, model, start, follow, job, story, edit, summarize } = await book();
    await summarize(chapterId);
    const thread = (await story(chapterId)).open[0]!;
    const add = (title: string) => author.call<{ id: string }>("POST", `/volumes/${volumeId}/chapters`, { title });
    const { id } = await add("旧印的真相");
    await author.write(id, "沈砚养伤，解开旧印之谜。");
    const task = await start(id, await model("fake-slow"));
    if (change === "改记录") await edit(chapterId, { op: "edit", id: thread.id, text: "旧印是从哪儿来的？" });
    if (change === "改正文") await author.write(chapterId, "沈砚没有受伤，也没见过旧印。");
    if (change === "重排") await author.call("PUT", `/novels/${novelId}/order`, { volumes: [{ id: volumeId, chapters: [id, chapterId] }] });
    if (change === "加后章") {
      const next = await add("尾声");
      await edit(next.id, { op: "plant", text: "他是否还活着？" });
    }
    expect((await follow(task.id)).status).toBe("done");
    const adopted = change === "加后章";
    expect((await job(task.id)).summaryResult).toBe(adopted ? "withChanges" : "storyChanged");
    expect((await author.chapter(id)).chapter.summary).not.toBe("");
    const current = await story(id);
    expect(current.revision).toBe(adopted ? 1 : 0);
    expect(current.changes.map((c) => c.kind)).toEqual(adopted ? ["character", "resolve"] : []);
  });

  test("没有自动记录的变化时，历史清单可与提取失败区分", async ({ expect }) => {
    const { author, chapterId, story, summarize } = await book();
    await author.write(chapterId, "雨停了，天色渐亮。");
    const done = await summarize(chapterId);
    expect(done.summaryResult).toBe("noChanges");
    expect((await story(chapterId)).changes).toEqual([]);
    await author.write(chapterId, "沈砚去赴约。");
    expect((await summarize(chapterId)).summaryResult).toBe("withChanges");
    expect(await author.call("GET", `/jobs/${done.id}?view=manifest`)).toMatchObject({ summaryResult: "noChanges" });
  });

  test("正文变更后只暂停旧稿自动记录，摘要提取失败不让它复活，核对时要匹配正文版本", async ({ expect }) => {
    const { author, chapterId, volumeId, story, edit, model, summarize, preview } = await book();
    await summarize(chapterId);
    const first = await story(chapterId);
    const person = first.changes.find((c) => c.kind === "character")!;
    const thread = first.open[0]!;
    await edit(chapterId, { op: "plant", text: "作者亲自留的线索" });
    const { id } = await author.call<{ id: string }>("POST", `/volumes/${volumeId}/chapters`, { title: "下一章" });
    await author.call("PATCH", `/chapters/${id}`, { brief: { ...EMPTY_BRIEF, points: ["沈砚回家"] } });
    const before = await preview(id);
    expect(before).toMatch(/划伤[\s\S]+旧印是谁的/);
    const { version } = await author.write(chapterId, "沈砚把旧印收起来。");
    expect((await summarize(chapterId, await model("fake-bad-story"))).summaryResult).toBe("invalid");
    const after = await preview(id);
    expect(after).not.toMatch(/划伤|旧印是谁的/);
    expect(after).toContain("作者亲自留的线索");
    const info = await story(chapterId);
    expect(info.changes).toHaveLength(3);
    expect(info.outdated.map((c) => c.id)).toEqual([chapterId]);
    expect(info.open.map((t) => t.text)).toEqual(["作者亲自留的线索"]);
    for (const scope of ["", "?coverage=1"]) {
      const input = { action: "chapter", modelId: await model("fake-plain") };
      expect(await author.call("POST", `/chapters/${id}/context${scope}`, input)).toMatchObject({ outdatedStory: ["第一章"] });
      expect(await author.call("POST", `/chapters/${chapterId}/context${scope}`, input)).toMatchObject({ outdatedStory: [] });
    }
    const confirm = { op: "confirm", id: thread.id, baseRevision: info.revision };
    const stale = await author.raw("PATCH", `/chapters/${chapterId}/story`, { ...confirm, version: first.version });
    expect(stale.status).toBe(409);
    await edit(chapterId, { ...confirm, version });
    expect(await preview(id)).toContain("旧印是谁的");
    expect(await preview(id)).not.toContain("划伤");
    await edit(chapterId, { op: "edit", id: person.id, text: "右手有伤" });
    expect((await story(chapterId)).outdated).toEqual([]);
    await author.write(chapterId, "沈砚归来。");
    expect(await preview(id)).toContain("右手有伤");
    expect(await preview(id)).not.toContain("旧印是谁的");
    await summarize(chapterId);
    expect((await story(chapterId)).outdated).toEqual([]);
    expect(await preview(id)).toContain("右手有伤");
  });

  test("改过收束章后伏笔重新待收，确认前不会倒退到更早的人物状态", async ({ expect }) => {
    const { author, chapterId, volumeId, story, edit, summarize, preview } = await book();
    await summarize(chapterId);
    const add = async (title: string) => {
      const { id } = await author.call<{ id: string }>("POST", `/volumes/${volumeId}/chapters`, { title });
      await author.call("PATCH", `/chapters/${id}`, { brief: { ...EMPTY_BRIEF, points: ["沈砚去赶集"] } });
      return id;
    };
    const middle = await add("养伤");
    const end = await add("后来");
    await author.write(middle, "沈砚养伤，解开旧印之谜。");
    await summarize(middle);
    expect(await preview(end)).toContain("痊愈");
    await author.write(middle, "沈砚养伤，旧印之谜仍未解开。");
    const sent = await preview(end);
    expect(sent).toContain("旧印是谁的");
    expect(sent).not.toMatch(/痊愈|划伤/);
    const { version, revision, changes } = await story(middle);
    await edit(middle, { op: "confirm", id: changes.find((c) => c.kind === "resolve")!.id, version, baseRevision: revision });
    expect(await preview(end)).not.toContain("旧印是谁的");
  });

  test("重写已收伏笔的起始章，模型换措辞仍沿用原编号，作者修改继续受保护", async ({ expect }) => {
    const { author, chapterId, volumeId, story, summarize, edit, model, seen } = await book();
    await summarize(chapterId);
    const thread = (await story(chapterId)).open[0]!;
    const { id } = await author.call<{ id: string }>("POST", `/volumes/${volumeId}/chapters`, { title: "揭晓" });
    await edit(id, { op: "resolve", threadId: thread.id });
    const reword = await model("fake-reword");
    await summarize(chapterId, reword);
    expect((await seen()).at(-1)!.body.messages[0]!.content).toContain(`${thread.id} | 旧印是谁的？`);
    expect((await story(id)).before).toMatchObject([{ id: thread.id, text: "这枚旧印原本属于谁？" }]);
    expect((await story(id)).open).toEqual([]);
    await edit(chapterId, { op: "edit", id: thread.id, text: "作者自己改的线索" });
    await summarize(chapterId);
    expect((await story(id)).before).toMatchObject([{ id: thread.id, text: "作者自己改的线索" }]);
    expect((await story(id)).open).toEqual([]);
  });

  test("作者在生成期间清空章、卷摘要时，旧任务不写回，之后仍能主动重写", async ({ expect }) => {
    const { author, novelId, volumeId, chapterId, story, start, model, follow, summarize } = await book();
    const modelId = await model("fake-slow");
    const chapterPath = `/chapters/${chapterId}`;
    const volumePath = `/volumes/${volumeId}`;
    await author.call("PATCH", chapterPath, { summary: "旧章摘要" });
    await author.call("PATCH", volumePath, { summary: "旧卷摘要" });
    const before = await story(chapterId);
    const chapterJob = await start(chapterId, modelId);
    const volumeJob = await author.call<Job>("POST", `${volumePath}/summarize`, { modelId });
    await author.call("PATCH", chapterPath, { summary: "" });
    await author.call("PATCH", volumePath, { summary: "　" });
    for (const job of [chapterJob, volumeJob]) {
      expect((await follow(job.id)).status).toBe("done");
      expect(await author.call("GET", `/jobs/${job.id}?view=result`)).toMatchObject({ summaryResult: "skipped" });
    }
    const detail = await author.detail(novelId);
    expect(detail.chapters[0]).toMatchObject({ summary: "", summaryAt: null });
    expect(detail.volumes[0]).toMatchObject({ summary: "　", summaryAt: null });
    expect(await story(chapterId)).toEqual(before);
    await summarize(chapterId);
    expect((await story(chapterId)).open).toHaveLength(1);
  });

  test("卷摘要生成期间章摘要被改过，旧任务不写回，用新章摘要重新生成才会采用", async ({ expect }) => {
    const { author, novelId, volumeId, chapterId, model, follow, job } = await book();
    const path = `/volumes/${volumeId}`;
    await author.call("PATCH", `/chapters/${chapterId}`, { summary: "沈砚受伤。" });
    await author.call("PATCH", path, { summary: "作者原有的卷摘要。" });
    const start = async (name: string) => author.call<Job>("POST", `${path}/summarize`, { modelId: await model(name) });
    const old = await start("fake-slow");
    await author.call("PATCH", `/chapters/${chapterId}`, { summary: "沈砚受伤后痊愈。" });
    expect((await follow(old.id)).status).toBe("done");
    expect((await job(old.id)).summaryResult).toBe("skipped");
    expect((await author.detail(novelId)).volumes[0]).toMatchObject({ summary: "作者原有的卷摘要。", summaryEdited: true });
    const fresh = await start("fake-plain");
    const result = await follow(fresh.id);
    expect((await job(fresh.id)).summaryResult).toBe("saved");
    expect((await author.detail(novelId)).volumes[0]).toMatchObject({ summary: result.text, summaryEdited: false });
  });

  test("旧稿任务晚到，不让摘要版本和人物状态倒退", async ({ expect }) => {
    const { author, chapterId, story, start, model, follow, summarize } = await book();
    const first = await start(chapterId, await model("fake-slow"));
    const { version } = await author.write(chapterId, "沈砚养伤，左手已经痊愈。");
    await summarize(chapterId);
    const current = await story(chapterId);
    expect(current.changes).toMatchObject([{ kind: "character", text: "左手已经痊愈。" }]);
    expect((await follow(first.id)).status).toBe("done");
    expect((await author.chapter(chapterId)).chapter.summaryVersion).toBe(version);
    expect(await story(chapterId)).toEqual(current);
  });

  test("编辑器中的旧版本和正文变动前启动的摘要都不会覆盖新记录", async ({ expect }) => {
    const { author, chapterId, story, edit, start, model, follow } = await book();
    const task = await start(chapterId, await model("fake-slow"));
    await author.write(chapterId, "正文已改成另一段。");
    await follow(task.id);
    expect((await author.chapter(chapterId)).chapter.summary).toBe("");
    expect(await author.call("GET", `/jobs/${task.id}?view=result`)).toMatchObject({ summaryResult: "skipped" });
    const before = await story(chapterId);
    expect(before.changes).toEqual([]);
    await edit(chapterId, { op: "plant", text: "船票", baseRevision: before.revision });
    const saved = await story(chapterId);
    const id = saved.open[0]!.id;
    await edit(chapterId, { op: "edit", id, text: "旧船票", baseRevision: saved.revision });
    for (const op of ["edit", "remove"]) {
      const stale = await author.raw("PATCH", `/chapters/${chapterId}/story`, { op, id, text: "误改", baseRevision: saved.revision });
      expect(stale.status).toBe(409);
      expect(await stale.json()).toMatchObject({ code: "story_changed" });
    }
    expect((await story(chapterId)).open).toMatchObject([{ id, text: "旧船票" }]);
  });

  test("作者手动收掉、撤销和删除，拒绝跨作品、跨作者关联和提前收束", async ({ expect }) => {
    const { author, chapterId, volumeId, story, edit, person } = await book();
    const other = await Author.create();
    for (const method of ["GET", "PATCH"]) {
      expect((await other.raw(method, `/chapters/${chapterId}/story`, method === "PATCH" ? { op: "plant", text: "越权" } : undefined)).status).toBe(404);
    }
    const another = await author.novel("另一部");
    expect((await author.raw("PATCH", `/chapters/${another.chapterId}/story`, { op: "character", characterId: person.id, text: "越界" })).status).toBe(404);
    await edit(chapterId, { op: "character", characterId: person.id, text: "受伤" });
    await edit(chapterId, { op: "plant", text: "匿名信" });
    const threadId = (await story(chapterId)).open[0]!.id;
    const resolve = { op: "resolve", threadId };
    expect((await author.raw("PATCH", `/chapters/${chapterId}/story`, resolve)).status).toBe(404);
    const { id } = await author.call<{ id: string }>("POST", `/volumes/${volumeId}/chapters`, { title: "收束" });
    await edit(id, resolve);
    const done = await story(id);
    expect(done.open).toEqual([]);
    await edit(id, { op: "remove", id: done.changes[0]!.id });
    expect((await story(chapterId)).open).toHaveLength(1);
    await author.call("DELETE", `/bible/${person.id}`);
    expect((await story(chapterId)).changes.map((c) => c.kind)).toEqual(["plant"]);
  });
});
