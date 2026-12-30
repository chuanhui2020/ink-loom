import { QueryClient, useQuery } from "@tanstack/react-query";
import { type ChapterDetail, type ChapterMeta, type NovelDetail, type NovelListItem, pausedSummary, type Role } from "../shared/types";
import { api, ApiFailure } from "./api";

export const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      staleTime: 30_000,
      // 4xx 重试也没用
      retry: (count, error) => count < 2 && !(error instanceof ApiFailure && error.status >= 400 && error.status < 500),
    },
  },
});

export type Me = { id: string; name: string; email: string; role: Role };
export const useMe = () => useQuery({ queryKey: ["me"], queryFn: () => api<Me>("GET", "/me"), staleTime: Infinity });
export const useNovels = () => useQuery({ queryKey: ["novels"], queryFn: () => api<NovelListItem[]>("GET", "/novels") });
export const useNovel = (id: string) => useQuery({ queryKey: ["novel", id], queryFn: () => api<NovelDetail>("GET", `/novels/${id}`) });
/** 卷章增删、改名、重排和摘要更新都会改变前情及发送内容。 */
export function refreshNovel(id: string) {
  void queryClient.invalidateQueries({ queryKey: ["story", id] });
  void queryClient.invalidateQueries({ queryKey: ["context"] });
  return queryClient.invalidateQueries({ queryKey: ["novel", id] });
}

export function forgetNovel(novelId: string, chapterIds: ReadonlySet<string>) {
  const byNovel = ["novel", "story", "bible", "jobs", "manifest-history", "context-usage"];
  const byChapter = ["chapter", "pending", "snapshots", "context", "context-body"];
  queryClient.removeQueries({ predicate: ({ queryKey: [key, id] }) =>
    typeof key === "string" && typeof id === "string" &&
    ((byNovel.includes(key) && id === novelId) || (byChapter.includes(key) && chapterIds.has(id))),
  });
  queryClient.setQueryData<NovelListItem[]>(["novels"], (list) => list?.filter((item) => item.id !== novelId));
  void queryClient.invalidateQueries({ queryKey: ["novels"] });
  try {
    localStorage.removeItem(`last:${novelId}`);
    for (const key of Object.keys(localStorage)) {
      const [kind, id] = key.split(":");
      if ((kind === "cursor" || kind === "picks") && id && chapterIds.has(id)) localStorage.removeItem(key);
    }
  } catch { /* 浏览器禁用本地存储时也能删除作品 */ }
}

export const chapterKey = (id: string) => ["chapter", id];
export const loadChapter = (id: string) => api<ChapterDetail>("GET", `/chapters/${id}`);
export const useChapter = (id: string) => useQuery({ queryKey: chapterKey(id), queryFn: () => loadChapter(id), staleTime: Infinity });

/** 改本地缓存里的章节信息，目录和当前章一起更新 */
export function patchChapterMeta(novelId: string, chapterId: string, patch: Partial<ChapterMeta>) {
  queryClient.setQueryData<NovelDetail>(["novel", novelId], (d) => {
    if (!d) return d;
    let volumes = d.volumes;
    const chapters = d.chapters.map((c) => {
      if (c.id !== chapterId) return c;
      const next = { ...c, ...patch };
      // 同步清空正文也会使依赖这份自动摘要的卷摘要暂停使用。
      if (c.wordCount > 0 && pausedSummary(next)) {
        volumes = volumes.map((v) => v.id === c.volumeId ? { ...v, orderVersion: v.orderVersion + 1, summaryOrderChanged: !!v.summary.trim() } : v);
      }
      return next;
    });
    return { ...d, chapters, volumes };
  });
  queryClient.setQueryData<ChapterDetail>(chapterKey(chapterId), (d) => d && { ...d, chapter: { ...d.chapter, ...patch } });
}

/** 按卷和章的顺序排好的目录 */
export function orderedChapters(detail: NovelDetail): ChapterMeta[] {
  return detail.volumes.flatMap((v) => detail.chapters.filter((c) => c.volumeId === v.id).sort((a, b) => a.position - b.position));
}
