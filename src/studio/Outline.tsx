import { type DragEvent, useState } from "react";
import { useNavigate } from "react-router";
import type { ChapterMeta, NovelDetail, Volume } from "../../shared/types";
import { api, errorText } from "../api";
import { discardBookFields } from "../autosave";
import { useNovelJobs } from "../ai/data";
import { queryClient, refreshNovel } from "../data";
import { Button, formatWords, IconButton, Menu, toast } from "../ui";

type Order = { id: string; chapters: string[] }[];
type Drop = { volumeId: string; index: number } | null;

const orderOf = (detail: NovelDetail): Order =>
  detail.volumes.map((v) => ({
    id: v.id,
    chapters: detail.chapters.filter((c) => c.volumeId === v.id).sort((a, b) => a.position - b.position).map((c) => c.id),
  }));

const publishMark = (c: ChapterMeta) =>
  c.publishedAt === null ? null : c.publishedVersion === c.version && c.publishedTitle === c.title ? "已发布" : "有改动未发布";

export function Outline({ detail, chapterId }: { detail: NovelDetail; chapterId: string }) {
  const navigate = useNavigate();
  const novelId = detail.novel.id;
  const [editing, setEditing] = useState<string | null>(null);
  const [dragging, setDragging] = useState<string | null>(null);
  const [drop, setDrop] = useState<Drop>(null);
  const jobs = useNovelJobs(novelId).data ?? [];
  const draftMark = (id: string) => {
    const mine = jobs.filter((j) => j.chapterId === id && j.disposition === "pending");
    return mine.some((j) => j.status === "running") ? "正在生成" : mine.length ? "有待处理的 AI 稿" : null;
  };
  const order = orderOf(detail);
  const byId = new Map(detail.chapters.map((c) => [c.id, c]));

  const run = async (work: () => Promise<unknown>) => {
    try {
      await work();
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    }
    await refreshNovel(novelId);
  };

  const saveOrder = (next: Order) => {
    // 先改界面再存，失败会随刷新恢复
    queryClient.setQueryData<NovelDetail>(["novel", novelId], (d) => {
      if (!d) return d;
      const place = new Map(next.flatMap((v, vi) => v.chapters.map((id, ci) => [id, { volumeId: v.id, position: ci, vi }] as const)));
      return {
        ...d,
        volumes: next.map((v, position) => ({ ...d.volumes.find((x) => x.id === v.id)!, position })),
        chapters: d.chapters.map((c) => ({ ...c, volumeId: place.get(c.id)!.volumeId, position: place.get(c.id)!.position })),
      };
    });
    void run(() => api("PUT", `/novels/${novelId}/order`, { volumes: next }));
  };

  const moveChapter = (id: string, to: { volumeId: string; index: number }) => {
    const from = order.find((v) => v.chapters.includes(id))!;
    const at = from.chapters.indexOf(id);
    const index = from.id === to.volumeId && at < to.index ? to.index - 1 : to.index;
    if (from.id === to.volumeId && at === index) return;
    const next = order.map((v) => ({ id: v.id, chapters: v.chapters.filter((c) => c !== id) }));
    next.find((v) => v.id === to.volumeId)!.chapters.splice(index, 0, id);
    saveOrder(next);
  };

  /** 菜单里的上移下移，走到卷的边上会进入相邻的卷 */
  const step = (id: string, delta: -1 | 1) => {
    const vi = order.findIndex((v) => v.chapters.includes(id));
    const list = order[vi]!.chapters;
    const at = list.indexOf(id);
    if (delta < 0) {
      if (at > 0) moveChapter(id, { volumeId: order[vi]!.id, index: at - 1 });
      else if (vi > 0) moveChapter(id, { volumeId: order[vi - 1]!.id, index: order[vi - 1]!.chapters.length });
    } else if (at < list.length - 1) moveChapter(id, { volumeId: order[vi]!.id, index: at + 2 });
    else if (vi < order.length - 1) moveChapter(id, { volumeId: order[vi + 1]!.id, index: 0 });
  };

  const moveVolume = (index: number, delta: -1 | 1) => {
    const next = [...order];
    const [item] = next.splice(index, 1);
    next.splice(index + delta, 0, item!);
    saveOrder(next);
  };

  const addChapter = (volume: Volume) =>
    run(async () => {
      const { id } = await api<{ id: string }>("POST", `/volumes/${volume.id}/chapters`, { title: nextChapterTitle(detail) });
      await refreshNovel(novelId);
      void navigate(`/studio/${novelId}/${id}`);
    });

  const removeChapter = (chapter: ChapterMeta) => {
    if (!confirm(`删除《${chapter.title}》？正文和它的历史版本会一起删掉，无法恢复。`)) return;
    void run(async () => {
      await api("DELETE", `/chapters/${chapter.id}`);
      discardBookFields(novelId, { chapterId: chapter.id });
      if (chapter.id === chapterId) void navigate(`/studio/${novelId}`, { replace: true });
    });
  };

  const rename = (path: string, title: string, old: string) => {
    setEditing(null);
    if (title.trim() && title.trim() !== old) void run(() => api("PATCH", path, { title: title.trim() }));
  };

  const over = (e: DragEvent, target: NonNullable<Drop>) => {
    if (!dragging) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "move";
    if (drop?.volumeId !== target.volumeId || drop.index !== target.index) setDrop(target);
  };

  const last = detail.volumes[detail.volumes.length - 1];

  return (
    <nav className="outline" aria-label="目录">
      <header className="outline-head">
        <h2>目录</h2>
        <span className="numbers">{detail.chapters.length} 章，{formatWords(detail.chapters.reduce((n, c) => n + c.wordCount, 0))}</span>
      </header>
      <div className="outline-list">
      {detail.volumes.map((volume, vi) => {
        const ids = order[vi]!.chapters;
        return (
          <section
            key={volume.id}
            onDragOver={(e) => over(e, { volumeId: volume.id, index: ids.length })}
            onDrop={(e) => {
              e.preventDefault();
              if (dragging && drop) moveChapter(dragging, drop);
              setDragging(null);
              setDrop(null);
            }}
          >
            <header>
              {editing === volume.id ? (
                <Rename value={volume.title} onDone={(t) => rename(`/volumes/${volume.id}`, t, volume.title)} />
              ) : (
                <h3 onDoubleClick={() => setEditing(volume.id)}>{volume.title}</h3>
              )}
              <IconButton className="add" icon="plus" label={`在${volume.title}里新建章节`} onClick={() => void addChapter(volume)} />
              <Menu
                label={`${volume.title}的操作`}
                items={[
                  { label: "重命名", onSelect: () => setEditing(volume.id) },
                  { label: "上移", onSelect: () => moveVolume(vi, -1), disabled: vi === 0 },
                  { label: "下移", onSelect: () => moveVolume(vi, 1), disabled: vi === detail.volumes.length - 1 },
                  { label: "删除这一卷", danger: true, disabled: ids.length > 0 || detail.volumes.length === 1, onSelect: () => void run(async () => {
                    await api("DELETE", `/volumes/${volume.id}`);
                    discardBookFields(novelId, { volumeId: volume.id });
                  }) },
                ]}
              />
            </header>
            <ol>
              {ids.map((id, ci) => {
                const chapter = byId.get(id)!;
                const mark = publishMark(chapter);
                const draft = draftMark(id);
                const line = drop?.volumeId === volume.id && dragging !== id ? (drop.index === ci ? "drop-before" : drop.index === ci + 1 && ci === ids.length - 1 ? "drop-after" : "") : "";
                return (
                  <li
                    key={id}
                    className={`${id === chapterId ? "active" : ""} ${dragging === id ? "dragging" : ""} ${line}`}
                    draggable={editing !== id}
                    onDragStart={(e) => {
                      e.dataTransfer.effectAllowed = "move";
                      e.dataTransfer.setData("text/plain", chapter.title);
                      setDragging(id);
                    }}
                    onDragEnd={() => { setDragging(null); setDrop(null); }}
                    onDragOver={(e) => {
                      const box = e.currentTarget.getBoundingClientRect();
                      over(e, { volumeId: volume.id, index: e.clientY < box.top + box.height / 2 ? ci : ci + 1 });
                    }}
                  >
                    {editing === id ? (
                      <Rename value={chapter.title} onDone={(t) => rename(`/chapters/${id}`, t, chapter.title)} />
                    ) : (
                      <a
                        href={`/studio/${novelId}/${id}`}
                        aria-current={id === chapterId ? "page" : undefined}
                        draggable={false}
                        onClick={(e) => {
                          if (e.metaKey || e.ctrlKey || e.shiftKey) return;
                          e.preventDefault();
                          void navigate(`/studio/${novelId}/${id}`);
                        }}
                      >
                        <span className="name">{chapter.title}</span>
                        <span className="meta">
                          {draft && <i className={draft === "正在生成" ? "stitch live" : "stitch"} role="img" aria-label={draft} title={draft} />}
                          {chapter.wordCount ? chapter.wordCount.toLocaleString("zh-CN") : "空"}
                          {mark && <i className={mark === "已发布" ? "dot on" : "dot changed"} role="img" aria-label={mark} title={mark} />}
                        </span>
                      </a>
                    )}
                    <Menu
                      label={`${chapter.title}的操作`}
                      items={[
                        { label: "重命名", onSelect: () => setEditing(id) },
                        { label: "上移", onSelect: () => step(id, -1), disabled: vi === 0 && ci === 0 },
                        { label: "下移", onSelect: () => step(id, 1), disabled: vi === order.length - 1 && ci === ids.length - 1 },
                        { label: "删除这一章", danger: true, onSelect: () => removeChapter(chapter) },
                      ]}
                    />
                  </li>
                );
              })}
            </ol>
          </section>
        );
      })}
      </div>
      <footer className="outline-foot">
        {last && <Button title={`加在“${last.title}”的末尾`} onClick={() => void addChapter(last)}>新建章节</Button>}
        <Button onClick={() => void run(() => api("POST", `/novels/${novelId}/volumes`, { title: `第${cn(detail.volumes.length + 1)}卷` }))}>新建一卷</Button>
      </footer>
    </nav>
  );
}

function Rename({ value, onDone }: { value: string; onDone: (title: string) => void }) {
  return (
    <input
      className="rename"
      defaultValue={value}
      maxLength={100}
      autoFocus
      aria-label="新名字"
      onFocus={(e) => e.currentTarget.select()}
      onBlur={(e) => onDone(e.currentTarget.value)}
      onKeyDown={(e) => {
        // 输入法选词时的回车不算确认
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") e.currentTarget.blur();
        if (e.key === "Escape") {
          e.currentTarget.value = value;
          e.currentTarget.blur();
        }
      }}
    />
  );
}

const DIGITS = "零一二三四五六七八九";
/** 1 到 9999 的中文数字 */
export function cn(n: number): string {
  if (n >= 10000) return String(n);
  let out = "";
  let zero = false;
  for (const [unit, name] of [[1000, "千"], [100, "百"], [10, "十"], [1, ""]] as const) {
    const d = Math.floor(n / unit) % 10;
    if (d === 0) {
      zero = out !== "";
      continue;
    }
    out += (zero ? "零" : "") + DIGITS[d] + name;
    zero = false;
  }
  return out.replace(/^一十/, "十");
}

function nextChapterTitle(detail: NovelDetail): string {
  const arabic = detail.chapters.some((c) => /^第\d+章/.test(c.title));
  const n = detail.chapters.length + 1;
  return arabic ? `第${n}章` : `第${cn(n)}章`;
}
