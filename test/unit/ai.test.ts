import { describe, expect, test } from "vitest";
import { fillTemplate } from "../../shared/templates";
import { costMicros, estimateTokens } from "../../shared/tokens";
import { DEFAULT_AUTHOR_SETTINGS, DEFAULT_SETTINGS, EMPTY_BRIEF, type BibleEntry } from "../../shared/types";
import { PROVIDER_PRESETS, relayBaseUrl } from "../../shared/presets";
import { noReply, openaiParams, readable } from "../../worker/ai/adapters";
import { assemble, type ContextSource, tail } from "../../worker/ai/context";
import { classifyError, scrub } from "../../worker/ai/errors";
import { helperPrompt } from "../../worker/ai/helpers";
import type { ModelSnapshot } from "../../worker/ai/types";
import { trimToSeam } from "../../worker/jobs/text";

const model = (more: Partial<ModelSnapshot> = {}): ModelSnapshot => ({
  providerId: "p", providerName: "测", protocol: "openai", baseUrl: "https://api.openai.com/v1", region: "us", modelName: "m", label: "m",
  caps: { contextWindow: 200_000, maxOutput: 64_000, thinking: "none", efforts: ["low", "high"], sampling: false },
  price: { input: 1, output: 10, cacheRead: 0, cacheWrite: 0 }, params: {}, ...more,
});
const entry = (id: string, name: string, more: Partial<BibleEntry> = {}): BibleEntry => ({ id, kind: "character", name, aliases: [], content: `${name}的设定`, pinned: false, updatedAt: 0, ...more });
const source = (more: Partial<ContextSource> = {}): ContextSource => ({
  settings: DEFAULT_SETTINGS, author: DEFAULT_AUTHOR_SETTINGS, chapterTitle: "第三章", brief: { ...EMPTY_BRIEF, points: ["沈砚赴约"] },
  volume: { title: "第一卷", outline: "" }, bible: [], earlierVolumes: [], earlierChapters: [], previous: null, ...more,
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

  test("预算不够时先丢远处的摘要，上一章退成结尾部分，钉住的留着", () => {
    const far = "很久以前的事。".repeat(300);
    const earlierChapters = Array.from({ length: 10 }, (_, i) => ({ id: `c${i}`, title: `第${i}章`, summary: far }));
    const ctx = assemble(
      source({ earlierChapters, previous: { id: "prev", title: "上一章", body: "上一章正文。\n\n".repeat(2000) }, author: { ...DEFAULT_AUTHOR_SETTINGS, contextBudget: 14_000 } }),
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
    const sent = [assemble(from, { action: "chapter" }, model()).system.join("\n"), helperPrompt("outline", from, { instruction: "想法" }).system.join("\n"), helperPrompt("check", from, {}).system.join("\n")];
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

  test("取末尾从段落开头截", () => {
    expect(tail("一二三\n四五六七八", 7)).toBe("四五六七八");
    expect(tail("短", 10)).toBe("短");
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
