import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { feedOf, refreshJobs, waitForJob } from "../../src/ai/feed";
import { queryClient } from "../../src/data";

const streams: Stream[] = [];
class Stream {
  static CLOSED = 2;
  readyState = 1;
  onmessage?: (event: { data: string }) => void;
  onerror?: () => void;
  url: string;
  constructor(url: string) {
    this.url = url;
    streams.push(this);
  }
  close() { this.readyState = Stream.CLOSED; }
  send(event: object) { this.onmessage?.({ data: JSON.stringify(event) }); }
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("EventSource", Stream);
});

afterEach(() => {
  queryClient.clear();
  streams.length = 0;
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

test("摘要结束只刷新托盘，正文结束刷新对应待定稿，采用和撤销仍可刷新所有候选", () => {
  const keys = [["pending", "a"], ["pending", "b"], ["jobs", "novel"]];
  for (const key of keys) queryClient.setQueryData(key, [{ id: key[1] }]);
  const stale = () => keys.map((key) => queryClient.getQueryState(key)?.isInvalidated);
  const unsubscribe = feedOf("helper").subscribe(() => {});
  streams[0]!.send({ type: "end", job: { status: "done", error: null } });
  expect(stale()).toEqual([false, false, true]);
  unsubscribe();
  refreshJobs("a");
  expect(stale()).toEqual([true, false, true]);
  refreshJobs();
  expect(stale()).toEqual([true, true, true]);
});

test("快速切回时复用进度，多处订阅都结束后释放流和已写文字", () => {
  const feed = feedOf("shared");
  const first = feed.subscribe(() => {});
  const second = feed.subscribe(() => {});
  streams[0]!.send({ type: "text", offset: 0, text: "雨停了。" });
  first();
  vi.advanceTimersByTime(3000);
  expect(streams[0]!.readyState).toBe(1);
  second();
  vi.advanceTimersByTime(1000);
  const again = feedOf("shared").subscribe(() => {});
  vi.advanceTimersByTime(2000);
  expect(feedOf("shared").state.text).toBe("雨停了。");
  expect(streams).toHaveLength(1);
  again();
  vi.advanceTimersByTime(2000);
  expect(streams[0]!.readyState).toBe(Stream.CLOSED);
  expect(feedOf("shared").state.text).toBe("");
});

test("断线后只读取任务结果，从已收的字数续订，最后一位订阅者离开时取消重试", async () => {
  const request = vi.fn(async () => Response.json({ id: "retry", status: "running" }));
  vi.stubGlobal("fetch", request);
  const unsubscribe = feedOf("retry").subscribe(() => {});
  const source = streams[0]!;
  source.send({ type: "text", offset: 0, text: "风起" });
  source.close();
  source.onerror!();
  await vi.advanceTimersByTimeAsync(2000);
  expect(request).toHaveBeenCalledWith("/api/jobs/retry?view=result", expect.anything());
  expect(streams[1]?.url).toBe("/api/jobs/retry/events?from=2");
  streams[1]!.close();
  streams[1]!.onerror!();
  await vi.advanceTimersByTimeAsync(100);
  unsubscribe();
  await vi.advanceTimersByTimeAsync(5000);
  expect(streams).toHaveLength(2);
  expect(feedOf("retry").state.text).toBe("");
});

test("批量摘要等待落库结果后释放订阅，不为历史文字保留连接", async () => {
  const result = { id: "summary", status: "done", error: null, text: "雨过天晴。" };
  vi.stubGlobal("fetch", vi.fn(async () => Response.json(result)));
  const done = waitForJob(result.id);
  streams[0]!.send({ type: "text", offset: 0, text: result.text });
  streams[0]!.send({ type: "end", job: { status: result.status, error: null } });
  expect(await done).toEqual(result);
  expect(streams[0]!.readyState).toBe(Stream.CLOSED);
  await vi.advanceTimersByTimeAsync(2100);
  expect(feedOf(result.id).state.text).toBe("");
});
