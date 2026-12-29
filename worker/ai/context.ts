import { countWords } from "../../shared/prose";
import { CONSTRAINTS, DEFAULT_TEMPLATES, fillTemplate } from "../../shared/templates";
import { costMicros, estimateTokens } from "../../shared/tokens";
import {
  type Action, type AuthorSettings, type BibleEntry, type ChapterBrief, CONSTRAINT_KEYS, type ContextItem, type ContextItemKind,
  type ContextPreview, type GenerateInput, type NovelSettings, PROSE_ACTIONS, type ProseAction,
} from "../../shared/types";
import type { ModelSnapshot } from "./types";

/** 组装一次生成要用到的全部材料。由 gather.ts 从数据库读出来 */
export type ContextSource = {
  settings: NovelSettings;
  author: AuthorSettings;
  chapterTitle: string;
  brief: ChapterBrief;
  volume: { title: string; outline: string };
  bible: BibleEntry[];
  /** 前面各卷，按顺序。chapters 是有摘要的章 */
  earlierVolumes: { id: string; title: string; summary: string; chapters: { id: string; title: string; summary: string }[] }[];
  /** 本卷里排在前面、有摘要的章，按顺序 */
  earlierChapters: { id: string; title: string; summary: string }[];
  previous: { id: string; title: string; body: string } | null;
};

export type Assembled = ContextPreview & {
  system: string[];
  user: string;
  maxOutput: number;
  /** 目标字数，用来判断写得够不够 */
  targetWords: number | null;
  points: string[];
};

const PREVIOUS_TAIL = 3000;
const BEFORE_TAIL: Record<Exclude<ProseAction, "chapter">, number> = { continue: 8000, rewrite: 1500, polish: 1000, expand: 1500, condense: 1000 };
const AFTER_HEAD = 600;

export const isProse = (action: Action): action is ProseAction => (PROSE_ACTIONS as readonly string[]).includes(action);

/** 取末尾一段，尽量从段落开头截 */
export function tail(text: string, max: number): string {
  if (text.length <= max) return text;
  const cut = text.slice(-max);
  const at = cut.indexOf("\n");
  return at >= 0 && at < max / 2 ? cut.slice(at + 1).trimStart() : cut;
}
const head = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max));

function templateText(settings: NovelSettings): string {
  const rules = CONSTRAINT_KEYS.filter((k) => !settings.disabledConstraints.includes(k)).map((k) => `- ${CONSTRAINTS[k].text}`);
  return [
    "你在和一位中文小说作者合作。故事由作者决定，你负责把它写成好看的正文。",
    rules.join("\n"),
    "格式：一行一段，段落之间空一行，段首不要空格。切换场景时用单独一行 --- 隔开。",
    settings.pov === "first" ? "人称：第一人称。" : settings.pov === "third" ? "人称：第三人称。" : "",
    settings.style.trim() && `文风：${settings.style.trim()}`,
    settings.taboo.trim() && `绝对不要出现：${settings.taboo.trim()}`,
    settings.customRequirements.trim(),
  ].filter(Boolean).join("\n\n");
}

type Past = { of: "volume" | "chapter"; id: string; title: string; summary: string };

/** 前面的事：远处用卷摘要，没写卷摘要就退回到各章摘要；本卷用章摘要。按先后排 */
export function earlierSummaries(source: Pick<ContextSource, "earlierVolumes" | "earlierChapters">): Past[] {
  const past = (of: Past["of"], x: { id: string; title: string; summary: string }): Past => ({ of, id: x.id, title: x.title, summary: x.summary.trim() });
  return [
    ...source.earlierVolumes.flatMap((v) => (v.summary.trim() ? [past("volume", v)] : v.chapters.map((c) => past("chapter", c)))),
    ...source.earlierChapters.map((c) => past("chapter", c)),
  ];
}

const mentions = (entry: BibleEntry, text: string) => [entry.name, ...entry.aliases].some((n) => n.trim() && text.includes(n.trim()));

export function targetWordsFor(action: Action, input: GenerateInput, source: Pick<ContextSource, "brief" | "settings">): number | null {
  const selected = countWords(input.selection ?? "");
  const round = (n: number) => Math.max(50, Math.round(n / 50) * 50);
  switch (action) {
    case "chapter": return source.brief.targetWords ?? source.settings.defaultWords;
    case "continue": return input.words ?? 600;
    case "expand": return round(selected * 1.8);
    case "condense": return round(selected * 0.6);
    default: return null;
  }
}

/** 单次调用的输出上限。思考也算在里面，所以要留得很宽 */
function outputCap(model: ModelSnapshot, words: number): number {
  const thinking = model.caps.thinking !== "none" && model.params.thinking !== false;
  const deep = model.params.effort === "xhigh" || model.params.effort === "max";
  return Math.min(model.caps.maxOutput, words * 2 + (thinking ? (deep ? 64_000 : 32_000) : 2_000));
}

type Draft = Omit<ContextItem, "tokens" | "included" | "pinned"> & { rank: number; pinned?: boolean; matched?: boolean; short?: string };

/**
 * 组装上下文。面板预览和实际发送都走这一个函数，所以看到的就是发出去的。
 * 发送顺序按稳定程度排，前缀不变才能命中各家的提示词缓存；取舍顺序按 rank 排，预算不够时先丢 rank 大的。
 */
export function assemble(source: ContextSource, input: GenerateInput, model: ModelSnapshot): Assembled {
  if (!isProse(input.action)) throw new Error(`不是正文动作：${input.action}`);
  const action = input.action;
  const { settings, brief } = source;
  const pins = new Set(input.pins);
  const excludes = new Set(input.excludes);
  const targetWords = targetWordsFor(action, input, source);
  const points = brief.points.map((p) => p.trim()).filter(Boolean);

  const before = action === "chapter" ? "" : tail(input.before ?? "", BEFORE_TAIL[action]);
  const after = action === "chapter" ? "" : head(input.after ?? "", AFTER_HEAD);
  const cast = source.bible.filter((e) => brief.characters.includes(e.id));
  const perPoint = targetWords && points.length ? Math.round(targetWords / points.length / 50) * 50 : 0;
  const user = fillTemplate(source.author.templates[action]?.trim() || DEFAULT_TEMPLATES[action], {
    章名: source.chapterTitle,
    要点: points.map((p, i) => `${i + 1}. ${p}${action === "chapter" && perPoint ? `（约 ${perPoint} 字）` : ""}`).join("\n"),
    人物: cast.map((e) => e.name).join("、"),
    章末: brief.ending,
    字数: targetWords ? String(targetWords) : "",
    要求: [action === "chapter" ? brief.extra : "", input.instruction ?? ""].filter((t) => t.trim()).join("\n"),
    前文: before,
    选中: input.selection ?? "",
    后文: after,
  });

  const scene = [points.join("\n"), brief.ending, brief.extra, input.instruction, before, input.selection, after].join("\n");
  const drafts: Draft[] = [
    { key: "template", kind: "template", title: "写作模板与文风", text: templateText(settings), optional: false, rank: 0 },
  ];
  if (settings.styleSample.trim()) {
    drafts.push({ key: "sample", kind: "template", title: "文风样本", text: `【文风样本】模仿它的句式、节奏和用词，不要照抄内容。\n${settings.styleSample.trim()}`, optional: true, rank: 25 });
  }
  const KIND = { character: "人物", place: "地点", world: "世界观" } as const;
  const entries = source.bible.filter((e) => e.content.trim());
  // 钉住的条目每章都在，排前面，前缀更稳定
  for (const e of [...entries.filter((x) => x.pinned), ...entries.filter((x) => !x.pinned)]) {
    drafts.push({
      key: `bible:${e.id}`, kind: "bible", title: `${KIND[e.kind]}：${e.name}`, optional: true, rank: 10,
      text: `【${KIND[e.kind]}：${e.name}${e.aliases.length ? `（又称${e.aliases.join("、")}）` : ""}】\n${e.content.trim()}`,
      pinned: e.pinned, matched: brief.characters.includes(e.id) || mentions(e, scene),
    });
  }
  if (settings.outline.trim()) drafts.push({ key: "outline:novel", kind: "outline", title: "全书大纲", text: `【全书大纲】供你把握方向，不要提前写到后面的情节。\n${settings.outline.trim()}`, optional: true, rank: 24 });
  if (source.volume.outline.trim()) drafts.push({ key: "outline:volume", kind: "outline", title: `本卷大纲：${source.volume.title}`, text: `【本卷大纲：${source.volume.title}】\n${source.volume.outline.trim()}`, optional: true, rank: 23 });

  earlierSummaries(source).forEach(({ of, id, title, summary }, i, all) => {
    const volume = of === "volume";
    drafts.push({
      key: `${volume ? "volume" : "summary"}:${id}`, kind: "summary", title: `${volume ? "卷" : "章"}摘要：${title}`, text: `【${title}】${summary}`, optional: true,
      // 越近的章越重要
      rank: volume ? 30 : 40 + (all.length - i),
    });
  });

  if (source.previous?.body.trim()) {
    const { id, title, body } = source.previous;
    const lead = `【上一章原文：${title}】`;
    drafts.push({ key: `previous:${id}`, kind: "previous", title: `上一章原文：${title}`, text: `${lead}\n${body.trim()}`, short: `${lead}（只摘了结尾部分）\n${tail(body.trim(), PREVIOUS_TAIL)}`, optional: true, rank: 20 });
  }
  const userKind: ContextItemKind = action === "chapter" ? "brief" : "written";
  drafts.push({ key: "request", kind: userKind, title: action === "chapter" ? "本章生成单" : "正文与要求", text: user, optional: false, rank: 0 });

  const maxOutput = outputCap(model, targetWords ?? countWords(input.selection ?? "") + 200);
  const room = Math.max(4000, model.caps.contextWindow - maxOutput - 2000);
  const budgetTokens = Math.min(source.author.contextBudget, room);

  const items = drafts.map((d): ContextItem & { rank: number; short?: string } => {
    const { matched, short, rank, pinned: always, ...rest } = d;
    const pinned = !!always || pins.has(d.key);
    const excluded = d.optional && excludes.has(d.key);
    const unmatched = d.kind === "bible" && !pinned && !matched;
    return {
      ...rest, rank, short, pinned, tokens: estimateTokens(d.text),
      included: !excluded && !unmatched, ...(excluded ? { reason: "excluded" as const } : unmatched ? { reason: "unmatched" as const } : {}),
    };
  });

  let used = items.filter((i) => !i.optional).reduce((sum, i) => sum + i.tokens, 0);
  const contenders = items.filter((i) => i.optional && i.included).sort((a, b) => Number(b.pinned) - Number(a.pinned) || a.rank - b.rank);
  for (const item of contenders) {
    if (used + item.tokens > budgetTokens && item.short) {
      item.text = item.short;
      item.title += "（结尾部分）";
      item.tokens = estimateTokens(item.text);
    }
    if (used + item.tokens > budgetTokens) {
      item.included = false;
      item.reason = "budget";
    } else {
      used += item.tokens;
    }
  }

  const take = (...kinds: ContextItemKind[]) => items.filter((i) => i.included && kinds.includes(i.kind)).map((i) => i.text);
  const story = take("bible", "outline");
  const past = take("summary");
  const system = [
    take("template").join("\n\n"),
    [...story, past.length ? `【前情】\n${past.join("\n")}` : ""].filter(Boolean).join("\n\n"),
    take("previous").join("\n\n"),
  ].filter(Boolean);

  const outputTokens = Math.ceil((targetWords ?? countWords(input.selection ?? "")) * 1.3);
  return {
    items: items.map(({ rank: _rank, short: _short, ...item }) => item),
    inputTokens: used,
    budgetTokens,
    outputTokens,
    estimatedCostMicros: costMicros({ input: used, output: outputTokens, cacheRead: 0, cacheWrite: 0 }, model.price),
    system,
    user,
    maxOutput,
    targetWords,
    points,
  };
}
