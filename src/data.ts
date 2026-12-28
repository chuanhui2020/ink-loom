import { QueryClient, useQuery } from "@tanstack/react-query";
import type { ChapterDetail, ChapterMeta, NovelDetail, NovelListItem, Role } from "../shared/types";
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
export const refreshNovel = (id: string) => queryClient.invalidateQueries({ queryKey: ["novel", id] });

export const chapterKey = (id: string) => ["chapter", id];
export const loadChapter = (id: string) => api<ChapterDetail>("GET", `/chapters/${id}`);
export const useChapter = (id: string) => useQuery({ queryKey: chapterKey(id), queryFn: () => loadChapter(id), staleTime: Infinity });

/** 改本地缓存里的章节信息，目录和当前章一起更新 */
export function patchChapterMeta(novelId: string, chapterId: string, patch: Partial<ChapterMeta>) {
  queryClient.setQueryData<NovelDetail>(["novel", novelId], (d) =>
    d && { ...d, chapters: d.chapters.map((c) => (c.id === chapterId ? { ...c, ...patch } : c)) },
  );
  queryClient.setQueryData<ChapterDetail>(chapterKey(chapterId), (d) => d && { ...d, chapter: { ...d.chapter, ...patch } });
}

/** 按卷和章的顺序排好的目录 */
export function orderedChapters(detail: NovelDetail): ChapterMeta[] {
  return detail.volumes.flatMap((v) => detail.chapters.filter((c) => c.volumeId === v.id).sort((a, b) => a.position - b.position));
}
