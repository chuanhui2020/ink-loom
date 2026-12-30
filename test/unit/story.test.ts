import { describe, expect, test } from "vitest";
import { parseSummary, STORY_MARK, type StoryInput } from "../../worker/ai/story";

const input: StoryInput = {
  previous: { chapterId: "ch", revision: 1, changes: [
    { id: "old", kind: "plant", ref: "来信者是谁", text: "谁写的信", edited: false },
    { id: "kept", kind: "plant", ref: "旧印", text: "旧印的缺口", edited: true },
    { id: "gone", kind: "plant", ref: "匿名信", text: "匿名信", edited: true, removed: true },
  ] },
  characterIds: ["person"], threadIds: ["earlier"],
};
const summary = "沈砚在夜雨中赴约。";
const json = { characters: [{ id: "person", text: "受了伤" }], planted: [{ id: "old", text: "无名信的作者" }], resolved: ["earlier"] };
const read = (data: object) => parseSummary(`${summary}\n${STORY_MARK}\n${JSON.stringify(data)}`, input);

describe("摘要里的故事变化", () => {
  test("标题、星号和全角冒号不进入前情，缺失标准分隔符时仍只取摘要", () => {
    for (const [title, mark] of [
      ["### 章节摘要", "## 【故事变化】"], ["**摘要：**", "**【故事变化】**："], ["【本章摘要】", "【故事变化】："],
    ]) {
      const parsed = parseSummary(`${title}\r\n${summary}\r\n${mark}\r\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\``, input);
      expect(parsed.summary).toBe(summary);
      expect(parsed.changes).toHaveLength(5);
    }
    expect(parseSummary(`${summary}\n**故事变化：**\n${JSON.stringify(json)}`, input)).toEqual({ summary });
    expect(parseSummary(JSON.stringify({ summary: "他看见了【故事变化】四字。", ...json }), input)).toEqual({ summary: "他看见了【故事变化】四字。" });
  });

  test("同一编号的两条描述互相冲突时只保留摘要，完全相同的描述可以合并", () => {
    for (const key of ["characters", "planted"] as const) {
      const item = json[key][0]!;
      expect(read({ ...json, [key]: [item, { ...item, text: "相反的描述" }] })).toEqual({ summary });
      expect(read({ ...json, [key]: [item, item] }).changes).toHaveLength(5);
    }
  });

  test("兼容代码围栏、改写的伏笔和老格式，保留作者修改和删除标记", () => {
    const raw = `【摘要】\n${summary}\n${STORY_MARK}\n\`\`\`json\n${JSON.stringify(json)}\n\`\`\``;
    const parsed = parseSummary(raw, input);
    expect(parsed.summary).toBe(summary);
    expect(parsed.changes).toHaveLength(5);
    expect(parsed.changes).toContainEqual({ ...input.previous.changes[0], text: "无名信的作者" });
    for (const planted of [["谁写的信", "旧印", "匿名信"], [{ id: "kept", text: "改措辞" }, { id: "gone", text: "删除后再提" }]]) {
      const changes = read({ ...json, planted }).changes!;
      expect(changes.filter((c) => c.kind === "plant" && c.edited)).toEqual(input.previous.changes.slice(1));
      expect(changes.some((c) => c.text === "改措辞" || c.text === "删除后再提")).toBe(false);
    }
  });

  test("整份回答是 JSON 或围栏时只取可读摘要，不把内部字段当成前情", () => {
    for (const raw of [
      JSON.stringify({ summary, ...json }), JSON.stringify({ ...json, 摘要: summary }),
      `\`\`\`JSON\n${JSON.stringify({ summary, changes: json })}\n\`\`\``,
      `【摘要】${summary}\n\`\`\`json\n{"broken"`, `${summary}${JSON.stringify(json)}`,
      `\`\`\`text\n${summary}\n\`\`\``,
    ]) expect(parseSummary(raw, input)).toEqual({ summary });
    for (const raw of ['{"summary":', '{"summary":[]}', '{"changes":{}}', '[]', `\`\`\`json\n${JSON.stringify(json)}\n\`\`\``]) {
      expect(parseSummary(raw, input)).toEqual({ summary: "" });
    }
    expect(parseSummary(`${summary}\n${STORY_MARK}\n${JSON.stringify(json)}`)).toEqual({ summary });
  });

  test("丢失分隔符、截断、编号越界或数据不完整时保留文字，不误清空旧记录", () => {
    for (const raw of [summary, `${summary}\n${JSON.stringify(json)}`, `${summary}\n${STORY_MARK}\n{"characters":`]) {
      expect(parseSummary(raw, input)).toEqual({ summary });
    }
    expect(parseSummary(JSON.stringify(json), input)).toEqual({ summary: "" });
    for (const patch of [
      { characters: [{ id: "elsewhere", text: "错误的人物" }] }, { resolved: ["old"] },
      { planted: [{ id: "earlier", text: "不能改上一章" }] }, { planted: ["文".repeat(501)] }, { characters: null },
    ]) expect(read({ ...json, ...patch })).toEqual({ summary });
  });
});
