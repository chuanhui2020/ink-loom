import { countWords, proseToPlain } from "../../shared/prose";
import { CONSTRAINTS, DEFAULT_TEMPLATES, fillTemplate } from "../../shared/templates";
import { costMicros, tokenTail } from "../../shared/tokens";
import {
  type Action, type AuthorSettings, type BibleEntry, type ChapterBrief, CONSTRAINT_KEYS, type ContextItem,
  type ContextPreview, type GenerateInput, type ManifestItem, type NovelSettings, PROSE_ACTIONS, type ProseAction,
} from "../../shared/types";
import { RESUME_ASK, segmentAsk, segmentWords, trimToSeam } from "../jobs/text";
import { itemTokens, promptLimits } from "./budget";
import { recallChapters, recallReserve } from "./recall";
import { helperPrompt } from "./helpers";
import type { storyAt } from "./story";
import type { ModelSnapshot } from "./types";

/** 组装一次生成要用到的全部材料。由 gather.ts 从数据库读出来 */
export type ContextSource = {
  settings: NovelSettings;
  author: AuthorSettings;
  chapterTitle: string;
  brief: ChapterBrief;
  volume: { title: string; outline: string };
  bible: BibleEntry[];
  story?: ReturnType<typeof storyAt>;
  /** 前面各卷，按顺序。chapters 是有摘要的章 */
  earlierVolumes: { id: string; title: string; summary: string; chapters: { id: string; title: string; summary: string }[] }[];
  /** 本卷里排在前面、有摘要的章，按顺序 */
  earlierChapters: { id: string; title: string; summary: string }[];
  /** 可供检查回查的前章目录，不包含正文。 */
  written?: { id: string; volumeId: string; title: string; version: number }[];
  /** 写了正文的最近几章，从远到近 */
  recent: { id: string; title: string; body: string }[];
};

export type Assembled = ContextPreview & {
  system: string[];
  user: string;
  maxOutput: number;
  priorLength?: number;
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
  const cut = text.slice(-max).replace(/^[\uDC00-\uDFFF]/, "");
  const at = cut.indexOf("\n");
  return at >= 0 && at < max / 2 ? cut.slice(at + 1).trimStart() : cut;
}
const head = (text: string, max: number) => (text.length <= max ? text : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, ""));

/** 匹配最近的可见文字。带格式的截断段要从头解析，以免把收尾的星号误当作人名的一部分。 */
function sceneTail(body: string) {
  const text = body.trimEnd();
  for (let width = 3000; ; width *= 2) {
    let start = Math.max(0, text.length - width);
    if (start && /[\\*]/.test(text.slice(start))) start = text.lastIndexOf("\n", start - 1) + 1;
    const plain = proseToPlain(text.slice(start));
    if (!start || plain.length >= 1500) return plain.slice(-1500);
  }
}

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

type Draft = Pick<ContextItem, "key" | "kind" | "title" | "text" | "optional"> & {
  rank: number; pinned?: boolean; matched?: boolean;
};

type Candidate = { item: ContextItem; rank: number };
type Reserve = {
  /** 逐段写时，后面的要求可能比第一段长。 */
  extra: number;
  /** 需要在输入里放下已写内容的上限。 */
  history: number;
  recall: boolean;
};

function endingOf(item: ContextItem): ContextItem | undefined {
  const at = item.text.indexOf("\n");
  const body = item.text.slice(at + 1);
  if (body.length <= PREVIOUS_TAIL) return;
  const text = `${item.text.slice(0, at)}（只摘了结尾部分）\n${tail(body, PREVIOUS_TAIL)}`;
  return { ...item, partial: true, title: `${item.title}（结尾部分）`, text, tokens: itemTokens(text) };
}

/** 先分配必需项、钉住的材料和各章摘要，再从近到远升级。发送顺序仍由 drafts 决定。 */
function select(drafts: Draft[], input: GenerateInput, model: ModelSnapshot, output: number, budget: number, reserve: Reserve, latest?: string) {
  // 人物现状和对应设定共用同一开关、一起计算预算，避免只带上已过时的设定。
  const parent = (key: string) => key.replace(/^character:/, "bible:");
  const pins = new Set(input.pins?.map(parent));
  const excludes = new Set(input.excludes?.map(parent));
  const candidates = drafts.map(({ rank, matched, pinned: always, ...draft }): Candidate => {
    const pinned = !!always || pins.has(parent(draft.key));
    const reason = draft.optional && excludes.has(parent(draft.key)) ? "excluded" : !pinned && matched === false ? "unmatched" : undefined;
    return { rank, item: { ...draft, tokens: itemTokens(draft.text), pinned, pinnedInBible: always || undefined, included: !draft.optional, reason } };
  });
  const items = candidates.map((c) => c.item);
  const byKey = new Map(items.map((i) => [i.key, i]));
  let used = items.reduce((sum, i) => sum + (i.included ? i.tokens : 0), 0);
  const minimum = Math.min(6, reserve.history);
  const limits = promptLimits(model.caps, output, used + reserve.extra + minimum, budget);
  const room = limits.budgetTokens - used - reserve.extra;
  // 逐段写和断点续写一定要带已写内容。一次写完也可能补写，留少量余地。
  const history = reserve.history
    ? Math.min(room, reserve.history, Math.max(minimum, Math.floor(limits.budgetTokens / 5)))
    : isProse(input.action) ? Math.min(240, Math.floor(room / 3)) : 0;
  const limit = limits.budgetTokens - reserve.extra - history;
  const fits = (tokens: number) => used + tokens <= limit;
  const include = (item: ContextItem) => {
    item.included = true;
    item.reason = undefined;
    used += item.tokens;
  };
  const summaryOf = (item: ContextItem) => byKey.get(item.key.replace(/^previous:/, "summary:"));
  const originals = items.filter((i) => i.kind === "previous" && !i.reason).reverse();
  const nearest = originals.find((i) => i.key === `previous:${latest}`);
  const ending = nearest && endingOf(nearest);
  const base = candidates.filter(({ item }) =>
    item.optional && !item.reason && item.kind !== "character" && (item.kind !== "previous" || item.pinned));
  // 上一章还没摘要，先给结尾占位。升级时再用完整原文替换这段。
  if (nearest && !nearest.pinned && (!summaryOf(nearest) || summaryOf(nearest)?.reason)) {
    base.push({ rank: 20, item: ending ?? nearest });
  }
  base.sort((a, b) => Number(b.item.pinned) - Number(a.item.pinned) || a.rank - b.rank);
  const takeBase = (item: ContextItem) => {
    const state = item.kind === "bible" && byKey.get(item.key.replace(/^bible:/, "character:"));
    if (state) {
      if (fits(item.tokens + state.tokens)) {
        include(item);
        include(state);
      } else item.reason = state.reason = "budget";
      return;
    }
    if (item === nearest && item.pinned && !fits(item.tokens) && ending && fits(ending.tokens)) Object.assign(item, ending);
    if (!fits(item.tokens)) {
      item.reason = "budget";
      return;
    }
    include(item);
    if (item.kind === "previous") {
      const summary = summaryOf(item);
      if (summary && !summary.reason) summary.reason = "replaced";
    }
  };
  for (const { item } of base) if (!item.reason) takeBase(item);

  // 只从原文升级的余量中给检查预留摘录，不挤掉已选的设定、伏笔和摘要。
  const upgradeLimit = limit - (reserve.recall ? recallReserve(limit - used) : 0);
  let full = true;
  for (const item of originals) {
    if (item.pinned || item.included) continue;
    const summary = summaryOf(item);
    if (summary?.included && summary.pinned) {
      item.reason = "replaced";
      continue;
    }
    const reserved = item === nearest && ending?.included ? ending : summary?.included ? summary : undefined;
    const available = upgradeLimit - used + (reserved?.tokens ?? 0);
    // 一旦较近的章放不下，保留更早的章摘要，不能因远处某章更短就越过近章。
    if (item.tokens > available) full = false;
    if (!full) {
      if (item !== nearest || !ending || ending.tokens > available) {
        item.reason = "budget";
        continue;
      }
      Object.assign(item, ending);
    }
    used -= reserved?.tokens ?? 0;
    if (summary && summary.reason !== "excluded") {
      summary.included = false;
      // 钉住的长摘要没放下，换成较短的原文也要保留提醒。
      if (!summary.pinned) summary.reason = "replaced";
    }
    include(item);
    // 转场等短章可能比摘要还短。腾出的额度先补给落选材料，再升级更远的原文。
    // 钉住的条目在分配摘要之前就已尝试过，当时可用的额度只会更多。
    if (reserved && reserved.tokens > item.tokens) {
      for (const { item: skipped } of base) {
        if (skipped.reason === "budget" && !skipped.pinned && skipped.kind !== "previous") takeBase(skipped);
      }
    }
  }
  return { items, inputTokens: used, ...limits };
}

/**
 * 组装上下文。面板预览和实际发送都走这一个函数，所以看到的就是发出去的。
 * 发送顺序按稳定程度排，前缀不变才能命中各家的提示词缓存；取舍顺序按 rank 排，预算不够时先丢 rank 大的。
 */
export function assemble(source: ContextSource, input: GenerateInput, model: ModelSnapshot, prior = ""): Assembled {
  const { action } = input;
  if (action === "summarize" || action === "summarizeVolume") throw new Error("摘要只读待概括的内容");
  const { settings, brief } = source;
  const recent = source.recent.filter((c) => c.body.trim()).slice(-source.author.recentChapters);
  const latest = recent.at(-1);
  const helper = isProse(action) ? null : helperPrompt(action, source, input);
  const targetWords = targetWordsFor(action, input, source);
  const points = brief.points.map((p) => p.trim()).filter(Boolean);

  const before = !isProse(action) || action === "chapter" ? "" : tail(input.before ?? "", BEFORE_TAIL[action]);
  const after = !isProse(action) || action === "chapter" ? "" : head(input.after ?? "", AFTER_HEAD);
  const selectedPeople = new Set(brief.characters);
  const cast = source.bible.filter((e) => e.kind === "character" && selectedPeople.has(e.id));
  const segmented = action === "chapter" && input.mode === "segmented" && !prior;
  const perPoint = targetWords && points.length
    ? segmented ? segmentWords(targetWords, points.length) : Math.round(targetWords / points.length / 50) * 50
    : 0;
  const user = !isProse(action) ? helper!.user : fillTemplate(source.author.templates[action]?.trim() || DEFAULT_TEMPLATES[action], {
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

  const lastScene = latest && (action === "chapter" || helper) ? sceneTail(latest.body) : "";
  // 匹配时按编辑器里看到的文字查找，发给模型的原段落仍保留强调格式。
  const nearby = [before, input.selection, after].map((text) => text && /[\\*]/.test(text) ? proseToPlain(text) : text);
  const scene = [points.join("\n"), brief.ending, brief.extra, input.instruction, ...nearby, lastScene].join("\n");
  const drafts: Draft[] = [
    { key: "template", kind: "template", title: helper ? "整理要求" : "写作模板与文风", text: helper?.system[0] ?? templateText(settings), optional: false, rank: 0 },
  ];
  if (!helper && settings.styleSample.trim()) {
    drafts.push({ key: "sample", kind: "template", title: "文风样本", text: `【文风样本】模仿它的句式、节奏和用词，不要照抄内容。\n${settings.styleSample.trim()}`, optional: true, rank: 25 });
  }
  const KIND = { character: "人物", place: "地点", world: "世界观" } as const;
  const entries = source.bible.filter((e) => e.content.trim() || (e.kind === "character" && source.story?.characters.has(e.id)));
  // 钉住的条目每章都在，排前面，前缀更稳定
  for (const e of [...entries.filter((x) => x.pinned), ...entries.filter((x) => !x.pinned)]) {
    const matched = (e.kind === "character" && selectedPeople.has(e.id)) || mentions(e, scene);
    drafts.push({
      key: `bible:${e.id}`, kind: "bible", title: `${KIND[e.kind]}：${e.name}`, optional: true, rank: 10,
      text: `【${KIND[e.kind]}：${e.name}${e.aliases.length ? `（又称${e.aliases.join("、")}）` : ""}】\n${e.content.trim()}`,
      pinned: e.pinned, matched,
    });
    const current = e.kind === "character" && source.story?.characters.get(e.id);
    if (current) {
      drafts.push({
        key: `character:${e.id}`, kind: "character", title: `人物现状：${e.name}`, optional: true, rank: 11, pinned: e.pinned, matched,
        text: `【人物现状：${e.name}（截至《${current.chapterTitle}》）】\n${current.text}`,
      });
    }
  }
  if (source.story?.open.length) {
    drafts.push({
      key: "threads", kind: "threads", title: `未收的伏笔（${source.story.open.length} 条）`, optional: true, rank: 15,
      text: "【未收的伏笔】仅供核对，不必在本章揭开。\n" + source.story.open.map((t) => `- 《${t.chapterTitle}》${t.text}`).join("\n"),
    });
  }
  if (settings.outline.trim()) drafts.push({ key: "outline:novel", kind: "outline", title: "全书大纲", text: `【全书大纲】供你把握方向，不要提前写到后面的情节。\n${settings.outline.trim()}`, optional: true, rank: 24 });
  if (source.volume.outline.trim()) drafts.push({ key: "outline:volume", kind: "outline", title: `本卷大纲：${source.volume.title}`, text: `【本卷大纲：${source.volume.title}】\n${source.volume.outline.trim()}`, optional: true, rank: 23 });

  earlierSummaries(source).forEach(({ of, id, title, summary }, i, all) => {
    const volume = of === "volume";
    drafts.push({
      key: `${volume ? "volume" : "summary"}:${id}`, kind: "summary", title: `${volume ? "卷" : "章"}摘要：${title}`, text: `【${volume ? "卷" : "章"}摘要：${title}】${summary}`, optional: true,
      // 保留卷摘要的优先级。同类摘要离本章越近越优先，发送时仍按目录顺序。
      rank: (volume ? 30 : 40 + all.length) + (all.length - i),
    });
  });

  for (const c of recent) {
    const title = `${c === latest ? "上一章" : "前章"}原文：${c.title}`;
    // 截取结尾、回查去重和按需预览都以首个换行为界。粘贴来的章名可能自带换行。
    const header = `【${title.replace(/[\r\n]+/g, " ")}】`;
    drafts.push({ key: `previous:${c.id}`, kind: "previous", title, text: `${header}\n${c.body.trim()}`, optional: true, rank: 20 });
  }
  drafts.push({
    key: "request", kind: helper || action === "chapter" ? "brief" : "written",
    title: action === "outline" ? "展开要点" : action === "check" ? "检查要点" : action === "chapter" ? "本章生成单" : "正文与要求",
    text: user, optional: false, rank: 0,
  });

  // 第一段的要求属于首轮清单。随后各段的要求长短不同，还要给已写段落留位置。
  const reserve: Reserve = {
    extra: 0, history: 0,
    recall: action === "check" && recallChapters(source, input, recent.map((c) => c.id)).length > 0,
  };
  const written = trimToSeam(prior).trim();
  const asks = segmented ? points.map((_, i) => segmentAsk(points, targetWords, i)) : [];
  if (written) {
    drafts.push({ key: "resume", kind: "brief", title: "断点续写要求", text: RESUME_ASK, optional: false, rank: 0 });
    reserve.history = Math.min(2000, itemTokens(written));
  } else if (asks.length) {
    drafts.push({ key: "segment", kind: "brief", title: "第一段要求", text: asks[0]!, optional: false, rank: 0 });
    if (asks.length > 1) {
      reserve.extra = Math.max(...asks.map(itemTokens)) - itemTokens(asks[0]!);
      reserve.history = 2000;
    }
  }
  const words = asks.length ? perPoint : helper?.words ?? targetWords ?? countWords(input.selection ?? "");
  const output = helper ? helper.words * 3 + (model.caps.thinking === "none" ? 500 : 16_000) : outputCap(model, words + (targetWords ? 0 : 200));
  const selected = select(drafts, input, model, output, source.author.contextBudget, reserve, latest?.id);
  let priorLength: number | undefined;
  if (written) {
    const text = tokenTail(written, selected.budgetTokens - selected.inputTokens - 1);
    priorLength = text.length;
    const title = text === written ? "断点前已写内容" : "断点前已写内容（结尾部分）";
    selected.items.push({ key: "prior", kind: "written", title, text, tokens: itemTokens(text), optional: false, included: true, pinned: false });
    selected.inputTokens += itemTokens(text);
  }
  const take = (...kinds: ContextItem["kind"][]) => selected.items.filter((i) => i.included && kinds.includes(i.kind)).map((i) => i.text).join("\n\n");
  const system = [take("template"), take("bible", "character", "threads", "outline", "summary"), take("previous")].filter(Boolean);
  // 每一段重发固定前缀、当段要求和能放下的已写正文。长输入分档计价也要逐轮算。
  const roundCost = (input: number, tokens: number) => costMicros({ input, output: tokens, cacheRead: 0, cacheWrite: 0 }, model.price);
  const outputTokens = Math.ceil(words * 1.3);
  let estimatedCostMicros = roundCost(selected.inputTokens, outputTokens);
  let totalInput = selected.inputTokens;
  for (let i = 1; i < asks.length; i++) {
    const fixed = selected.inputTokens - itemTokens(asks[0]!) + itemTokens(asks[i]!);
    const roundInput = Math.min(selected.budgetTokens, fixed + i * (outputTokens + 1));
    totalInput += roundInput;
    estimatedCostMicros += roundCost(roundInput, outputTokens);
  }
  return {
    ...selected, outputTokens: outputTokens * Math.max(1, asks.length), estimatedCostMicros,
    segments: asks.length > 1 ? { calls: asks.length, inputTokens: totalInput } : undefined,
    system, user, targetWords, points, priorLength,
  };
}

export function manifestOf(items: ContextItem[]): ManifestItem[] {
  return items.filter((i) => i.included || i.reason === "budget" || i.reason === "limit")
    .map(({ key, kind, title, tokens, included, reason, pinned }) => ({ key, kind, title, tokens, included, reason, pinned }));
}
