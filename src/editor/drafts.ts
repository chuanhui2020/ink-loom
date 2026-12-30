import { type DBSchema, openDB } from "idb";

/**
 * 还没同步到服务器的改动，存在浏览器本地。
 * 每个标签页写自己的记录，互不覆盖；标签页关闭或崩溃后，它的记录由下一个打开这一章的页面接手。
 */
export type LocalDraft = { chapterId: string; tabId: string; body: string; baseVersion: number; at: number };

interface Schema extends DBSchema {
  drafts: { key: [string, string]; value: LocalDraft; indexes: { chapter: string } };
}

const db = openDB<Schema>("inkloom", 1, {
  upgrade(d) {
    d.createObjectStore("drafts", { keyPath: ["chapterId", "tabId"] }).createIndex("chapter", "chapterId");
  },
});

export const TAB_ID: string = crypto.randomUUID();
const lockName = (tabId: string) => `inkloom-tab-${tabId}`;
// 持有到页面消失为止。锁还在，说明那个标签页还活着
const lockHeld = new Promise<void>((ready) => {
  void navigator.locks.request(lockName(TAB_ID), () => {
    ready();
    return new Promise(() => {});
  });
});

export async function putDraft(draft: Omit<LocalDraft, "tabId" | "at">): Promise<void> {
  await lockHeld;
  await (await db).put("drafts", { ...draft, tabId: TAB_ID, at: Date.now() });
}

export async function dropDraft(chapterId: string, tabId = TAB_ID): Promise<void> {
  await (await db).delete("drafts", [chapterId, tabId]);
}

/** 整部作品已确认删除，只清理这些章节在本机留下的草稿。 */
export async function dropChapterDrafts(ids: ReadonlySet<string>) {
  const tx = (await db).transaction("drafts", "readwrite");
  const keys = await tx.store.getAllKeys();
  await Promise.all(keys.filter(([id]) => ids.has(id)).map((key) => tx.store.delete(key)));
  await tx.done;
}

/** 已经关掉的标签页留下的改动，新的在前 */
export async function orphanDrafts(chapterId: string): Promise<LocalDraft[]> {
  const [all, locks] = await Promise.all([(await db).getAllFromIndex("drafts", "chapter", chapterId), navigator.locks.query()]);
  const alive = new Set(locks.held?.map((l) => l.name));
  return all.filter((d) => d.tabId !== TAB_ID && !alive.has(lockName(d.tabId))).sort((a, b) => b.at - a.at);
}
