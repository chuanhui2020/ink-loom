import type { ChapterMeta } from "../../shared/types";
import { errorText } from "../api";
import { refreshNovel } from "../data";
import { toast } from "../ui";
import { runHelper } from "./data";

export const summarize = async (novelId: string, chapterId: string) => {
  const text = await runHelper(`/chapters/${chapterId}/generate`, { action: "summarize" });
  await refreshNovel(novelId);
  return text;
};

/** 给几章补写摘要，同时最多写两章。返回写成的章数 */
export async function summarizeAll(novelId: string, chapters: ChapterMeta[], onProgress: (done: number) => void): Promise<number> {
  const queue = [...chapters];
  let done = 0;
  let failed: string | null = null;
  const worker = async () => {
    for (let c = queue.shift(); c && !failed; c = queue.shift()) {
      try {
        await summarize(novelId, c.id);
        onProgress(++done);
      } catch (error) {
        failed = `《${c.title}》的摘要没写成：${errorText(error)}`;
      }
    }
  };
  await Promise.all([worker(), worker()]);
  if (failed) toast(failed, { tone: "error" });
  else toast(`写好了 ${done} 章摘要`);
  return done;
}
