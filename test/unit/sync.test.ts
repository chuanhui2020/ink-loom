import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { ChapterDetail } from "../../shared/types";

vi.mock("../../src/editor/drafts", () => ({
  putDraft: async () => {}, dropDraft: async () => {}, dropChapterDrafts: vi.fn(async () => {}), orphanDrafts: async () => [],
}));

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("document", new EventTarget());
});

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

test("切章时正文已改回原文，预览仍等在途请求和补写完成，前章只发两次", async () => {
  const { openChapter, pendingChapters } = await import("../../src/editor/sync");
  let resolve!: () => void;
  const blocked = new Promise<void>((r) => { resolve = r; });
  const writes: { body: string; baseVersion: number }[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    const data = JSON.parse(String(init.body));
    writes.push(data);
    await blocked;
    return Response.json({ version: data.baseVersion + 1, wordCount: data.body.length });
  });
  const load = async () => ({ draft: "原文", chapter: { version: 1 } }) as ChapterDetail;
  const sync = await openChapter("prev", load, vi.fn());
  sync.changed("中间稿");
  await vi.advanceTimersByTimeAsync(2000);
  sync.changed("原文");
  expect(sync.dirty).toBe(false);
  expect(pendingChapters()).toEqual([sync]);
  const leave = sync.flush();
  const view = pendingChapters()[0]!.flush();
  await vi.advanceTimersByTimeAsync(1);
  expect(writes).toEqual([{ body: "中间稿", baseVersion: 1 }]);
  resolve();
  expect(await Promise.all([leave, view])).toEqual([true, true]);
  await vi.runAllTimersAsync();
  expect(writes).toEqual([{ body: "中间稿", baseVersion: 1 }, { body: "原文", baseVersion: 2 }]);
  expect(sync.version).toBe(3);
  expect(pendingChapters()).toEqual([]);
});

test("删除作品会停止对应章节的重试和在途回写，其他作品仍正常同步", async () => {
  const { discardChapters, openChapter, pendingChapters } = await import("../../src/editor/sync");
  const { dropChapterDrafts } = await import("../../src/editor/drafts");
  const load = async () => ({ draft: "", chapter: { version: 1 } }) as ChapterDetail;
  const saved = vi.fn();
  const otherSaved = vi.fn();
  const inFlight = await openChapter("sending", load, saved);
  const waiting = await openChapter("waiting", load, saved);
  const other = await openChapter("keep", load, otherSaved);
  let release!: () => void;
  const blocked = new Promise<void>((resolve) => { release = resolve; });
  const write = vi.fn(async (url: string) => {
    if (url.includes("sending")) await blocked;
    return Response.json({ version: 2, wordCount: 2 });
  });
  vi.stubGlobal("fetch", write);
  inFlight.changed("一章");
  const flush = inFlight.flush();
  waiting.changed("二章");
  other.changed("留存");
  const ids = new Set(["sending", "waiting"]);
  discardChapters(ids);
  expect(dropChapterDrafts).toHaveBeenCalledWith(ids);
  expect(pendingChapters()).toEqual([other]);
  release();
  await flush;
  await waiting.flush();
  await vi.runAllTimersAsync();
  expect(saved).not.toHaveBeenCalled();
  expect(otherSaved).toHaveBeenCalledOnce();
  expect(write.mock.calls.map(([path]) => path)).toEqual(["/api/chapters/sending/body", "/api/chapters/keep/body"]);
  expect(pendingChapters()).toEqual([]);
});

test("丢失保存响应后撤销前文，先核对冲突版本，再把原稿写回服务器", async () => {
  const { ChapterSync } = await import("../../src/editor/sync");
  const write = vi.fn()
    .mockRejectedValueOnce(new Error("响应中断"))
    .mockResolvedValueOnce(Response.json({ code: "version_conflict", draft: "中间稿", version: 2 }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ version: 3, wordCount: 2 }));
  vi.stubGlobal("fetch", write);
  const sync = new ChapterSync("undo", "原稿", 1, vi.fn());
  sync.changed("中间稿");
  expect(await sync.flush()).toBe(false);
  sync.changed("原稿");
  expect(sync.pending).toBe(true);
  expect(await sync.flush()).toBe(true);
  expect(sync.version).toBe(3);
  expect(sync.pending).toBe(false);
  expect(write.mock.calls.map(([, init]) => JSON.parse(init.body))).toEqual([
    { body: "中间稿", baseVersion: 1 },
    { body: "原稿", baseVersion: 1 },
    { body: "原稿", baseVersion: 2 },
  ]);
});

test("保存途中撤销但别处改了正文，预览持续等待作者处理冲突", async () => {
  const { ChapterSync } = await import("../../src/editor/sync");
  const write = vi.fn().mockResolvedValueOnce(Response.json({ code: "version_conflict", draft: "别处的新稿", version: 2 }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", write);
  const sync = new ChapterSync("conflict", "原稿", 1, vi.fn());
  sync.changed("中间稿");
  const first = sync.flush();
  sync.changed("原稿");
  expect(await first).toBe(false);
  expect(sync.pending).toBe(true);
  expect(await sync.flush()).toBe(false);
  expect(write).toHaveBeenCalledTimes(1);
  await sync.resolve("theirs");
  expect(sync.body).toBe("别处的新稿");
  expect(await sync.flush()).toBe(true);
  expect(sync.pending).toBe(false);
});
