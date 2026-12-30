import { useSyncExternalStore } from "react";
import type { JobEvent, JobPhase, JobResult, JobStatus } from "../../shared/types";
import { api, ApiFailure } from "../api";
import { queryClient } from "../data";

export type FeedState = {
  text: string;
  phase: JobPhase;
  since: number;
  note: string;
  ended: { status: JobStatus; error: string | null } | null;
};
const EMPTY: FeedState = { text: "", phase: "connecting", since: 0, note: "", ended: null };
const resultOf = (id: string) => api<JobResult>("GET", `/jobs/${id}?view=result`);

/**
 * 一个任务的实时进度。多处订阅只开一条连接；断线由浏览器自动重连，
 * 重连时带上收到的位置，服务端从那里补发。
 */
class Feed {
  state: FeedState = { ...EMPTY, since: Date.now() };
  private listeners = new Set<() => void>();
  private source: EventSource | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private failures = 0;

  constructor(private jobId: string) {}

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    clearTimeout(this.timer);
    this.open();
    return () => {
      this.listeners.delete(fn);
      if (this.listeners.size) return;
      clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        if (this.listeners.size) return;
        this.close();
        // 不让批量写摘要的每章结果常驻内存。仍在跑的任务可重新订阅。
        if (feeds.get(this.jobId) === this) feeds.delete(this.jobId);
      }, 2000);
    };
  };
  getState = () => this.state;

  private set(patch: Partial<FeedState>) {
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  private open() {
    if (this.source || this.state.ended || !this.listeners.size) return;
    const source = new EventSource(`/api/jobs/${this.jobId}/events?from=${this.state.text.length}`);
    this.source = source;
    source.onmessage = (message) => {
      this.failures = 0;
      const event = JSON.parse(message.data as string) as JobEvent;
      if (event.type === "text") {
        // 位置对不上说明中间漏了，重新要一遍
        if (event.offset !== this.state.text.length) {
          this.set({ text: "" });
          this.close();
          this.open();
          return;
        }
        this.set({ text: this.state.text + event.text });
      } else if (event.type === "reset") {
        this.set({ text: event.text });
      } else if (event.type === "phase") {
        this.set({ phase: event.phase, since: event.since, note: event.note ?? "" });
      } else {
        this.end(event.job);
      }
    };
    source.onerror = () => {
      if (source.readyState !== EventSource.CLOSED) return;
      // 服务器直接回了错误，浏览器不会再连。问一下任务的真实状态
      this.close();
      void this.recover();
    };
  }

  private close() {
    this.source?.close();
    this.source = null;
  }

  private async recover() {
    try {
      const job = await resultOf(this.jobId);
      if (job.status !== "running") {
        this.set({ text: job.text ?? "" });
        this.end({ status: job.status, error: job.error });
        return;
      }
    } catch (error) {
      if (error instanceof ApiFailure && error.status === 404) {
        this.end({ status: "failed", error: "这个任务已经不在了" });
        return;
      }
    }
    if (this.listeners.size) this.timer = setTimeout(() => this.open(), Math.min(30_000, 2000 * 2 ** this.failures++));
  }

  private end(ended: NonNullable<FeedState["ended"]>) {
    this.close();
    this.set({ ended });
    refreshJobs(this.jobId);
  }
}

const feeds = new Map<string, Feed>();
export function feedOf(jobId: string): Feed {
  let feed = feeds.get(jobId);
  if (!feed) feeds.set(jobId, (feed = new Feed(jobId)));
  return feed;
}

const idle = { subscribe: () => () => {}, getState: () => EMPTY };
/** 只有还在跑的任务才需要订阅，其他传 null */
export function useFeed(jobId: string | null): FeedState {
  const feed = jobId ? feedOf(jobId) : idle;
  return useSyncExternalStore(feed.subscribe, feed.getState);
}

/** 等一个任务结束，返回最终结果 */
export function waitForJob(jobId: string): Promise<JobResult> {
  const feed = feedOf(jobId);
  return new Promise((resolve, reject) => {
    let done = false;
    const check = () => {
      if (done || !feed.state.ended) return;
      done = true;
      setTimeout(() => stop());
      resultOf(jobId).then(resolve, reject);
    };
    const stop = feed.subscribe(check);
    check();
  });
}

export function refreshJobs(endedId?: string) {
  // 写摘要、检查或别章的任务结束时，不必再下载当前章节的全部待定稿。
  void queryClient.invalidateQueries({
    queryKey: ["pending"],
    predicate: ({ state }) => !endedId || !Array.isArray(state.data) || state.data.some((job) => job.id === endedId),
  });
  void queryClient.invalidateQueries({ queryKey: ["jobs"] });
}
