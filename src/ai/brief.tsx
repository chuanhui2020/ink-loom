import { createContext, type ReactNode, useCallback, useContext } from "react";
import { type ChapterBrief, type ChapterDetail, EMPTY_BRIEF, type NovelDetail } from "../../shared/types";
import { saveMaterial, useAutosave, useBookForms } from "../autosave";
import { chapterKey, orderedChapters, queryClient, useChapter } from "../data";
import { pendingChapters } from "../editor/sync";
import { toast } from "../ui";

export type BriefEditor = ReturnType<typeof useAutosave<ChapterBrief>>;
const Brief = createContext<BriefEditor | null>(null);
const Flush = createContext<BriefEditor["flush"] | null>(null);

/** 保存队列跟着章节走。收起面板后立即续写，也要等刚才改过的生成单存好。 */
export function ChapterBriefProvider({ novelId, chapterId, children }: { novelId: string; chapterId: string; children: ReactNode }) {
  const groups = useBookForms();
  const loaded = useChapter(chapterId);
  const form = useAutosave(groups.brief, chapterId, loaded.data?.brief ?? EMPTY_BRIEF, (value, base) =>
    saveMaterial(`/chapters/${chapterId}`, "brief", value, base, (brief) => {
      queryClient.setQueryData<ChapterDetail>(chapterKey(chapterId), (d) => d && { ...d, brief });
    }));
  const { flush } = form;
  const flushMaterials = useCallback(async () => {
    // 只等会影响这次组装的字段。写前章时不必等后章的摘要，当前卷也不读本卷摘要。
    const pending = pendingChapters().filter((s) => s.chapterId !== chapterId);
    if (!pending.length && !groups.chapter.size && !groups.volume.size && !groups.outline.size) return flush();
    const detail = queryClient.getQueryData<NovelDetail>(["novel", novelId]);
    const chapters = detail && orderedChapters(detail);
    const at = chapters?.findIndex((ch) => ch.id === chapterId) ?? -1;
    if (!detail || !chapters || at < 0) {
      toast("目录已变动，请重新打开本章。", { tone: "error" });
      return false;
    }
    const volume = chapters[at]!.volumeId;
    const before = new Set(chapters.slice(0, at).map((ch) => ch.id));
    const earlier = new Set(detail.volumes.slice(0, detail.volumes.findIndex((v) => v.id === volume)).map((v) => v.id));
    return (await Promise.all([
      flush(), groups.chapter.flush((id) => before.has(id)),
      groups.outline.flush((id) => id === volume), groups.volume.flush((id) => earlier.has(id)),
      ...pending.filter((s) => before.has(s.chapterId)).map(async (s) => {
        if (await s.flush()) return true;
        const chapter = chapters.find((ch) => ch.id === s.chapterId)!;
        toast(`《${chapter.title}》正文还没同步，请先回到该章处理。`, { tone: "error" });
        return false;
      }),
    ])).every(Boolean);
  }, [groups, chapterId, novelId, flush]);
  return <Brief.Provider value={form}><Flush.Provider value={flushMaterials}>{children}</Flush.Provider></Brief.Provider>;
}

export const useBrief = () => useContext(Brief)!;
/** 工具条和待定稿只取稳定的保存函数，避免每改一个字就重画全部候选。 */
export const useFlushMaterials = () => useContext(Flush)!;
