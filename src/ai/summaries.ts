import type { ChapterMeta, NovelDetail } from "../../shared/types";
import { ApiFailure, errorText } from "../api";
import { queryClient, refreshNovel } from "../data";
import { staleVolume, wantsSummary } from "../studio/checks";
import { toast } from "../ui";
import { runHelper } from "./data";

type Options = { /** 作者改过的就不动 */ keepEdited?: boolean };
const cached = (novelId: string) => queryClient.getQueryData<NovelDetail>(["novel", novelId]);
const failedWith = (error: unknown, ...codes: string[]) => error instanceof ApiFailure && codes.includes(error.code);

export const summarize = async (novelId: string, chapterId: string, options: Options = {}) => {
  const text = await runHelper(`/chapters/${chapterId}/generate`, { action: "summarize", ...options });
  await refreshNovel(novelId);
  return text;
};
export const summarizeVolume = async (novelId: string, volumeId: string, options: Options = {}) => {
  await runHelper(`/volumes/${volumeId}/summarize`, options);
  await refreshNovel(novelId);
};

/**
 * 给几章补写摘要，再更新受影响的卷摘要。同时最多写两份，作者改过的都跳过。
 * volumeIds 是允许更新的卷；还没写过卷摘要的不会替作者写
 */
export async function updateSummaries(novelId: string, chapters: ChapterMeta[], volumeIds: string[], onProgress: (text: string) => void): Promise<void> {
  let failed: string | null = null;
  const runAll = async <T extends { title: string }>(items: T[], unit: string, write: (item: T) => Promise<unknown>) => {
    const queue = [...items];
    let done = 0;
    const show = () => onProgress(`正在写 ${done} / ${items.length} ${unit}`);
    if (items.length) show();
    const worker = async () => {
      for (let item = queue.shift(); item && !failed; item = queue.shift()) {
        try {
          await write(item);
          done++;
        } catch (error) {
          // 作者刚刚改了它，以作者的为准
          if (!failedWith(error, "summary_edited")) failed = `《${item.title}》的摘要没写成：${errorText(error)}`;
        }
        show();
      }
    };
    await Promise.all([worker(), worker()]);
    return done;
  };

  const count = await runAll(chapters, "章", (c) => summarize(novelId, c.id, { keepEdited: true }));
  // 章摘要变了，卷摘要才会跟着过时，所以要等章写完再看
  const detail = cached(novelId);
  const stale = detail && !failed ? detail.volumes.filter((v) => volumeIds.includes(v.id) && !v.summaryEdited && staleVolume(v, detail.chapters)) : [];
  const volumes = await runAll(stale, "卷", (v) => summarizeVolume(novelId, v.id, { keepEdited: true }));
  void queryClient.invalidateQueries({ queryKey: ["context"] });
  if (failed) toast(failed, { tone: "error" });
  else toast(`写好了 ${[count && `${count} 章`, volumes && `${volumes} 卷`].filter(Boolean).join("、") || "0 章"}的摘要`);
}

/** 发布以后顺手写好摘要，作者不用惦记。没写成不影响发布，生成前的检查还会提醒 */
export async function summarizePublished(novelId: string, chapterId: string): Promise<void> {
  const chapter = cached(novelId)?.chapters.find((c) => c.id === chapterId);
  if (!chapter || !wantsSummary(chapter)) return;
  try {
    await summarize(novelId, chapterId, { keepEdited: true });
    void queryClient.invalidateQueries({ queryKey: ["context"] });
  } catch (error) {
    // 站里没有模型时，作者本来就是自己写，不用每次发布都说一遍
    if (!failedWith(error, "summary_edited", "no_model")) toast(`已发布，但《${chapter.title}》的摘要没写成：${errorText(error)}`, { tone: "error" });
  }
}
