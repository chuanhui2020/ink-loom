import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { describe, expect, test } from "vitest";
import { countProse } from "../../shared/prose";
import type { Job, NovelDetail } from "../../shared/types";
import { Kit, sleep, stub, tools } from "./kit";

describe.concurrent("生成任务", () => {
  test.each(["openai", "anthropic"] as const)("%s 协议一次写完一章，结果和用量落库", async (protocol) => {
    const { author, model, generate, job, seen, follow } = tools(await Kit.create());
    const modelId = await model("fake-plain", protocol);
    const created = await generate({ action: "chapter", modelId });
    expect(created).toMatchObject({ status: "running", disposition: "pending", targetWords: 800 });
    const { text, status } = await follow(created.id);
    expect(status).toBe("done");
    const done = await job(created.id);
    expect(done).toMatchObject({ status: "done", error: null, usageEstimated: false });
    expect(done.text).toBe(text.trim());
    expect(done.wordCount).toBe(countProse(done.text!));
    expect(done.wordCount).toBeGreaterThan(700);
    const calls = await seen();
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body.messages.at(-1)!.content).toContain("1. 沈砚赴约（约 400 字）");
    expect(done.costMicros).toBe(done.usage.input + done.usage.output * 10);
    const usage = await author.call<{ rows: { jobs: number; costMicros: number }[] }>("GET", "/usage");
    expect(usage.rows).toEqual([expect.objectContaining({ jobs: 1, costMicros: done.costMicros })]);
  });

  test("没人订阅也会写完；中途接上能补齐", async ({ expect }) => {
    const { author, model, generate, job, follow } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-novel") });
    const first = await author.raw("GET", `/jobs/${created.id}/events`);
    await first.body!.cancel();
    await sleep(1500);
    const { text, events, status } = await follow(created.id);
    expect(status).toBe("done");
    expect(events[0]).toMatchObject({ type: "text", offset: 0 });
    expect((await job(created.id)).text).toBe(text.trim());
    // 结束以后再从中间接上，只补后半段
    const half = Math.floor(text.length / 2);
    const rest = await follow(created.id, half, text.slice(0, half));
    expect(rest.text).toBe(text);
    // 本地比服务端还多，整段重发
    expect((await follow(created.id, text.length + 50, "x")).events[0]).toMatchObject({ type: "reset", text });
  });

  test("输出到上限被截断：退到完整的段落再接着写", async ({ expect }) => {
    const { model, generate, job, seen, follow } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-length") });
    const { status, events } = await follow(created.id);
    expect(status).toBe("done");
    const { text } = await job(created.id);
    expect(text).not.toContain("他忽然听见身后有");
    const calls = await seen();
    expect(calls).toHaveLength(2);
    expect(calls[1]!.body.messages.map((m) => m.role)).toEqual(["system", "user", "assistant", "user"]);
    expect(events.filter((e) => e.type === "reset").length).toBeLessThanOrEqual(1);
  });

  test("明显不够长就补写一次，只补一次", async ({ expect }) => {
    const { model, generate, job, seen, follow } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-short") });
    await follow(created.id);
    expect(await seen()).toHaveLength(2);
    expect((await job(created.id)).wordCount).toBeGreaterThan(480);
  });

  test("模型说已经写完，记号不会进正文", async ({ expect }) => {
    const { model, generate, job, follow } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-finished") });
    const { text, status } = await follow(created.id);
    expect(status).toBe("done");
    expect(text).not.toContain("[");
    expect((await job(created.id)).text).not.toContain("完]");
  });

  test("按要点逐段写", async ({ expect }) => {
    const { model, generate, seen, follow } = tools(await Kit.create());
    const created = await generate({ action: "chapter", mode: "segmented", modelId: await model("fake-plain") });
    await follow(created.id);
    const calls = await seen();
    expect(calls).toHaveLength(2);
    expect(calls[0]!.body.messages.at(-1)!.content).toContain("现在只写第 1 条要点：沈砚赴约");
    expect(calls[1]!.body.messages.at(-1)!.content).toContain("这是最后一段");
    expect(calls[1]!.body.messages.at(-2)!.role).toBe("assistant");
  });

  test("临时故障自动重试；拒绝、Key 无效、地区不支持都告诉作者该怎么办，不带厂商原话", async ({ expect }) => {
    const { model, generate, job, follow } = tools(await Kit.create());
    const flaky = await generate({ action: "chapter", modelId: await model("fake-flaky") });
    const { events, status } = await follow(flaky.id);
    expect(status).toBe("done");
    expect(events).toContainEqual(expect.objectContaining({ type: "phase", phase: "retrying", note: expect.stringContaining("秒后重试") }));

    for (const [name, wanted, message] of [["fake-refuse", "refused", "拒绝"], ["fake-auth", "failed", "接入信息失效了。请告诉管理员"], ["fake-region", "failed", "地区发起的请求。请告诉管理员"], ["fake-thinks-only", "failed", "思考"]] as const) {
      const created = await generate({ action: "chapter", modelId: await model(name) });
      expect((await follow(created.id)).status).toBe(wanted);
      const result = await job(created.id);
      expect(result.error).toContain(message);
      expect(result.disposition).toBe("pending");
    }
  });

  test("写到一半断开：保留已写部分，可以从断点续写", async ({ expect }) => {
    const { author, model, generate, job, follow } = tools(await Kit.create());
    const modelId = await model("fake-cut");
    const created = await generate({ action: "chapter", modelId });
    expect((await follow(created.id)).status).toBe("interrupted");
    const cut = await job(created.id);
    expect(cut.wordCount).toBeGreaterThan(100);
    expect(cut).toMatchObject({ usageEstimated: true, disposition: "pending" });
    expect(cut.costMicros).toBeGreaterThan(0);

    const again = await author.call<Job>("POST", `/jobs/${created.id}/again`, { mode: "resume", modelId: await model("fake-plain") });
    expect(again.groupId).toBe(created.groupId);
    await follow(again.id);
    const full = await job(again.id);
    expect(full.status).toBe("done");
    expect(full.text!.startsWith(cut.text!.slice(0, 80))).toBe(true);
    expect(full.wordCount).toBeGreaterThan(cut.wordCount);
    expect((await job(created.id)).disposition).toBe("discarded");
  });

  test("删除作品确认失败时不打断生成，删除成功后停掉对应任务", async ({ expect }) => {
    const { author, novelId, model, generate } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-hang") });
    const remove = (title: string) => author.raw("DELETE", `/novels/${novelId}`, { title, chapterCount: 1, publishedCount: 0 });
    expect((await remove("别的书")).status).toBe(409);
    expect(await stub(created.id).status()).toBe("running");
    expect((await remove("长夜行")).status).toBe(204);
    await expect.poll(() => stub(created.id).status()).toBe("cancelled");
    expect((await author.raw("GET", `/jobs/${created.id}`)).status).toBe(404);
  });

  test("停止后保留已写的文字", async ({ expect }) => {
    const { author, model, generate, job, follow } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-hang") });
    await sleep(1200);
    await author.call("POST", `/jobs/${created.id}/cancel`);
    expect((await follow(created.id)).status).toBe("cancelled");
    const result = await job(created.id);
    expect(result).toMatchObject({ status: "cancelled", disposition: "pending" });
    expect(result.wordCount).toBeGreaterThan(10);
  });

  test("对象被重启：闹钟把任务标为中断，落盘的文字还在", async ({ expect }) => {
    const { model, generate, job } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-hang") });
    await sleep(2500);
    await runInDurableObject(stub(created.id), (_, state) => state.abort("模拟崩溃")).catch(() => {});
    await runDurableObjectAlarm(stub(created.id));
    const result = await job(created.id);
    expect(result.status).toBe("interrupted");
    expect(result.error).toContain("重启");
    expect(result.wordCount).toBeGreaterThan(10);
  });

  test("采用一份，同组其他候选自动放弃", async ({ expect }) => {
    const { author, chapterId, model, generate, job, follow } = tools(await Kit.create());
    const modelId = await model("fake-plain");
    const a = await generate({ action: "chapter", modelId });
    await follow(a.id);
    const b = await author.call<Job>("POST", `/jobs/${a.id}/again`, { mode: "regenerate" });
    await follow(b.id);
    expect(await author.call<Job[]>("GET", `/chapters/${chapterId}/jobs`)).toHaveLength(2);
    await author.call("POST", `/jobs/${b.id}/settle`, { disposition: "accepted" });
    expect((await job(a.id)).disposition).toBe("discarded");
    expect(await author.call<Job[]>("GET", `/chapters/${chapterId}/jobs`)).toHaveLength(0);
  });

  test("同一章还有没处理的稿子时，再生成一次算同一组的候选", async ({ expect }) => {
    const { author, model, generate, job, follow } = tools(await Kit.create());
    const modelId = await model("fake-plain");
    const a = await generate({ action: "chapter", modelId });
    await follow(a.id);
    const b = await generate({ action: "chapter", modelId });
    expect(b.groupId).toBe(a.groupId);
    await follow(b.id);
    await author.call("POST", `/jobs/${b.id}/settle`, { disposition: "accepted" });
    expect((await job(a.id)).disposition).toBe("discarded");
    // 处理完以后再生成，是新的一组
    const c = await generate({ action: "chapter", modelId });
    expect(c.groupId).not.toBe(a.groupId);
    await follow(c.id);
  });

  test("选段动作和辅助动作", async ({ expect }) => {
    const { author, chapterId, novelId, model, generate, seen, follow } = tools(await Kit.create());
    const modelId = await model("fake-plain");
    const polish = await generate({ action: "polish", modelId, before: "前面。", selection: "他很生气的走了出去。", after: "后面。" });
    await follow(polish.id);
    const sent = (await seen())[0]!.body.messages.at(-1)!.content;
    expect(sent).toContain("【要改的文字】\n他很生气的走了出去。");

    const { version } = await author.write(chapterId, "雨停了。\n\n沈砚推门进去。");
    const summary = await generate({ action: "summarize", modelId });
    await follow(summary.id);
    const meta = (await author.call<NovelDetail>("GET", `/novels/${novelId}`)).chapters[0]!;
    expect(meta.summary).toContain("沈砚雨夜赴约");
    expect(meta.summaryVersion).toBe(version);
    const volumeId = meta.volumeId;
    const volume = await author.call<Job>("POST", `/volumes/${volumeId}/summarize`, { modelId });
    await follow(volume.id);
    expect((await author.call<NovelDetail>("GET", `/novels/${novelId}`)).volumes[0]!.summary).not.toBe("");
  });

  test("作者改过的摘要，自动和批量重写都不动；作者点了重新写才换掉", async ({ expect }) => {
    const { author, chapterId, novelId, model, generate, seen, follow } = tools(await Kit.create());
    const modelId = await model("fake-plain");
    const meta = async () => (await author.detail(novelId)).chapters[0]!;
    await author.write(chapterId, "雨停了。");
    await follow((await generate({ action: "summarize", modelId, keepEdited: true })).id);
    const first = await meta();
    expect(first).toMatchObject({ summaryEdited: false, summaryAt: expect.any(Number) });

    // 正文改了，原样再交一次：仍然适用，不算改过
    const second = await author.write(chapterId, "雨停了。沈砚走了。");
    await author.call("PATCH", `/chapters/${chapterId}`, { summary: first.summary });
    expect(await meta()).toMatchObject({ summaryEdited: false, summaryVersion: second.version, summaryAt: first.summaryAt });

    await author.call("PATCH", `/chapters/${chapterId}`, { summary: "作者写的摘要" });
    expect(await meta()).toMatchObject({ summaryEdited: true, summary: "作者写的摘要" });
    const res = await author.raw("POST", `/chapters/${chapterId}/generate`, { action: "summarize", modelId, keepEdited: true });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "summary_edited" });
    expect(await seen()).toHaveLength(1);

    await follow((await generate({ action: "summarize", modelId })).id);
    expect(await meta()).toMatchObject({ summaryEdited: false, summary: first.summary });
    // 清空了就等于没有，可以再自动写
    await author.call("PATCH", `/chapters/${chapterId}`, { summary: "" });
    expect(await meta()).toMatchObject({ summaryEdited: false, summaryVersion: null, summaryAt: null });
  });

  test("生成期间作者改了摘要，以作者的为准", async ({ expect }) => {
    const { author, chapterId, novelId, model, generate, follow } = tools(await Kit.create());
    const modelId = await model("fake-slow");
    await author.write(chapterId, "雨停了。");
    const { volumeId } = (await author.detail(novelId)).chapters[0]!;
    const chapterJob = await generate({ action: "summarize", modelId });
    await author.call("PATCH", `/chapters/${chapterId}`, { summary: "作者抢先写的" });
    const volumeJob = await author.call<Job>("POST", `/volumes/${volumeId}/summarize`, { modelId });
    await author.call("PATCH", `/volumes/${volumeId}`, { summary: "作者写的卷摘要" });
    for (const job of [chapterJob, volumeJob]) expect((await follow(job.id)).status).toBe("done");
    const detail = await author.detail(novelId);
    expect(detail.chapters[0]).toMatchObject({ summary: "作者抢先写的", summaryEdited: true });
    expect(detail.volumes[0]).toMatchObject({ summary: "作者写的卷摘要", summaryEdited: true });
  });

  test("卷摘要记着自己是根据什么时候的章摘要写的", async ({ expect }) => {
    const { author, chapterId, novelId, model, generate, follow } = tools(await Kit.create());
    const modelId = await model("fake-plain");
    await author.write(chapterId, "雨停了。");
    await follow((await generate({ action: "summarize", modelId })).id);
    const { volumeId } = (await author.detail(novelId)).chapters[0]!;
    await follow((await author.call<Job>("POST", `/volumes/${volumeId}/summarize`, { modelId, keepEdited: true })).id);
    const stale = async () => {
      const { volumes, chapters } = await author.detail(novelId);
      return chapters[0]!.summaryAt! > volumes[0]!.summaryAt!;
    };
    expect(await stale()).toBe(false);
    await author.call("PATCH", `/chapters/${chapterId}`, { summary: "改了" });
    expect(await stale()).toBe(true);
    // 看过以后觉得卷摘要仍然适用
    const { summary } = (await author.detail(novelId)).volumes[0]!;
    await author.call("PATCH", `/volumes/${volumeId}`, { summary });
    expect(await stale()).toBe(false);
    expect((await author.detail(novelId)).volumes[0]!.summaryEdited).toBe(false);
    await author.call("PATCH", `/volumes/${volumeId}`, { summary: "作者的卷摘要" });
    expect((await author.raw("POST", `/volumes/${volumeId}/summarize`, { modelId, keepEdited: true })).status).toBe(409);
  });

  test("缺少必要内容时直接说明，不会发起调用", async ({ expect }) => {
    const { author, chapterId, model, seen } = tools(await Kit.create());
    await author.call("PATCH", `/chapters/${chapterId}`, { brief: { points: [], characters: [], ending: "", targetWords: null, extra: "" } });
    for (const [body, code] of [[{ action: "chapter" }, "no_points"], [{ action: "continue", before: " " }, "no_text"], [{ action: "polish" }, "no_selection"], [{ action: "summarize" }, "no_text"], [{ action: "outline" }, "no_idea"]] as const) {
      const modelId = await model("fake-plain");
      const res = await author.raw("POST", `/chapters/${chapterId}/generate`, { ...body, modelId });
      expect(res.status).toBe(400);
      expect(await res.json()).toMatchObject({ code });
    }
    expect(await seen()).toHaveLength(0);
  });
});
