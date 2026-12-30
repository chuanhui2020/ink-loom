import { plainLineAt, proseToPlain } from "../../shared/prose";
import { costMicros } from "../../shared/tokens";
import type { ContextItem, GenerateInput } from "../../shared/types";
import { itemTokens } from "./budget";
import type { Assembled, ContextSource } from "./context";
import type { ModelSnapshot } from "./types";

const MAX_TERMS = 8;
const MAX_NAMES = 64;
const PER_TERM = 3;
const MAX_PASSAGES = 12;
const MAX_CHARS = 380;
const MAX_TOKENS = 4000;

type Chapter = { id: string; title: string; sentTail?: number };
export type Recall = {
  chapters: (Chapter & { version: number })[];
  names: string[];
  system: string;
  user: string;
  keywordTokens: number;
  maxTokens: number;
  maxOutput: number;
};

/** 作者排除的章节和卷不参与回查，已经带了完整原文的章也不重复查。 */
export function recallChapters(source: ContextSource, input: GenerateInput, full: string[]) {
  const skip = new Set(input.excludes);
  for (const id of full) skip.add(`previous:${id}`);
  return (source.written ?? []).filter((c) =>
    !skip.has(`previous:${c.id}`) && !skip.has(`summary:${c.id}`) && !skip.has(`volume:${c.volumeId}`));
}

export const recallReserve = (room: number) => Math.min(MAX_TOKENS, Math.floor(room / 5));

/** 预览时只确定可查的范围和限额，不调用模型，也不扫描全书。 */
export function planRecall(source: ContextSource, ctx: Assembled, input: GenerateInput): Recall | undefined {
  if (input.action !== "check") return;
  const maxTokens = Math.min(MAX_TOKENS, ctx.budgetTokens - ctx.inputTokens);
  if (maxTokens < 80) return;
  const skip = new Set(input.excludes);
  const full = ctx.items.filter((i) => i.kind === "previous" && i.included && !i.partial).map((i) => i.key.slice("previous:".length));
  // 若只带了上一章结尾，记录实际截取的长度。它可能已按段落收窄，不能假定总是 3000 字。
  const partial = ctx.items.find((i) => i.kind === "previous" && i.included && i.partial);
  const chapters = recallChapters(source, input, full).map(({ id, title, version }) => ({
    id, title, version,
    sentTail: partial?.key === `previous:${id}` ? partial.text.length - partial.text.indexOf("\n") - 1 : undefined,
  })).reverse();
  if (!chapters.length) return;

  const { points, ending, characters, extra } = source.brief;
  const scene = [...points, ending, extra].join("\n");
  const cast = source.bible.filter((e) => e.kind === "character" && !skip.has(`bible:${e.id}`)
    && (characters.includes(e.id) || [e.name, ...e.aliases].some((n) => n && scene.includes(n))));
  const names = [...new Set([...cast.map((e) => e.name), ...cast.flatMap((e) => e.aliases)])].slice(0, MAX_NAMES);
  const system = "从小说要点中提取需要回查的原文关键词。只提取，不回答问题。";
  const user = `${scene}\n\n选出最多 ${MAX_TERMS} 个方便逐字查找的短词，如道具名、地名、人名、事件名。优先能核实细节的专名。每行一个词，不加解释。`;
  const keywordTokens = itemTokens(system) + itemTokens(user);
  if (keywordTokens > ctx.budgetTokens) return;
  return { chapters, names, system, user, keywordTokens, maxTokens, maxOutput: Math.min(ctx.maxOutput, 1500) };
}

export function recallEstimate(plan: Recall, ctx: Assembled, model: ModelSnapshot) {
  const cost = (input: number, output: number) => costMicros({ input, output, cacheRead: 0, cacheWrite: 0 }, model.price);
  return {
    keywordTokens: plan.keywordTokens, maxTokens: plan.maxTokens,
    estimatedCostMicros: cost(plan.keywordTokens, 120) + cost(ctx.inputTokens + plan.maxTokens, ctx.outputTokens),
  };
}

/** 只做字面匹配，检索词作为参数绑定。 */
export function termsFrom(raw: string, names: string[]) {
  const terms = raw.slice(0, 2048).split(/[\n,，、;；]+/)
    .map((s) => s.trim().replace(/^(?:[-*•·]|\d+[.、)）])\s*/, "").replace(/^["“\[]+|["”\]]+$/g, "").trim())
    .filter((s) => s.length >= 2 && s.length <= 32 && !/^(?:无|没有|无关键词|没有关键词)$/.test(s));
  return [...new Set([...new Set(terms)].slice(0, MAX_TERMS).concat(names.slice(0, MAX_NAMES)))];
}

const paragraphs = (body: string) => body.split(/\r\n?|\n/).filter((line) => line.trim());
const visible = (text: string) => /[\\*]/.test(text) ? proseToPlain(text) : text;

/** 从近到远扫描。分词分别限量，轮流取一段，避免常见人名占满预算。 */
export function passageCollector(terms: string[], maxTokens = MAX_TOKENS) {
  const buckets = terms.map(() => [] as ContextItem[]);
  const full = () => buckets.every((b) => b.length >= PER_TERM);
  const remaining = () => terms.filter((_, i) => buckets[i]!.length < PER_TERM);
  function scan(chapter: Chapter, body: string) {
    const header = `【回查原文：《${chapter.title}》】\n`;
    // 小窗口下先按本次额度收窄摘录，给两侧省略号留位置，避免长段命中了却一条也发不出去。
    const room = Math.floor((maxTokens - itemTokens(header)) / 1.3) - 2;
    const lines = paragraphs(body);
    const tail = chapter.sentTail ? paragraphs(body.trimEnd().slice(-chapter.sentTail)) : [];
    const last = lines.length - Math.max(1, tail.length);
    for (let i = last; i >= 0 && !full(); i--) {
      // 整段已发的直接跳过。截在段落中间时仍检查前半段，包括横跨截点的关键词。
      const raw = lines[i]!.trim();
      const sent = i === last ? tail[0]?.trimEnd().length ?? 0 : 0;
      if (sent >= raw.length) continue;
      const cut = sent ? plainLineAt(raw, raw.length - sent) : undefined;
      const line = cut?.text ?? visible(raw);
      const boundary = cut?.boundary ?? line.length;
      if (!boundary) continue;
      const ranges: { start: number; end: number; item: ContextItem }[] = [];
      for (const [index, term] of terms.entries()) {
        const hits = buckets[index]!;
        if (hits.length >= PER_TERM) continue;
        const at = line.indexOf(term);
        if (at < 0 || at >= boundary) continue;
        // 同一段中相邻的关键词只摘一次，长段落两端的不同证据则分开保留。
        const same = ranges.find((r) => r.start <= at && r.end >= at + term.length);
        if (same) {
          hits.push(same.item);
          continue;
        }
        const width = Math.min(MAX_CHARS, Math.max(term.length + 16, room));
        const before = Math.min(140, Math.floor((width - term.length) / 2));
        let start = Math.max(0, Math.min(at - before, line.length - width));
        if (/[\uDC00-\uDFFF]/.test(line.charAt(start))) start++;
        let end = Math.min(line.length, start + width);
        if (/[\uD800-\uDBFF]/.test(line.charAt(end - 1))) end--;
        const excerpt = (start ? "…" : "") + line.slice(start, end) + (end < line.length ? "…" : "");
        const text = header + excerpt;
        const item: ContextItem = {
          key: `passage:${chapter.id}:${i}:${start}`, kind: "passage", title: `《${chapter.title}》· 第 ${i + 1} 段${start || end < line.length ? "（节选）" : ""}`,
          text, tokens: itemTokens(text), optional: false, included: true, pinned: false,
        };
        ranges.push({ start, end, item });
        hits.push(item);
      }
    }
  }
  function select(budget = maxTokens) {
    const picked = new Map<string, ContextItem>();
    let left = Math.min(MAX_TOKENS, maxTokens, budget);
    let count = 0;
    for (let i = 0; i < PER_TERM; i++) {
      for (const bucket of buckets) {
        const item = bucket[i];
        if (!item || picked.has(item.key)) continue;
        if (count >= MAX_PASSAGES || item.tokens > left) {
          picked.set(item.key, { ...item, included: false, reason: count >= MAX_PASSAGES ? "limit" : "budget" });
          continue;
        }
        picked.set(item.key, item);
        left -= item.tokens;
        count++;
      }
    }
    return [...picked.values()];
  }
  return { scan, full, remaining, select };
}
