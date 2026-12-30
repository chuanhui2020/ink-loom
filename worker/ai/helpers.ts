import type { ManifestItem, ModelCaps } from "../../shared/types";
import { ContextOverflow, itemTokens, promptLimits } from "./budget";
import { STORY_MARK, type StoryInput, type StoryRow } from "./story";
import type { ContextSource } from "./context";

/** 辅助动作的提示词。输出短、格式固定，不走正文那套模板 */
export type HelperPrompt = { system: string[]; user: string; words: number };

export function helperPrompt(
  action: "outline" | "check",
  source: ContextSource,
  input: { instruction?: string },
): HelperPrompt {
  switch (action) {
    case "outline":
      return {
        system: ["你帮中文小说作者把一句话的想法拆成一章的情节要点。"],
        user: `这一章叫《${source.chapterTitle}》。作者的想法是：\n${input.instruction?.trim() ?? ""}\n\n拆成 4 到 6 条要点，按发生的先后排列。每条一行，以“- ”开头，用一两句话写清楚谁做了什么、结果怎样。只写事件，不写怎么描写。不要加入会改变主线的新设定。只输出这几行。`,
        words: 500,
      };
    case "check":
      return {
        system: ["你在作者动笔前检查一章的写作计划，只找会让后文出错的硬伤。"],
        user: `这一章叫《${source.chapterTitle}》，要点是：\n${source.brief.points.map((p, i) => `${i + 1}. ${p}`).join("\n")}\n章末停在：${source.brief.ending || "（没写）"}${source.brief.extra.trim() ? `\n补充要求：${source.brief.extra.trim()}` : ""}\n\n对照设定、大纲、前情和之前的原文，找出：和已写内容矛盾的地方；用到了设定里没有的重要人物或事物；要点之间前后不通的地方。每个问题一行，以“- ”开头，说清楚哪里和哪里冲突。涉及前文时，标出证据所在的章节标题，引用能核实的原文。没有证据不要猜章节。不提写法上的建议。没有问题就只输出“没有发现问题”。`,
        words: 500,
      };
  }
}

function material(key: string, kind: ManifestItem["kind"], title: string, text: string): ManifestItem {
  return { key, kind, title, tokens: itemTokens(text), pinned: false, included: true };
}

function summaryLimits(caps: ModelCaps, budget: number, words: number, manifest: ManifestItem[]) {
  const required = manifest.reduce((n, m) => n + (m.included ? m.tokens : 0), 0);
  return { manifest, ...promptLimits(caps, words * 3 + (caps.thinking === "none" ? 500 : 16_000), required, budget) };
}

/** 卷摘要只读取本卷章摘要，不必再收集全书设定和故事变化。 */
export function volumeSummary(title: string, summaries: { id: string; title: string; summary: string }[], caps: ModelCaps, budget: number) {
  const system = ["你为长篇小说写分卷摘要。这份摘要会在写后面的卷时当作前情，所以要准确、具体。"];
  const intro = `下面是《${title}》各章的摘要：`;
  const ask = "用 300 到 600 字概括这一卷：主要事件的来龙去脉、人物处境和关系的变化、还没解开的伏笔。只输出摘要。";
  const lines = summaries.map((s) => `【${s.title}】${s.summary}`);
  const user = `${intro}\n\n${lines.join("\n")}\n\n${ask}`;
  const manifest = [
    material("template", "template", "卷摘要要求", [system[0], intro, ask].join("\n\n")),
    ...summaries.map((s, i) => material(`summary:${s.id}`, "summary", `章摘要：${s.title}`, lines[i]!)),
  ];
  return { user, system, ...summaryLimits(caps, budget, 600, manifest) };
}

/** 摘要放在最前面。即使模型截断或 JSON 不合格，仍然能保留普通摘要。 */
export function chapterSummary(source: ContextSource, text: string, previous: StoryRow, caps: ModelCaps) {
  const instruction = "你为长篇小说写章节摘要。这份摘要会在写后面的章节时当作前情，所以要准确、具体。";
  const body = `【${source.chapterTitle}】\n${text}`;
  const ask = "用 150 到 300 字概括这一章，依次写清：发生了什么；人物的处境、关系或所知的事有什么变化；埋下或揭开了什么伏笔；结尾停在哪里。用人物的名字，不用“主角”之类的代称。只写正文里有的事，不评论。";
  const budget = source.author.contextBudget;
  const people = source.bible.filter((e) => e.kind === "character" &&
    (e.pinned || source.brief.characters.includes(e.id) || [e.name, ...e.aliases].some((n) => n && text.includes(n))));
  const threads = source.story?.open ?? [];
  const existing = previous.changes.filter((c) => c.kind === "plant" && !c.removed);
  const story: StoryInput = { previous, characterIds: people.map((e) => e.id), threadIds: threads.map((t) => t.id) };
  const facts = [
    "以下清单只用来核对编号和旧状态，不要把它们当成本章发生的事。",
    "人物清单（编号、姓名、别名、之前的状态）",
    ...people.map((e) => [e.id, e.name, e.aliases.join("、"), source.story?.characters.get(e.id)?.text].join(" | ")),
    "还未收的伏笔（编号、埋下的章节、内容）",
    ...threads.map((t) => [t.id, t.chapterTitle, t.text].join(" | ")),
    "本章上次记录的伏笔（仅供复用编号，以本章正文为准）",
    ...existing.map((t) => [t.id, t.text].join(" | ")),
  ].join("\n");
  const extract = `${ask}
先写纯文字摘要，再另起一行写 ${STORY_MARK}，下一行输出 JSON，不加代码围栏。
{"characters":[{"id":"人物编号","text":"此刻仍然成立的完整状态"}],"planted":[{"id":"","text":"本章埋下的具体伏笔"}],"resolved":["收掉的伏笔编号"]}
只记本章明确改变的人物，沿用仍有效的伤病、位置、身份和所知。本章上次记录的伏笔仍存在时，planted 沿用它的 id，即使措辞变了也沿用。新伏笔的 id 留空。本章明确揭晓的前章伏笔才填入 resolved，线索有进展不算收掉。只用清单里对应的编号，不编造，每条不超过 150 字。没有变化就用空数组。`;
  const content = material("body", "written", `待概括原文：${source.chapterTitle}`, body);
  const references = material("story", "character", "人物和伏笔核对清单", facts);
  const template = (request: string) => material("template", "template", "章摘要要求", `${instruction}\n\n${request}`);
  try {
    const limits = summaryLimits(caps, budget, 900, [template(extract), references, content]);
    return { user: `${body}\n\n${extract}`, system: [instruction, facts], story, ...limits };
  } catch (error) {
    if (!(error instanceof ContextOverflow)) throw error;
    // 放不下提取要求或完整清单时，以摘要为先。
    const plain = `${ask}只输出摘要。`;
    const limits = summaryLimits(caps, budget, 300, [template(plain), { ...references, included: false, reason: "budget" }, content]);
    return { user: `${body}\n\n${plain}`, system: [instruction], story: undefined, ...limits };
  }
}
