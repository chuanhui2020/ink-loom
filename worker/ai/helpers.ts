import type { HelperAction } from "../../shared/types";
import { tail } from "./context";
import type { ContextSource } from "./context";

/** 辅助动作的提示词。输出短、格式固定，不走正文那套模板 */
export type HelperPrompt = { system: string[]; user: string; words: number };

const storyContext = (source: ContextSource): string => {
  const { settings, volume, bible, earlierVolumes, earlierChapters } = source;
  return [
    settings.outline.trim() && `【全书大纲】\n${settings.outline.trim()}`,
    volume.outline.trim() && `【本卷大纲】\n${volume.outline.trim()}`,
    bible.length && `【设定】\n${bible.map((e) => `${e.name}：${e.content.trim().slice(0, 300)}`).join("\n").slice(0, 12_000)}`,
    [...earlierVolumes.filter((v) => v.summary.trim()).map((v) => `${v.title}：${v.summary.trim()}`), ...earlierChapters.map((c) => `${c.title}：${c.summary.trim()}`)].length &&
      `【前情】\n${tail([...earlierVolumes.filter((v) => v.summary.trim()).map((v) => `${v.title}：${v.summary.trim()}`), ...earlierChapters.map((c) => `${c.title}：${c.summary.trim()}`)].join("\n"), 12_000)}`,
  ].filter(Boolean).join("\n\n");
};

export function helperPrompt(
  action: HelperAction,
  source: ContextSource,
  input: { instruction?: string; text?: string; summaries?: { title: string; summary: string }[] },
): HelperPrompt {
  switch (action) {
    case "outline":
      return {
        system: ["你帮中文小说作者把一句话的想法拆成一章的情节要点。", storyContext(source)].filter(Boolean),
        user: `这一章叫《${source.chapterTitle}》。作者的想法是：\n${input.instruction?.trim()}\n\n拆成 4 到 6 条要点，按发生的先后排列。每条一行，以“- ”开头，用一两句话写清楚谁做了什么、结果怎样。只写事件，不写怎么描写。不要加入会改变主线的新设定。只输出这几行。`,
        words: 500,
      };
    case "summarize":
      return {
        system: ["你为长篇小说写章节摘要。这份摘要会在写后面的章节时当作前情，所以要准确、具体。"],
        user: `【${source.chapterTitle}】\n${input.text}\n\n用 150 到 300 字概括这一章，依次写清：发生了什么；人物的处境、关系或所知的事有什么变化；埋下或揭开了什么伏笔；结尾停在哪里。用人物的名字，不用“主角”之类的代称。只写正文里有的事，不评论。只输出摘要。`,
        words: 300,
      };
    case "summarizeVolume":
      return {
        system: ["你为长篇小说写分卷摘要。这份摘要会在写后面的卷时当作前情，所以要准确、具体。"],
        user: `下面是《${source.volume.title}》各章的摘要：\n\n${(input.summaries ?? []).map((s) => `【${s.title}】${s.summary}`).join("\n")}\n\n用 300 到 600 字概括这一卷：主要事件的来龙去脉、人物处境和关系的变化、还没解开的伏笔。只输出摘要。`,
        words: 600,
      };
    case "check":
      return {
        system: ["你在作者动笔前检查一章的写作计划，只找会让后文出错的硬伤。", storyContext(source)].filter(Boolean),
        user: `这一章叫《${source.chapterTitle}》，要点是：\n${source.brief.points.map((p, i) => `${i + 1}. ${p}`).join("\n")}\n章末停在：${source.brief.ending || "（没写）"}\n\n对照设定、大纲和前情，找出：和已写内容矛盾的地方；用到了设定里没有的重要人物或事物；要点之间前后不通的地方。每个问题一行，以“- ”开头，说清楚哪里和哪里冲突。不提写法上的建议。没有问题就只输出“没有发现问题”。`,
        words: 500,
      };
  }
}
