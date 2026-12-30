import { countProse } from "../../shared/prose";
import type { ChapterDetail } from "../../shared/types";
import { api, ApiFailure, errorText } from "../api";
import { dropChapterDrafts, dropDraft, orphanDrafts, putDraft } from "./drafts";

export type SaveState =
  | { kind: "saved" }
  | { kind: "dirty" }
  | { kind: "saving" }
  /** 没连上服务器，内容在本机，会自动重试 */
  | { kind: "offline" }
  | { kind: "unauthorized" }
  | { kind: "error"; message: string }
  | { kind: "conflict"; theirs: { body: string; version: number } };

const PUSH_DELAY = 2000;
const PUSH_MAX_WAIT = 10_000;
const RETRY = [3000, 6000, 15_000, 30_000];

/**
 * 一章的保存引擎。改动先写本机，再带着版本号同步到服务器。
 * 它不依赖编辑器组件：切到别的章节后，没同步完的内容照样继续同步。
 */
export class ChapterSync {
  state: SaveState = { kind: "saved" };
  discarded = false;
  private listeners = new Set<() => void>();
  private savedBody: string;
  /** 发出去但没收到回应的内容，服务器可能已经存下了 */
  private attempted = new Set<string>();
  private pushing: Promise<void> | null = null;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private dirtySince = 0;
  private failures = 0;
  private localBusy = false;
  private localAgain = false;

  constructor(
    readonly chapterId: string,
    public body: string,
    public version: number,
    private onSaved: (body: string, version: number, wordCount: number) => void,
  ) {
    this.savedBody = body;
  }

  get dirty() {
    // 断网时的中间稿可能已到服务器。即使本机撤销回原文，也要带版本号再核实一次。
    return this.body !== this.savedBody || this.attempted.size > 0;
  }

  /** 保存途中改回原文时，先前的请求仍可能把服务器改成中间稿。 */
  get pending() {
    return !this.discarded && (this.dirty || this.pushing !== null || this.state.kind === "conflict");
  }

  discard() {
    this.discarded = true;
    clearTimeout(this.timer);
    this.localAgain = false;
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => void this.listeners.delete(fn);
  };
  getState = () => this.state;
  private set(state: SaveState) {
    this.state = state;
    for (const fn of this.listeners) fn();
  }

  changed(body: string) {
    if (this.discarded || body === this.body) return;
    this.body = body;
    void this.writeLocal();
    // 断线时重试计时器已经在走，不要因为打字而反复重连
    if (this.state.kind === "conflict" || this.state.kind === "offline" || this.state.kind === "unauthorized") return;
    if (this.state.kind === "saved") this.dirtySince = Date.now();
    if (this.state.kind === "saved" || this.state.kind === "error") this.set({ kind: "dirty" });
    const waited = Date.now() - this.dirtySince;
    this.schedule(Math.min(PUSH_DELAY, Math.max(0, PUSH_MAX_WAIT - waited)));
  }

  /** 从本机恢复的内容：和服务器同一个版本就直接接着用，否则让作者选 */
  async recover(body: string, baseVersion: number) {
    if (this.discarded) return;
    const theirs = { body: this.savedBody, version: this.version };
    this.body = body;
    await putDraft({ chapterId: this.chapterId, body, baseVersion });
    if (this.discarded) return dropDraft(this.chapterId);
    if (baseVersion === this.version) {
      this.dirtySince = Date.now();
      this.set({ kind: "dirty" });
      this.schedule(0);
    } else {
      this.version = baseVersion;
      this.set({ kind: "conflict", theirs });
    }
  }

  private async writeLocal() {
    if (this.localBusy) {
      this.localAgain = true;
      return;
    }
    this.localBusy = true;
    try {
      do {
        this.localAgain = false;
        if (this.dirty || this.state.kind === "conflict") await putDraft({ chapterId: this.chapterId, body: this.body, baseVersion: this.version });
        else await dropDraft(this.chapterId);
      } while (this.localAgain);
      if (this.discarded) await dropDraft(this.chapterId);
    } catch (error) {
      // 隐私模式或磁盘满时本地存不了，服务器同步仍然有效
      console.warn("local draft failed", error);
    } finally {
      this.localBusy = false;
    }
  }

  private schedule(delay: number) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.push(), delay);
  }

  /** 立刻同步。返回是否已经和服务器一致 */
  async flush(): Promise<boolean> {
    clearTimeout(this.timer);
    while (this.pending) {
      const before = this.failures;
      await this.push();
      if (this.state.kind === "conflict" || (this.dirty && this.failures > before)) return false;
    }
    return true;
  }

  private push(): Promise<void> {
    this.pushing ??= this.pushOnce().finally(() => (this.pushing = null));
    return this.pushing;
  }

  private async pushOnce() {
    if (this.discarded || this.state.kind === "conflict") return;
    if (!this.dirty) {
      this.set({ kind: "saved" });
      return;
    }
    const body = this.body;
    this.set({ kind: "saving" });
    try {
      const sent = JSON.stringify({ body, baseVersion: this.version });
      const res = await api<{ version: number; wordCount: number }>("PUT", `/chapters/${this.chapterId}/body`, undefined, {
        body: sent,
        headers: { "content-type": "application/json" },
        // 关页面时请求也能发完；浏览器限制这类请求 64 KB
        keepalive: sent.length * 3 < 60_000,
      });
      if (!this.discarded) this.accept(body, res.version, res.wordCount);
    } catch (error) {
      if (this.discarded) return;
      if (error instanceof ApiFailure && error.code === "version_conflict") {
        const theirs = { body: String(error.data.draft), version: Number(error.data.version) };
        // 上次其实存成功了，只是没收到回应：接上版本号继续
        if (theirs.body === body || this.attempted.has(theirs.body)) {
          this.accept(theirs.body, theirs.version, countProse(theirs.body));
          return;
        }
        this.set({ kind: "conflict", theirs });
        void this.writeLocal();
        return;
      }
      this.failures++;
      if (error instanceof ApiFailure && error.status === 401) {
        this.set({ kind: "unauthorized" });
        this.schedule(15_000);
      } else if (error instanceof ApiFailure && (error.status === 0 || error.status >= 500)) {
        this.attempted.add(body);
        void this.writeLocal();
        this.set({ kind: "offline" });
        this.schedule(RETRY[Math.min(this.failures, RETRY.length) - 1]!);
      } else {
        this.set({ kind: "error", message: errorText(error) });
      }
    }
  }

  private accept(body: string, version: number, wordCount: number) {
    this.savedBody = body;
    this.version = version;
    this.attempted.clear();
    this.failures = 0;
    void this.writeLocal();
    this.onSaved(body, version, wordCount);
    if (this.dirty) {
      this.dirtySince = Date.now();
      this.set({ kind: "dirty" });
      this.schedule(PUSH_DELAY);
    } else {
      this.set({ kind: "saved" });
    }
  }

  retryNow() {
    if (this.dirty && this.state.kind !== "conflict") void this.push();
  }

  /** 解决冲突。没选中的那份先存成快照，存不上就不动 */
  async resolve(keep: "mine" | "theirs"): Promise<void> {
    if (this.state.kind !== "conflict") return;
    const { theirs } = this.state;
    const mine = this.body;
    await api("POST", `/chapters/${this.chapterId}/snapshots`, { reason: "conflict", body: keep === "mine" ? theirs.body : mine });
    if (this.discarded) return;
    this.version = theirs.version;
    this.savedBody = theirs.body;
    this.attempted.clear();
    if (keep === "theirs") this.body = theirs.body;
    this.set(this.dirty ? { kind: "dirty" } : { kind: "saved" });
    void this.writeLocal();
    this.onSaved(theirs.body, theirs.version, countProse(theirs.body));
    if (this.dirty) await this.push();
  }
}

/** 这个标签页里打开过的章节。没同步完的留在这里，切回来时接着用 */
const open = new Map<string, ChapterSync>();
const opening = new Map<string, Promise<ChapterSync>>();

/** 必须在服务端删除成功后调用。离开写作台时的 flush 和迟到的保存响应都不能再补写。 */
export function discardChapters(ids: ReadonlySet<string>) {
  const discard = (sync: ChapterSync) => {
    sync.discard();
    open.delete(sync.chapterId);
  };
  for (const id of ids) {
    const sync = open.get(id);
    if (sync) discard(sync);
    void opening.get(id)?.then(discard, () => {});
  }
  void dropChapterDrafts(ids).catch((error) => console.warn("local draft cleanup failed", error));
}

type Load = () => Promise<ChapterDetail>;
type OnSaved = (chapterId: string, body: string, version: number, wordCount: number) => void;

/** 同一章同时只打开一次，否则两份保存引擎会互相当成冲突 */
export function openChapter(chapterId: string, load: Load, onSaved: OnSaved): Promise<ChapterSync> {
  let task = opening.get(chapterId);
  if (!task) {
    task = openOnce(chapterId, load, onSaved).finally(() => opening.delete(chapterId));
    opening.set(chapterId, task);
  }
  return task;
}

async function openOnce(chapterId: string, load: Load, onSaved: OnSaved): Promise<ChapterSync> {
  const existing = open.get(chapterId);
  if (existing) {
    if (existing.state.kind === "conflict") return existing;
    await Promise.race([existing.flush(), new Promise((r) => setTimeout(r, 1500))]);
    if (existing.pending) return existing;
  }
  const detail = await load();
  const sync = new ChapterSync(chapterId, detail.draft, detail.chapter.version, (b, v, w) => onSaved(chapterId, b, v, w));
  open.set(chapterId, sync);

  const orphans = await orphanDrafts(chapterId).catch(() => []);
  let recovered = false;
  for (const draft of orphans) {
    if (draft.body === detail.draft) {
      await dropDraft(chapterId, draft.tabId);
    } else if (!recovered) {
      recovered = true;
      await sync.recover(draft.body, draft.baseVersion);
      await dropDraft(chapterId, draft.tabId);
    } else {
      // 更早的那些改动存成快照，不丢
      await api("POST", `/chapters/${chapterId}/snapshots`, { reason: "conflict", body: draft.body })
        .then(() => dropDraft(chapterId, draft.tabId))
        .catch(() => {});
    }
  }
  return sync;
}

export const pendingChapters = () => [...open.values()].filter((s) => s.pending);
export const unsyncedChapters = () => pendingChapters().length;

window.addEventListener("online", () => open.forEach((s) => s.retryNow()));
document.addEventListener("visibilitychange", () => {
  if (document.visibilityState === "hidden") open.forEach((s) => s.retryNow());
});
