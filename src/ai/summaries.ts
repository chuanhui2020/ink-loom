import { useIsMutating, useMutation } from "@tanstack/react-query";
import { useState } from "react";
import type { ChapterMeta, GenerateInput, NovelDetail } from "../../shared/types";
import { ApiFailure, errorText } from "../api";
import { useBookForms } from "../autosave";
import { queryClient, refreshNovel } from "../data";
import { pendingChapters } from "../editor/sync";
import { canSummarizeVolume, staleVolume, wantsSummary } from "../studio/checks";
import { toast } from "../ui";
import { runHelper } from "./data";
import { summaryMessage, summaryWarning } from "./summary-result";

type Options = Pick<GenerateInput, "keepEdited" | "expectedSummary">;
const cached = (novelId: string) => queryClient.getQueryData<NovelDetail>(["novel", novelId]);
const failedWith = (error: unknown, ...codes: string[]) => error instanceof ApiFailure && codes.includes(error.code);
const changed = ["summary_edited", "summary_changed", "summary_current"];

/** 两个面板共用同一批进度。切换面板时不能把仍在执行的摘要再排一次。 */
export function useSummaryBatch(novelId: string) {
  const forms = useBookForms();
  const [status, setStatus] = useState<string | null>(null);
  const mutationKey = ["summary-batch", novelId];
  const busy = useIsMutating({ mutationKey }) > 0;
  const batch = useMutation({
    mutationKey, gcTime: 0,
    mutationFn: async ({ list, volumes }: { list: ChapterMeta[]; volumes: string[] }) => {
      const related = new Set(list.map((c) => c.id));
      const chapters = cached(novelId)?.chapters ?? [];
      const source = new Set(chapters.filter((c) => related.has(c.id) || volumes.includes(c.volumeId)).map((c) => c.id));
      const bodies = pendingChapters().filter((s) => source.has(s.chapterId));
      if (!(await Promise.all(bodies.map((s) => s.flush()))).every(Boolean)) {
        return toast("还有正文没同步到服务器，稍后再更新摘要。", { tone: "error" });
      }
      const saved = await Promise.all([
        forms.brief.flush((id) => related.has(id)),
        forms.chapter.flush((id) => source.has(id)),
        forms.volume.flush((id) => volumes.includes(id)),
      ]);
      if (saved.every(Boolean)) await updateSummaries(novelId, list, volumes, setStatus);
    },
    onSettled: () => setStatus(null),
    onError: (error) => toast(errorText(error), { tone: "error" }),
  });
  return {
    progress: busy ? status ?? "正在写摘要……" : null,
    fill: (list: ChapterMeta[], volumes: string[] = []) => {
      if (!queryClient.isMutating({ mutationKey })) batch.mutate({ list, volumes });
    },
  };
}

async function writeOne(novelId: string, path: string, input: Partial<GenerateInput>) {
  try {
    const { summaryResult } = await runHelper(path, input);
    await refreshNovel(novelId);
    return summaryResult;
  } catch (error) {
    if (failedWith(error, ...changed)) await refreshNovel(novelId);
    throw error;
  }
}

export const summarize = (novelId: string, chapterId: string, options: Options) =>
  writeOne(novelId, `/chapters/${chapterId}/generate`, { action: "summarize", ...options });
export const summarizeVolume = (novelId: string, volumeId: string, options: Options) =>
  writeOne(novelId, `/volumes/${volumeId}/summarize`, options);

/**
 * 给几章补写摘要，再更新受影响的卷摘要。章摘要按顺序写，后一章才能看到前一章新埋的伏笔。
 * volumeIds 是允许更新的卷；还没写过卷摘要的不会替作者写
 */
async function updateSummaries(novelId: string, chapters: ChapterMeta[], volumeIds: string[], onProgress: (text: string) => void): Promise<void> {
  let failed: string | null = null;
  let skipped = 0;
  let partial = 0;
  const runAll = async <T extends { title: string }>(items: T[], unit: string, concurrency: number, write: (item: T) => ReturnType<typeof runHelper>) => {
    const queue = [...items];
    let done = 0;
    let processed = 0;
    const show = () => onProgress(`正在写 ${processed} / ${items.length} ${unit}`);
    if (items.length) show();
    const worker = async () => {
      for (let item = queue.shift(); item && !failed; item = queue.shift()) {
        try {
          const { summaryResult } = await write(item);
          if (summaryResult === "skipped") skipped++;
          else {
            done++;
            if (summaryWarning(summaryResult)) partial++;
          }
        } catch (error) {
          // 排队期间可能改过摘要、移走章节或清空了正文，继续处理剩余章节。
          if (failedWith(error, ...changed, "no_text", "no_summaries", "not_found", "chapter_moved")) skipped++;
          else failed = `《${item.title}》的摘要没写成：${errorText(error)}`;
        }
        processed++;
        show();
      }
    };
    await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
    return done;
  };

  // 后一章直接读前一章已落库的记录。分批刷新，避免每写一章就下载一次全书目录和上下文。
  const count = await runAll(chapters, "章", 1, (c) => runHelper(`/chapters/${c.id}/generate`, { action: "summarize", keepEdited: true, expectedSummary: c.summary }));
  if (chapters.length) await refreshNovel(novelId);
  const detail = cached(novelId);
  const stale = detail && !failed ? detail.volumes.filter((v) =>
    volumeIds.includes(v.id) && !v.summaryEdited && staleVolume(v, detail.chapters) && canSummarizeVolume(v, detail.chapters)) : [];
  const volumes = await runAll(stale, "卷", 2, (v) => runHelper(`/volumes/${v.id}/summarize`, { keepEdited: true, expectedSummary: v.summary }));
  if (stale.length) await refreshNovel(novelId);
  const saved = [count && `${count} 章`, volumes && `${volumes} 卷`].filter(Boolean).join("、");
  const message = [
    saved && `已保存 ${saved}的摘要。`, partial && `其中 ${partial} 章未更新故事变化，可在任务清单查看原因。`,
    skipped && `内容有变动，跳过了 ${skipped} 份摘要。`, failed,
  ].filter(Boolean).join("");
  toast(message || "没有需要更新的摘要。", { tone: failed ? "error" : "info" });
}

/** 发布以后顺手写好摘要，作者不用惦记。没写成不影响发布，生成前的检查还会提醒 */
export async function summarizePublished(novelId: string, chapterId: string): Promise<void> {
  const chapter = cached(novelId)?.chapters.find((c) => c.id === chapterId);
  if (!chapter || !wantsSummary(chapter)) return;
  try {
    const result = await summarize(novelId, chapterId, { keepEdited: true, expectedSummary: chapter.summary });
    if (result && summaryWarning(result)) toast(`《${chapter.title}》${summaryMessage[result]}`);
  } catch (error) {
    // 站里没有模型时，作者本来就是自己写，不用每次发布都说一遍
    if (!failedWith(error, ...changed, "no_model")) toast(`已发布，但《${chapter.title}》的摘要没写成：${errorText(error)}`, { tone: "error" });
  }
}
