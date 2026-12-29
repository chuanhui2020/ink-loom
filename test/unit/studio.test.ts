import { getSchema } from "@tiptap/core";
import { Node } from "@tiptap/pm/model";
import { describe, expect, test } from "vitest";
import { bookToMarkdown, bookToText, splitBook } from "../../shared/book";
import { DEFAULT_CAPS } from "../../shared/presets";
import { EMPTY_BRIEF, type ChapterMeta, type Volume } from "../../shared/types";
import { anchorAt, around, locate } from "../../src/ai/placement";
import { extensions, proseToJson } from "../../src/editor/doc";
import { checkBrief, parsePoints, staleVolume, wantsSummary } from "../../src/studio/checks";

const schema = getSchema(extensions);
const doc = (body: string) => Node.fromJSON(schema, proseToJson(body));
const text = (d: Node, at: { from: number; to: number } | null) => at && d.textBetween(at.from, at.to, "\n", "\n");

describe("待定稿重新定位", () => {
  const before = doc("雨停了。\n\n沈砚推门进去。\n\n雨停了。\n\n她没有抬头。");
  const second = (() => {
    const pos = before.child(0).nodeSize + before.child(1).nodeSize + 1;
    return { from: pos, to: pos + 4 };
  })();
  test("前面加了字、有重复的句子，也能找回原来那一处", () => {
    const anchor = anchorAt(before, second.from, second.to, 1);
    expect(anchor.original).toBe("雨停了。");
    const after = doc("新加的开头，很长的一段。\n\n雨停了。\n\n沈砚推门进去。\n\n雨停了。\n\n她没有抬头。");
    const found = locate(after, anchor)!;
    expect(text(after, found)).toBe("雨停了。");
    expect(after.textBetween(found.to, after.content.size, "\n")).toContain("她没有抬头");
  });
  test("跨段的选区", () => {
    const anchor = anchorAt(before, 1, before.child(0).nodeSize + 5, 1);
    expect(anchor.original).toBe("雨停了。\n沈砚推门");
    expect(text(before, locate(before, anchor))).toBe(anchor.original);
  });
  test("原文被改掉了就说找不到，不乱猜", () => {
    const anchor = anchorAt(before, second.from, second.to, 1);
    expect(locate(doc("完全不同的内容"), anchor)).toBeNull();
  });
  test("续写的光标位置靠两边的文字找", () => {
    const pos = before.child(0).nodeSize + before.child(1).nodeSize - 1;
    const anchor = anchorAt(before, pos, pos, 1);
    const after = doc("序。\n\n雨停了。\n\n沈砚推门进去。\n\n雨停了。\n\n她没有抬头。");
    const found = locate(after, anchor)!;
    expect(after.textBetween(0, found.from, "\n")).toBe("序。\n雨停了。\n沈砚推门进去。");
  });
  test("空稿子", () => {
    const empty = doc("");
    expect(locate(empty, anchorAt(empty, 1, 1, 0))).toEqual({ from: 1, to: 1 });
  });
  test("取选区前后的正文，粗体不会断成几段", () => {
    const d = doc("前面。\n\n他**很**生气。\n\n后面。");
    const start = d.child(0).nodeSize + 1;
    expect(around(d, start, start + 4)).toEqual({ before: "前面。", selection: "他**很**生气", after: "。\n\n后面。" });
  });
});

describe("生成前的提醒", () => {
  const chapter = (id: string, more: Partial<ChapterMeta> = {}) => ({ id, wordCount: 3000, summary: "", summaryVersion: null, summaryEdited: false, summaryAt: null, version: 1, ...more }) as ChapterMeta;
  const keys = (points: string[], more: Partial<Parameters<typeof checkBrief>[0]> = {}) =>
    checkBrief({ brief: { ...EMPTY_BRIEF, points, ending: "停" }, defaultWords: 3000, earlier: [], volumes: [], bible: [], caps: null, segmented: false, ...more }).map((c) => c.key);
  const point = "沈砚去旧宅赴约";
  test("要点数量和字数是否相称", () => {
    expect(keys([])).toEqual([]);
    expect(keys([point])).toEqual(["few"]);
    expect(keys(Array(5).fill(point))).toEqual([]);
    expect(keys(Array(20).fill(point))).toEqual(["crowded"]);
    expect(keys(Array(3).fill(point), { defaultWords: 8000 })).toEqual(["thin"]);
    expect(keys([point, point, "打架"])).toEqual(["short"]);
  });
  test("更早的章没有摘要才提醒，上一章会整章带上", () => {
    expect(keys(Array(4).fill(point), { earlier: [chapter("a")] })).toEqual([]);
    expect(keys(Array(4).fill(point), { earlier: [chapter("a"), chapter("b")] })).toEqual(["summaries"]);
  });
  test("摘要过期：模型写的可以一键更新，作者改过的只请作者看", () => {
    const last = chapter("z");
    const four = Array(4).fill(point);
    const fresh = chapter("a", { summary: "有", summaryVersion: 2, version: 2 });
    const stale = { ...fresh, version: 3 };
    const edited = { ...stale, summaryEdited: true };
    expect(keys(four, { earlier: [fresh, last] })).toEqual([]);
    expect(keys(four, { earlier: [stale, last] })).toEqual(["summaries"]);
    expect(keys(four, { earlier: [edited, last] })).toEqual(["edited"]);
    expect(keys(four, { earlier: [stale] })).toEqual([]);
    expect([chapter("n"), fresh, stale, edited, chapter("e", { wordCount: 0 })].map(wantsSummary)).toEqual([true, false, true, false, false]);
  });
  test("章摘要比卷摘要新，卷摘要就过时了", () => {
    const four = Array(4).fill(point);
    const volume = (more: Partial<Volume> = {}): Volume => ({ id: "v", title: "第一卷", position: 0, outline: "", summary: "卷摘要", summaryEdited: false, summaryAt: 100, ...more });
    const earlier = [chapter("a", { volumeId: "v", summary: "有", summaryVersion: 1, summaryAt: 200 }), chapter("z", { volumeId: "w", summaryAt: null })];
    expect(keys(four, { earlier, volumes: [volume()] })).toEqual(["summaries"]);
    expect(keys(four, { earlier, volumes: [volume({ summaryEdited: true })] })).toEqual(["edited"]);
    expect(keys(four, { earlier, volumes: [volume({ summaryAt: 300 })] })).toEqual([]);
    expect(keys(four, { earlier, volumes: [volume({ summary: "" })] })).toEqual([]);
    // 老数据没记时间：章摘要也没变过就不算过时，变过就算
    expect(staleVolume(volume({ summaryAt: null }), [{ ...earlier[0]!, summaryAt: null }])).toBe(false);
    expect(staleVolume(volume({ summaryAt: null }), earlier)).toBe(true);
  });
  test("超出模型单次输出能力时建议逐段写", () => {
    expect(keys(Array(8).fill(point), { defaultWords: 8000, caps: DEFAULT_CAPS })).toEqual(["limit"]);
    expect(keys(Array(8).fill(point), { defaultWords: 8000, caps: DEFAULT_CAPS, segmented: true })).toEqual([]);
  });
  test("拆出要点", () => {
    expect(parsePoints("- 甲\n2. 乙\n\n三、丙\n• 丁")).toEqual(["甲", "乙", "三、丙", "丁"]);
  });
});

describe("导入导出", () => {
  test("TXT 按卷和章拆开，正文里的“第一章”不误认", () => {
    const book = splitBook("书名\r\n第一卷 雨夜\r\n第一章 赴约\r\n　　雨停了。\r\n　　他翻到第一章，又合上了。\r\n第2章：旧印\r\n　　*星号*照样保留\r\n第二卷\r\n第三章\r\n没了。", { markdown: false, name: "书" });
    expect(book.map((v) => [v.title, v.chapters.map((c) => c.title)])).toEqual([["", ["开头"]], ["第一卷 雨夜", ["第一章 赴约", "第2章：旧印"]], ["第二卷", ["第三章"]]]);
    expect(book[1]!.chapters[0]!.body).toBe("雨停了。\n\n他翻到第一章，又合上了。");
    expect(bookToText({ title: "书", intro: "", volumes: book })).toContain("　　*星号*照样保留");
  });
  test("Markdown 按标题层级拆", () => {
    const book = splitBook("# 书\n\n## 第一卷\n\n### 赴约\n\n他**很**生气。\n\n---\n\n走了。\n\n### 旧印\n\n完。", { markdown: true, name: "书" });
    expect(book.map((v) => [v.title, v.chapters.length])).toEqual([["第一卷", 2]]);
    expect(book[0]!.chapters[0]!.body).toBe("他**很**生气。\n\n---\n\n走了。");
  });
  test("认不出章节就整本当一章，用文件名当标题", () => {
    expect(splitBook("一段。\n又一段。", { markdown: false, name: "短篇" })).toEqual([{ title: "", chapters: [{ title: "短篇", body: "一段。\n\n又一段。" }] }]);
    expect(splitBook("  \n", { markdown: false, name: "空" })).toEqual([]);
  });
  test("导出的 Markdown 能原样导回来", () => {
    const volumes = [{ title: "第一卷", chapters: [{ title: "第一章", body: "他**很**生气。" }, { title: "第二章", body: "" }] }, { title: "第二卷", chapters: [{ title: "第三章", body: "完。" }] }];
    expect(splitBook(bookToMarkdown({ title: "书", intro: "", volumes }), { markdown: true, name: "书" })).toEqual(volumes);
  });
});
