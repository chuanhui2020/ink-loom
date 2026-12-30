import { describe, expect, test } from "vitest";
import { fillTemplate } from "../../shared/templates";
import { costMicros, estimateTokens, tokenTail } from "../../shared/tokens";
import { DEFAULT_AUTHOR_SETTINGS, DEFAULT_SETTINGS, EMPTY_BRIEF, type BibleEntry, type GenerateInput } from "../../shared/types";
import { PROVIDER_PRESETS, relayBaseUrl } from "../../shared/presets";
import { noReply, openaiParams, readable } from "../../worker/ai/adapters";
import { assemble, type ContextSource, tail } from "../../worker/ai/context";
import { ContextOverflow, fitMessages } from "../../worker/ai/budget";
import { passageCollector, termsFrom } from "../../worker/ai/recall";
import { classifyError, scrub } from "../../worker/ai/errors";
import { callUsage, contextUsage } from "../../worker/ai/usage";
import type { ModelSnapshot } from "../../worker/ai/types";
import { RESUME_ASK, segmentAsk, trimToSeam } from "../../worker/jobs/text";

const model = (more: Partial<ModelSnapshot> = {}): ModelSnapshot => ({
  providerId: "p", providerName: "测", protocol: "openai", baseUrl: "https://api.openai.com/v1", region: "us", modelName: "m", label: "m",
  caps: { contextWindow: 200_000, maxOutput: 64_000, thinking: "none", efforts: ["low", "high"], sampling: false },
  price: { input: 1, output: 10, cacheRead: 0, cacheWrite: 0 }, params: {}, ...more,
});
const entry = (id: string, name: string, more: Partial<BibleEntry> = {}): BibleEntry => ({ id, kind: "character", name, aliases: [], content: `${name}的设定`, pinned: false, updatedAt: 0, ...more });
const source = (more: Partial<ContextSource> = {}): ContextSource => ({
  settings: DEFAULT_SETTINGS, author: DEFAULT_AUTHOR_SETTINGS, chapterTitle: "第三章", brief: { ...EMPTY_BRIEF, points: ["沈砚赴约"] },
  volume: { title: "第一卷", outline: "" }, bible: [], earlierVolumes: [], earlierChapters: [], recent: [], ...more,
});

describe("上下文组装", () => {
  test("只带提到的设定：名字、别名、勾选的出场人物、钉住的", () => {
    const bible = [entry("a", "沈砚"), entry("b", "陆沉", { aliases: ["老陆"] }), entry("c", "周寻"), entry("d", "旧都", { pinned: true }), entry("e", "没出场的人")];
    const ctx = assemble(source({ bible, brief: { ...EMPTY_BRIEF, points: ["沈砚去找老陆"], characters: ["c"] } }), { action: "chapter" }, model());
    expect(ctx.items.filter((i) => i.kind === "bible" && i.included).map((i) => i.key).sort()).toEqual(["bible:a", "bible:b", "bible:c", "bible:d"]);
    expect(ctx.items.find((i) => i.key === "bible:e")).toMatchObject({ included: false, reason: "unmatched" });
    expect(ctx.system.join()).not.toContain("没出场的人");
    expect(ctx.user).toContain("出场人物：周寻");
  });

  test("人物设定改为地点后，旧的手选记录不再让地点作为人物出场", () => {
    const bible = [entry("a", "临安", { kind: "place" }), entry("b", "沈砚")];
    const ctx = assemble(source({ bible, brief: { ...EMPTY_BRIEF, characters: ["a", "b"] } }), { action: "chapter" }, model());
    expect(ctx.user).toContain("出场人物：沈砚");
    expect(ctx.user).not.toContain("临安");
    expect(ctx.items.find((i) => i.key === "bible:a")?.reason).toBe("unmatched");
  });

  test("选区及前后文中的人物和别名不受强调格式影响，发送原文保留格式", () => {
    const bible = [entry("a", "陆沉", { aliases: ["老陆"] }), entry("b", "周寻"), entry("c", "季安")];
    const ctx = assemble(source({ bible }), { action: "polish", before: "老**陆**回头。", selection: "周*寻*没有开口。", after: "**季**安走了。" }, model());
    expect(ctx.items.filter((i) => i.kind === "bible" && i.included).map((i) => i.key)).toEqual(["bible:a", "bible:b", "bible:c"]);
    expect(ctx.user).toContain("周*寻*没有开口。");
    expect(ctx.user).toContain("老**陆**回头。");
  });

  const history = Array.from({ length: 5 }, (_, i) => ({
    id: String(i + 1), title: `第${i + 1}章`, body: `开头${i}` + "雨".repeat(3900) + `结尾${i}`, summary: `前情${i}`,
  }));
  const past = (contextBudget: number, recentChapters = 3, picks = {}) => assemble(
    source({ recent: history, earlierChapters: history, author: { ...DEFAULT_AUTHOR_SETTINGS, contextBudget, recentChapters } }),
    { action: "chapter", ...picks }, model(),
  );
  const keys = (ctx: ReturnType<typeof assemble>) => ctx.items.filter((i) => i.included && (i.kind === "summary" || i.kind === "previous")).map((i) => i.key);

  test("先覆盖所有摘要，再从近到远换成原文，绝不重复。上限只由设置决定", () => {
    expect(keys(past(60_000))).toEqual(["summary:1", "summary:2", "previous:3", "previous:4", "previous:5"]);
    expect(keys(past(60_000, 1))).toEqual(["summary:1", "summary:2", "summary:3", "summary:4", "previous:5"]);
    expect(keys(past(60_000, 5))).toEqual(history.map((c) => `previous:${c.id}`));
    expect(keys(past(12_000))).toEqual(["summary:1", "summary:2", "summary:3", "previous:4", "previous:5"]);
    expect(keys(past(6_000))).toEqual(["summary:1", "summary:2", "summary:3", "summary:4", "previous:5"]);
    const short = past(4_800);
    expect(short.items.find((i) => i.key === "previous:5")).toMatchObject({ included: true, partial: true });
    expect(short.system.join()).toContain("结尾4");
    expect(short.system.join()).not.toMatch(/开头4|前情4/);
    expect(keys(past(4_000))).toEqual(history.map((c) => `summary:${c.id}`));
    for (let limit = 4000; limit <= 18_000; limit += 173) {
      const ctx = past(limit);
      expect(ctx.inputTokens).toBeLessThanOrEqual(limit);
      expect(estimateTokens([...ctx.system, ctx.user].join("\n\n"))).toBeLessThanOrEqual(ctx.inputTokens);
      expect(keys(ctx).map((k) => k.split(":")[1]).sort()).toEqual(["1", "2", "3", "4", "5"]);
    }
  });

  test("原文比摘要短时，释放的额度先补回遗漏的摘要，再升级较远的原文", () => {
    const old = { id: "old", title: "旧事", summary: "雨".repeat(1500), body: "夜".repeat(2000) };
    const latest = { id: "next", title: "转场", summary: "前".repeat(2000), body: "十年后。" };
    const from = source({
      earlierChapters: [old, latest], recent: [latest],
      author: { ...DEFAULT_AUTHOR_SETTINGS, contextBudget: 4000 },
    });
    const send = (more: Partial<ContextSource> = {}, pins: string[] = []) =>
      assemble({ ...from, ...more }, { action: "chapter", pins }, model());
    expect(keys(send())).toEqual(["summary:old", "previous:next"]);
    const middle = { id: "middle", title: "相逢", summary: "故人重逢", body: "风".repeat(1800) };
    expect(keys(send({ earlierChapters: [old, middle, latest], recent: [middle, latest] })))
      .toEqual(["summary:old", "summary:middle", "previous:next"]);
    const long = { ...latest, summary: "往事".repeat(1800) };
    const fallback = send({ earlierChapters: [long] }, ["summary:next"]);
    expect(fallback.items.find((i) => i.key === "summary:next")).toMatchObject({ pinned: true, reason: "budget" });
    expect(keys(fallback)).toEqual(["previous:next"]);
  });

  test("同类卷摘要预算不足时保留近卷，钉住远卷时优先，发送顺序仍按目录", () => {
    const earlierVolumes = ["甲", "乙", "丙"].map((id) => ({ id, title: id, summary: id.repeat(1000), chapters: [] }));
    const from = source({ earlierVolumes, author: { ...DEFAULT_AUTHOR_SETTINGS, contextBudget: 4000 } });
    expect(keys(assemble(from, { action: "chapter" }, model()))).toEqual(["volume:乙", "volume:丙"]);
    expect(keys(assemble(from, { action: "chapter", pins: ["volume:甲"] }, model()))).toEqual(["volume:甲", "volume:丙"]);
  });

  test("排除原文或钉住摘要都可保留摘要，钉住较早的原文会优先带上", () => {
    expect(keys(past(60_000, 3, { pins: ["summary:4"], excludes: ["previous:5"] }))).toEqual(["summary:1", "summary:2", "summary:4", "summary:5", "previous:3"]);
    expect(keys(past(6000, 3, { pins: ["previous:3"] }))).toEqual(["summary:1", "summary:2", "summary:4", "summary:5", "previous:3"]);
  });

  test("同章原文和摘要都钉住时，优先原文，放不下时仍只保留一份", () => {
    for (const limit of [4000, 4800, 6000, 60_000]) {
      const ctx = past(limit, 3, { pins: ["summary:5", "previous:5"] });
      const latest = ctx.items.filter((item) => item.included && item.key.endsWith(":5"));
      expect(latest).toHaveLength(1);
      expect(latest[0]!.key).toBe(limit === 4000 ? "summary:5" : "previous:5");
      expect(ctx.items.filter((item) => item.included).reduce((n, item) => n + item.tokens, 0)).toBe(ctx.inputTokens);
      expect(ctx.inputTokens).toBeLessThanOrEqual(limit);
    }
  });

  test("长章放不下时不越过它升级更远的短章，明确钉住或排除的选择优先", () => {
    const recent = history.slice(-3).map((c, i) => ({ ...c, body: i === 1 ? "长".repeat(8000) : "短章" }));
    const from = source({ recent, earlierChapters: recent, author: { ...DEFAULT_AUTHOR_SETTINGS, contextBudget: 5000 } });
    const get = (picks = {}) => keys(assemble(from, { action: "chapter", ...picks }, model()));
    expect(get()).toEqual(["summary:3", "summary:4", "previous:5"]);
    expect(get({ pins: ["previous:3"] })).toEqual(["summary:4", "previous:3", "previous:5"]);
    expect(get({ excludes: ["previous:4"] })).toEqual(["summary:4", "previous:3", "previous:5"]);
    expect(get({ pins: ["previous:4", "summary:4"], excludes: ["previous:4"] })).toEqual(["summary:4", "previous:3", "previous:5"]);
  });

  test("设定和人物现状一起取舍，未收伏笔整组优先于大纲", () => {
    const from = source({
      bible: [entry("a", "沈砚", { content: "人物".repeat(100), pinned: true })],
      story: {
        outdated: [],
        characters: new Map([["a", { chapterTitle: "雨夜", text: "状态".repeat(200) }]]),
        open: [{ id: "x", chapterId: "z", chapterTitle: "雨夜", text: "未解".repeat(100), revision: 1 }],
      },
      settings: { ...DEFAULT_SETTINGS, outline: "大纲".repeat(105) },
    });
    const send = (maxInput: number, picks = {}) => assemble(from, { action: "chapter", ...picks }, model({ caps: { ...model().caps, maxInput } }));
    const all = send(10_000);
    const limited = send(all.inputTokens - all.items.find((i) => i.kind === "outline")!.tokens + 240);
    expect(limited.items.filter((i) => i.included).map((i) => i.kind)).toEqual(["template", "bible", "character", "threads", "brief"]);
    const pair = (ctx: typeof all) => ctx.items.filter((i) => ["bible", "character"].includes(i.kind)).map((i) => i.reason);
    expect(pair(send(1100))).toEqual(["budget", "budget"]);
    expect(pair(send(10_000, { excludes: ["bible:a"] }))).toEqual(["excluded", "excluded"]);
  });

  test("跨卷读最近的原文时仍保留卷摘要和其他卷的前情", () => {
    const ctx = assemble(source({
      earlierVolumes: [{ id: "v", title: "首卷", summary: "卷首的旧事", chapters: history.slice(0, 4) }],
      earlierChapters: history.slice(4), recent: history,
    }), { action: "chapter" }, model());
    expect(keys(ctx)).toEqual(["volume:v", "previous:3", "previous:4", "previous:5"]);
    expect(ctx.system.join()).not.toContain("前情");
  });

  test.each(["chapter", "outline", "check"] as const)("%s 用上一章末尾的别名匹配完整设定，不扩大到整章", (action) => {
    const bible = [entry("a", "陆沉", { aliases: ["老陆"], content: "设定".repeat(600) + "左手已废" }), entry("b", "周寻")];
    const recent = [{ id: "1", title: "旧宅", body: "周寻" + "一".repeat(1501) + "老**陆**转身。" }];
    const ctx = assemble(source({ bible, recent }), { action, instruction: "进门" }, model());
    expect(ctx.system.join()).toContain("左手已废");
    expect(ctx.items.find((i) => i.key === "bible:b")?.reason).toBe("unmatched");
    expect(ctx.system.join()).toContain("老**陆**转身。");
  });

  test("上一章的强调从截点前开始，按实际可见的末尾 1500 字匹配人物", () => {
    const bible = [entry("a", "陆沉", { aliases: ["老陆"] }), entry("b", "周寻")];
    const recent = [{ id: "1", title: "夜雨", body: "**周寻" + "雨".repeat(3500) + "老**陆回头。" }];
    const ctx = assemble(source({ bible, recent }), { action: "chapter" }, model());
    expect(ctx.items.filter((i) => i.kind === "bible" && i.included).map((i) => i.key)).toEqual(["bible:a"]);
  });

  test("作者预算、模型输入上限和总窗口一起生效，必需内容过长时明确拒绝", () => {
    const caps = { ...model().caps, maxInput: 1000 };
    const input = { action: "chapter" } as const;
    const bible = [entry("p", "陆沉", { pinned: true, content: "设定".repeat(900) })];
    const ctx = assemble(source({ bible }), input, model({ caps }));
    expect(ctx.budgetTokens).toBe(1000);
    expect(ctx.inputTokens).toBeLessThanOrEqual(1000);
    expect(ctx.items.find((i) => i.pinned)).toMatchObject({ included: false, reason: "budget" });
    const small = assemble(source({ recent: history }), input, model({ caps: { ...caps, contextWindow: 4000 } }));
    expect(small.maxOutput + small.inputTokens).toBeLessThan(4000);
    expect(() => assemble(source(), { action: "rewrite", selection: "甲".repeat(2000) }, model({ caps }))).toThrow("输入上限");
    expect(PROVIDER_PRESETS.find((p) => p.id === "openai")!.models.find((m) => m.modelName === "gpt-6.3-astra")!.caps.maxInput).toBe(922_000);
  });

  test("预算不够时先丢远处的摘要，上一章退成结尾部分，钉住的留着", () => {
    const far = "很久以前的事。".repeat(300);
    const earlierChapters = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, title: `第${i}章`, summary: far }));
    const ctx = assemble(
      source({ earlierChapters, recent: [{ id: "prev", title: "上一章", body: "上一章正文。\n\n".repeat(2000) }], author: { ...DEFAULT_AUTHOR_SETTINGS, contextBudget: 14_000 } }),
      { action: "chapter", pins: ["summary:c0"] },
      model(),
    );
    expect(ctx.inputTokens).toBeLessThanOrEqual(14_000);
    const kept = ctx.items.filter((i) => i.kind === "summary" && i.included).map((i) => i.key);
    expect(kept).toContain("summary:c0");
    expect(kept).toContain("summary:c9");
    expect(kept).not.toContain("summary:c1");
    expect(ctx.items.find((i) => i.kind === "previous")).toMatchObject({ included: true, title: expect.stringContaining("结尾部分") });
  });

  test("前面的卷没写卷摘要时，正文和辅助动作都退回到章摘要", () => {
    const from = source({
      earlierVolumes: [
        { id: "v1", title: "第一卷", summary: "卷一的事", chapters: [{ id: "a", title: "甲章", summary: "甲章的事" }] },
        { id: "v2", title: "第二卷", summary: " ", chapters: [{ id: "b", title: "乙章", summary: "乙章的事" }] },
      ],
      earlierChapters: [{ id: "c", title: "丙章", summary: "丙章的事" }],
    });
    const sent = (["chapter", "outline", "check"] as const).map((action) => assemble(from, { action, instruction: "想法" }, model()).system.join("\n"));
    for (const text of sent) {
      expect([...text.matchAll(/(卷一|甲章|乙章|丙章)的事/g)].map((m) => m[1])).toEqual(["卷一", "乙章", "丙章"]);
    }
  });

  test("稳定的内容在前，换一章前缀不变", () => {
    const base = { bible: [entry("d", "旧都", { pinned: true })], settings: { ...DEFAULT_SETTINGS, outline: "大纲" } };
    const a = assemble(source(base), { action: "chapter" }, model());
    const b = assemble(source({ ...base, brief: { ...EMPTY_BRIEF, points: ["别的事"] }, chapterTitle: "第四章" }), { action: "chapter" }, model());
    expect(a.system).toEqual(b.system);
  });

  test("关掉约束、作者改模板都生效", () => {
    const ctx = assemble(
      source({ settings: { ...DEFAULT_SETTINGS, disabledConstraints: ["noSummary"], taboo: "穿越" }, author: { ...DEFAULT_AUTHOR_SETTINGS, templates: { chapter: "写{{章名}}，{{字数}}字" } } }),
      { action: "chapter" }, model(),
    );
    expect(ctx.system[0]).not.toContain("不总结全章");
    expect(ctx.system[0]).toContain("绝对不要出现：穿越");
    expect(ctx.user).toBe("写第三章，3000字");
  });

  test("输出上限不超过模型的上限，思考另外留余量", () => {
    expect(assemble(source(), { action: "chapter" }, model()).maxOutput).toBe(8000);
    const thinking = model({ caps: { ...model().caps, thinking: "optional" } });
    expect(assemble(source(), { action: "chapter" }, thinking).maxOutput).toBe(38_000);
    expect(assemble(source(), { action: "chapter" }, { ...thinking, params: { effort: "max" } }).maxOutput).toBe(64_000);
  });

  test("逐段预览按各段目标预留输出，累计重复前情、截取的已写内容和各轮分档价格", () => {
    const from = source({ brief: { ...EMPTY_BRIEF, points: ["动身", "相遇", "分别"], targetWords: 3000 } });
    const caps = { ...model().caps, maxInput: 1200 };
    const price = { ...model().price, long: { ...model().price, above: 1000, input: 3, output: 12 } };
    const chosen = model({ caps, price });
    const job = assemble(from, { action: "chapter", mode: "segmented" }, chosen);
    expect(job.inputTokens).toBeLessThan(1000);
    expect(job.segments).toEqual({ calls: 3, inputTokens: job.inputTokens + 2 * caps.maxInput });
    expect(job.maxOutput).toBe(4000);
    expect(job.outputTokens).toBe(3900);
    expect(job.estimatedCostMicros).toBe(job.inputTokens + 1300 * 10 + 2 * (caps.maxInput * 3 + 1300 * 12));
    expect(assemble(from, { action: "chapter" }, chosen).segments).toBeUndefined();
    expect(assemble(from, { action: "check", mode: "segmented" }, chosen).segments).toBeUndefined();
    expect(assemble(from, { action: "chapter", mode: "segmented" }, chosen, "写到这里。").segments).toBeUndefined();
  });

  test("取末尾从段落开头截", () => {
    expect(tail("一二三\n四五六七八", 7)).toBe("四五六七八");
    expect(tail("短", 10)).toBe("短");
    expect(tail("天上🌙月亮", 3)).toBe("月亮");
  });

  test("混合预算、钉住、排除、逐段和断点时，逐轮核对清单与实际请求", () => {
    // 固定种子，失败时用轮次和 seed 即可重放。
    let seed = 13389;
    const int = (n: number) => Math.floor(((seed = (Math.imul(1664525, seed) + 1013904223) >>> 0) / 2 ** 32) * n);
    const sample = (n: number) => ["字", "a", "😀", "雨。\n"][int(4)]!.repeat(int(n));
    let fits = 0;
    for (let round = 0; round < 160; round++) {
      const label = `轮次 ${round}，seed ${seed}`;
      const action = (["chapter", "chapter", "chapter", "outline", "check", "rewrite"] as const)[round % 6]!;
      const segmented = round % 6 === 1;
      const prior = round % 6 === 2 ? sample(4000) + "完。" : "";
      const caps = { ...model().caps, contextWindow: 4000 + int(40_000), maxInput: 300 + int(18_000), maxOutput: 1000 + int(15_000) };
      const points = Array.from({ length: 2 + int(4) }, () => sample(150) + "沈砚");
      const recent = history.map((c) => ({ ...c, body: sample(3000) + "。", summary: sample(200) + "摘要" }));
      const author = { ...DEFAULT_AUTHOR_SETTINGS, contextBudget: 4000 + int(20_000), recentChapters: 1 + int(5) };
      const from = source({
        author, brief: { ...EMPTY_BRIEF, points }, recent, earlierChapters: recent.filter(() => int(4) > 0),
        bible: [entry("a", "沈砚", { content: sample(500) + "书生" })],
        story: { characters: new Map([["a", { chapterTitle: "雨夜", text: "在船上。" }]]), open: [], outdated: [] },
      });
      const choices = ["bible:a", ...recent.flatMap((c) => [`previous:${c.id}`, `summary:${c.id}`])];
      const input: GenerateInput = {
        action, mode: segmented ? "segmented" : "oneshot", instruction: "赴约", selection: action === "rewrite" ? "下雨了" : undefined,
        pins: choices.filter(() => int(5) === 0), excludes: choices.filter(() => int(8) === 0),
      };
      let ctx: ReturnType<typeof assemble>;
      try {
        ctx = assemble(from, input, model({ caps }), prior);
      } catch (error) {
        expect(error, label).toBeInstanceOf(ContextOverflow);
        continue;
      }
      fits++;
      const items = ctx.items.filter((i) => i.included);
      const included = new Set(items.map((i) => i.key));
      expect(items.reduce((n, i) => n + i.tokens, 0), label).toBe(ctx.inputTokens);
      expect(ctx.inputTokens, label).toBeLessThanOrEqual(ctx.budgetTokens);
      expect(ctx.budgetTokens, label).toBeLessThanOrEqual(Math.min(caps.maxInput, caps.contextWindow - ctx.maxOutput, author.contextBudget));
      expect(ctx.items.every((i) => i.included === !i.reason), label).toBe(true);
      expect(input.excludes!.some((k) => included.has(k)), label).toBe(false);
      expect(included.has("bible:a"), label).toBe(included.has("character:a"));
      expect(recent.some((c) => included.has(`previous:${c.id}`) && included.has(`summary:${c.id}`)), label).toBe(false);
      const first = [...ctx.system, ctx.user];
      if (prior) first.push(items.find((i) => i.key === "prior")!.text, RESUME_ASK);
      if (segmented) first.push(segmentAsk(points, ctx.targetWords, 0));
      expect(estimateTokens(first.join("\n\n")), label).toBeLessThanOrEqual(ctx.inputTokens);
      if (segmented) for (let i = 1; i < points.length; i++) {
        const next = fitMessages(ctx.system, [
          { role: "user", content: ctx.user }, { role: "assistant", content: "续写😀".repeat(4000) },
          { role: "user", content: segmentAsk(points, ctx.targetWords, i) },
        ], ctx.budgetTokens);
        expect(next, label).toBeLessThanOrEqual(ctx.budgetTokens);
      }
    }
    expect(fits).toBeGreaterThan(120);
    expect(fits).toBeLessThan(160);
  });
});

describe("回查原文", () => {
  test.each([
    ["**街上只剩七枚铜", "针，另有**失物匣。"],
    ["**街上只剩七枚铜*", "*针，另有失物匣。"],
    ["街上只剩七枚铜\\", "*针，另有失物匣。"],
  ])("结尾在强调或转义中间截断时，已发送的词不重复摘录（%s）", (start, tail) => {
    const collector = passageCollector(["失物匣", start.endsWith("\\") ? "铜*针" : "铜针"]);
    collector.scan({ id: "c", title: "交手", sentTail: tail.length }, start + tail);
    expect(collector.select()).toHaveLength(1);
    expect(collector.remaining()).toEqual(["失物匣", start.endsWith("\\") ? "铜*针" : "铜针"]);
    const repeated = passageCollector(["失物匣"]);
    repeated.scan({ id: "c", title: "交手", sentTail: tail.length }, start + tail);
    expect(repeated.select()).toEqual([]);
  });

  test("结尾从段落中间开始，保留横跨截点的关键词和真实段号", () => {
    const tail = "针。随后出现失物匣。\r\n\r\n**铜针**被收起。";
    const collector = passageCollector(["失物匣", "铜针"]);
    collector.scan({ id: "c", title: "交手", sentTail: tail.length }, "没有线索。\r\n\r\n只剩七枚铜" + tail + "\r\n");
    expect(collector.select()).toEqual([expect.objectContaining({ key: "passage:c:1:0", text: expect.stringContaining("只剩七枚铜针") })]);
    const known = passageCollector(["失物匣"]);
    known.scan({ id: "c", title: "交手", sentTail: tail.length }, "只剩七枚铜" + tail);
    expect(known.select()).toEqual([]);
  });

  test("小预算在命中词附近截取证据，保留章名和完整字符", () => {
    for (const max of [80, 93, 150, 255, 440, 600]) {
      const collector = passageCollector(["铜针"], max);
      collector.scan({ id: "a", title: "旧宅" }, "🌙".repeat(400) + "匣子里只有七枚铜针。" + "🌙".repeat(400));
      const [item] = collector.select();
      expect(item).toMatchObject({ included: true, kind: "passage" });
      expect(item!.text).toMatch(/《旧宅》[\s\S]+匣子里只有七枚铜针/);
      expect(item!.text).not.toMatch(/…[\uDC00-\uDFFF]|[\uD800-\uDBFF]…/);
      expect(item!.tokens).toBeLessThanOrEqual(max);
    }
  });

  test("同一长段两端的线索都能命中，强调标记不拆词，常见人名取够即停止", () => {
    const collector = passageCollector(["失物匣", "铜针", "沈砚"]);
    const body = "沈砚\n\n沈砚\n\n沈砚\n\n失物匣" + "夜".repeat(800) + "七枚**铜**针。";
    collector.scan({ id: "c", title: "初遇" }, body);
    const items = collector.select(4000);
    expect(items.filter((i) => i.title.includes("第 4 段"))).toHaveLength(2);
    expect(items.some((i) => i.text.includes("失物匣"))).toBe(true);
    expect(items.some((i) => i.text.includes("七枚铜针"))).toBe(true);
    expect(collector.remaining()).toEqual(["失物匣", "铜针"]);
  });

  test("限制关键词、单词命中数和总输入，长段落截在关键词附近，同段去重", () => {
    const terms = termsFrom("1. 铜针\n- 铜针，老陆，" + "长".repeat(100), ["老陆", "陆沉"]);
    expect(terms).toEqual(["铜针", "老陆", "陆沉"]);
    expect(termsFrom(Array.from({ length: 30 }, (_, i) => "词" + i).join("\n"), [])).toHaveLength(8);
    const collector = passageCollector(terms);
    collector.scan({ id: "a", title: "第一章" }, "铜针\n铜针\n铜针\n铜针和老陆\n" + "长".repeat(500) + "陆沉走了");
    const items = collector.select(4000);
    expect(items.filter((i) => i.text.includes("铜针"))).toHaveLength(3);
    expect(items.filter((i) => i.text.includes("老陆"))).toHaveLength(1);
    expect(items.find((i) => i.text.includes("陆沉"))?.text.length).toBeLessThan(410);
    const small = collector.select(90);
    expect(small.filter((i) => i.included).reduce((n, i) => n + i.tokens, 0)).toBeLessThanOrEqual(90);
    expect(small.some((i) => i.reason === "budget")).toBe(true);
  });
});

describe("模板", () => {
  test("空占位符连同小标题一起去掉", () => {
    expect(fillTemplate("写。\n\n【后文】\n{{后文}}\n\n要求：{{要求}}", { 要求: "快" })).toBe("写。\n\n要求：快");
    expect(fillTemplate("人物：{{人物}}\n章末：{{章末}}", { 章末: "停" })).toBe("章末：停");
  });
  test("内容里的花括号不会被再次替换", () => {
    expect(fillTemplate("{{前文}}", { 前文: "他说{{选中}}", 选中: "坏" })).toBe("他说{{选中}}");
  });
});

describe("用量", () => {
  test("只有缓存命中时保留实际输入，缺失、非数值和输出异常时分别补算", () => {
    const cached = { input: 0, output: 30, cacheRead: 120, cacheWrite: 10 };
    expect(callUsage(cached, 150, "正文")).toEqual({ used: cached, actual: 130, estimated: false });
    expect(callUsage({ ...cached, input: NaN }, 150, "正文")).toEqual({
      used: { ...cached, input: 20 }, actual: undefined, estimated: true,
    });
    expect(callUsage({ ...cached, output: NaN }, 150, "正文")).toEqual({
      used: { ...cached, output: 3 }, actual: 130, estimated: true,
    });
    expect(callUsage(null, 150, "正文")).toEqual({
      used: { input: 150, output: 3, cacheRead: 0, cacheWrite: 0 }, actual: undefined, estimated: true,
    });
    expect(callUsage({ ...cached, cacheRead: 0, cacheWrite: 0 }, 150, "正文").actual).toBeUndefined();
  });
  test("汇总不把旧记录、缺失用量和失败任务当实际输入，区分故事提取、预算和并发冲突", () => {
    const usage = { input: 5, cacheRead: 10, cacheWrite: 4, output: 0 };
    const sample = { status: "done", modelLabel: "同名", providerName: "甲", usage } as const;
    const known = { ...usage, estimatedInput: 22, inputEstimated: false };
    expect(contextUsage([
      sample, { ...sample, usage: known, status: "interrupted" }, { ...sample, usage: { ...known, inputEstimated: true } },
    ])).toEqual([]);
    const result = contextUsage([
      { ...sample, usage: known, summaryResult: "withChanges" }, { ...sample, usage: known, summaryResult: "noChanges" },
      { ...sample, summaryResult: "invalid" }, { ...sample, summaryResult: "storyChanged" },
      { ...sample, summaryResult: "skipped" }, { ...sample, summaryResult: "saved" },
      { ...sample, providerName: "乙", summaryResult: "budget" },
    ]);
    expect(result).toEqual([
      { modelLabel: "同名", providerName: "甲", compared: 2, actual: 38, estimated: 44, summaries: 4, invalid: 1, budget: 0, storyChanged: 1 },
      { modelLabel: "同名", providerName: "乙", compared: 0, actual: 0, estimated: 0, summaries: 1, invalid: 0, budget: 1, storyChanged: 0 },
    ]);
  });

  test("已写内容只从开头截，保留补写要求和代理对，合计始终在预算内", () => {
    const history = "雨停了。the end 🌙".repeat(200);
    for (let limit = 40; limit < 950; limit += 13) {
      const messages = [{ role: "user" as const, content: "原要求" }, { role: "assistant" as const, content: history }, { role: "user" as const, content: "补写要求" }];
      const size = fitMessages(["系统"], messages, limit);
      expect(size).toBeLessThanOrEqual(limit);
      expect(messages[0]!.content).toBe("原要求");
      expect(messages.at(-1)!.content).toBe("补写要求");
      const excerpt = messages[1]!.content;
      expect(history.endsWith(excerpt)).toBe(true);
      expect(excerpt).not.toMatch(/^[\uDC00-\uDFFF]/);
      expect(excerpt).toContain("🌙");
    }
    expect(tokenTail("a🌙", 2)).toBe("");
    expect(tokenTail("a🌙", 3)).toBe("a🌙");
    expect(() => fitMessages(["系统"], [{ role: "user", content: "超限" }], 2)).toThrow("输入上限");
  });
  test("估算与分档计价", () => {
    expect(estimateTokens("沈砚")).toBe(3);
    const price = { input: 1, output: 10, cacheRead: 0.1, cacheWrite: 0, long: { above: 100, input: 2, output: 20, cacheRead: 0.2, cacheWrite: 0 } };
    expect(costMicros({ input: 50, output: 10, cacheRead: 50, cacheWrite: 0 }, price)).toBe(155);
    expect(costMicros({ input: 101, output: 10, cacheRead: 0, cacheWrite: 0 }, price)).toBe(402);
  });
});

describe("错误归类", () => {
  test.each([
    [{ status: 401, message: "bad key" }, "auth"],
    [{ status: 403, message: "x", code: "unsupported_country_region_territory" }, "region"],
    [{ status: 429, message: "You exceeded your current quota", code: "insufficient_quota" }, "quota"],
    [{ status: 402, message: "Insufficient Balance" }, "quota"],
    [{ status: 429, message: "rate limit" }, "transient"],
    [{ status: 529, message: "overloaded_error" }, "transient"],
    [{ status: 400, message: "Content Exists Risk" }, "refused"],
    [{ status: 400, message: "unknown parameter" }, "bad_request"],
    [{ status: 404, message: "no such model" }, "not_found"],
    [new TypeError("fetch failed"), "transient"],
  ])("%o → %s", (error, kind) => expect(classifyError(error).kind).toBe(kind));
  test("尊重厂商要求的等待时间", () => {
    expect(classifyError({ status: 429, message: "slow", headers: new Headers({ "retry-after": "12" }) }).retryAfter).toBe(12_000);
  });
});

describe("各家参数差异", () => {
  const optional = { ...model().caps, thinking: "optional" as const };
  test("不支持的参数不发", () => {
    expect(openaiParams(model({ params: { temperature: 1, effort: "max" } }), 100)).toEqual({ max_completion_tokens: 100 });
  });
  test("关思考的写法各不相同", () => {
    const off = (baseUrl: string) => openaiParams(model({ baseUrl, caps: optional, params: { thinking: false, effort: "high" } }), 100);
    expect(off("https://api.openai.com/v1")).toMatchObject({ reasoning_effort: "none" });
    expect(off("https://api.deepseek.com")).toEqual({ max_tokens: 100, thinking: { type: "disabled" } });
    expect(off("https://dashscope.aliyuncs.com/compatible-mode/v1")).toEqual({ max_tokens: 100, enable_thinking: false });
    expect(off("https://openrouter.ai/api/v1")).toEqual({ max_tokens: 100, reasoning: { enabled: false } });
  });
});

describe("接入 sub2api", () => {
  test.each([
    "api.example.com", "https://api.example.com", " https://api.example.com/ ", "https://api.example.com/v1", "https://api.example.com/v1/",
    "https://api.example.com/v1/chat/completions", "https://api.example.com/v1/responses", "https://api.example.com/v1/models?x=1",
  ])("地址写成 %s 也认得", (address) => expect(relayBaseUrl(address)).toBe("https://api.example.com/v1"));
  test("保留端口和子路径，不改协议", () => {
    expect(relayBaseUrl("https://example.com:8443/gpt")).toBe("https://example.com:8443/gpt/v1");
    expect(relayBaseUrl("http://example.com")).toBe("http://example.com/v1");
  });
  test("只带 GPT-6.3 Astra，参数和官方那份一致", () => {
    const find = (id: string) => PROVIDER_PRESETS.find((p) => p.id === id)!;
    expect(find("sub2api").models.map((m) => m.modelName)).toEqual(["gpt-6.3-astra"]);
    expect(find("openai").models).toContainEqual(find("sub2api").models[0]);
    const { caps } = find("sub2api").models[0]!;
    expect(openaiParams(model({ baseUrl: "https://api.example.com/v1", caps, params: { effort: "high", temperature: 1 } }), 100)).toEqual({ max_tokens: 100, reasoning_effort: "high" });
  });
  test("看得懂不规范的报错", async () => {
    const body = async (res: Response) => ({ status: res.status, wait: res.headers.get("retry-after"), json: await (await readable(res)).json() });
    expect(await body(Response.json({ code: "X", message: "why" }, { status: 429, headers: { "retry-after": "7" } }))).toMatchObject({ status: 429, wait: "7", json: { error: { code: "X", message: "why" } } });
    expect(await body(Response.json({ error: { message: "std" } }, { status: 400 }))).toMatchObject({ json: { error: { message: "std" } } });
    const html = (status: number) => readable(new Response("<html>", { status, headers: { "content-type": "text/html; charset=utf-8" } }));
    expect((await html(200)).status).toBe(404);
    const kind = async (status: number) => classifyError({ status: (await html(status)).status, code: "html_page", message: "网页" }).kind;
    expect([await kind(200), await kind(403), await kind(502)]).toEqual(["not_found", "auth", "transient"]);
    const good = Response.json({ ok: true });
    expect(await readable(good)).toBe(good);
    // 状态码 200，内容却是报错
    expect((await readable(Response.json({ error: { message: "no", code: 429 } }))).status).toBe(429);
    expect((await readable(Response.json({ code: "X", message: "why" }))).status).toBe(502);
  });
  test("失败记录留下原文，抹掉 Key", async () => {
    const reply = noReply();
    await readable(new Response("<html><style>p{}</style><title>502</title><p>Bad  Gateway</p></html>", { status: 502, headers: { "content-type": "text/html" } }), reply);
    expect(reply.body).toBe("502 Bad Gateway");
    expect(scrub("key abcd-secret-9876 bad", "abcd-secret-9876")).toBe("key …9876 bad");
    expect(scrub('{"m":"Incorrect API key provided: sk-proj-ab*****wxyz.","h":"Bearer xyz"}', "another-key")).toBe('{"m":"Incorrect API key provided: sk-…","h":"Bearer …');
  });
});

describe("接缝", () => {
  test("半句话退到上一段末尾；只有一段时退到最后一个句号", () => {
    expect(trimToSeam("雨停了。\n\n他忽然听见身后有")).toBe("雨停了。");
    expect(trimToSeam("雨停了。他忽然听见")).toBe("雨停了。");
    expect(trimToSeam("“你来晚了。”\n")).toBe("“你来晚了。”");
    expect(trimToSeam("没有标点的一段")).toBe("没有标点的一段");
  });
});
