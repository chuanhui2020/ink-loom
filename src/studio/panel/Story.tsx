import { useState } from "react";
import type { ChapterMeta, NovelDetail, Volume } from "../../../shared/types";
import { api, errorText } from "../../api";
import { useAutosave } from "../../autosave";
import { orderedChapters, patchChapterMeta, queryClient, refreshNovel } from "../../data";
import { runHelper } from "../../ai/data";
import { summarize, summarizeAll } from "../../ai/summaries";
import type { ChapterSync } from "../../editor/sync";
import { Button, toast } from "../../ui";
import { lacksSummary, staleSummary } from "../checks";

/** 前情：摘要和大纲。写后面的章节时，模型靠它们知道前面发生了什么 */
export function StoryTab({ detail, chapter, sync, onNovelSettings }: { detail: NovelDetail; chapter: ChapterMeta; sync: ChapterSync; onNovelSettings: () => void }) {
  const novelId = detail.novel.id;
  const volume = detail.volumes.find((v) => v.id === chapter.volumeId)!;
  const all = orderedChapters(detail);
  const [progress, setProgress] = useState<string | null>(null);
  const missing = all.filter(lacksSummary);
  const stale = all.filter(staleSummary);
  const fill = async (list: ChapterMeta[]) => {
    setProgress(`正在写 0 / ${list.length}`);
    await sync.flush();
    await summarizeAll(novelId, list, (n) => setProgress(`正在写 ${n} / ${list.length}`));
    setProgress(null);
  };
  return (
    <div className="tab-body">
      <p className="hint">写后面的章节时，模型靠这些摘要和大纲知道前面发生了什么。</p>
      {(missing.length > 0 || stale.length > 0) && (
        <ul className="checks">
          {missing.length > 0 && <li>有 {missing.length} 章还没有摘要。<button type="button" className="link" disabled={!!progress} onClick={() => void fill(missing)}>{progress ?? "全部写上"}</button></li>}
          {stale.length > 0 && <li>有 {stale.length} 章写完摘要后又改过。<button type="button" className="link" disabled={!!progress} onClick={() => void fill(stale)}>{progress ?? "重新写"}</button></li>}
        </ul>
      )}
      <Summary
        key={chapter.id}
        label={`《${chapter.title}》的摘要`}
        value={chapter.summary}
        note={staleSummary(chapter) ? "正文在这之后改过" : undefined}
        disabled={chapter.wordCount === 0}
        save={async (summary) => {
          await api("PATCH", `/chapters/${chapter.id}`, { summary });
          patchChapterMeta(novelId, chapter.id, { summary });
          void queryClient.invalidateQueries({ queryKey: ["context"] });
        }}
        write={async () => {
          if (!(await sync.flush())) throw new Error("正文还没同步到服务器，稍后再试");
          await summarize(novelId, chapter.id);
        }}
      />
      <VolumeFields key={volume.id} novelId={novelId} volume={volume} />
      <p className="hint">全书大纲在<button type="button" className="link" onClick={onNovelSettings}>全书设置</button>里。</p>
    </div>
  );
}

function VolumeFields({ novelId, volume }: { novelId: string; volume: Volume }) {
  const outline = useAutosave(volume.outline, async (value) => {
    await api("PATCH", `/volumes/${volume.id}`, { outline: value });
    void refreshNovel(novelId);
  });
  return (
    <>
      <div className="field">
        <label htmlFor="volume-outline">{volume.title}的大纲</label>
        <textarea id="volume-outline" rows={6} maxLength={20000} placeholder="这一卷要讲什么、怎么收束。可以不写" value={outline.value} onChange={(e) => outline.change(e.target.value)} />
      </div>
      <Summary
        label={`${volume.title}的摘要`}
        value={volume.summary}
        note={volume.summary ? undefined : "写到后面的卷时，用它代替这一卷每章的摘要"}
        save={async (summary) => {
          await api("PATCH", `/volumes/${volume.id}`, { summary });
          void refreshNovel(novelId);
        }}
        write={async () => {
          await runHelper(`/volumes/${volume.id}/summarize`, {});
          await refreshNovel(novelId);
        }}
      />
    </>
  );
}

function Summary({ label, value, note, disabled, save, write }: { label: string; value: string; note?: string; disabled?: boolean; save: (text: string) => Promise<unknown>; write: () => Promise<unknown> }) {
  const form = useAutosave(value, save);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    if (form.value.trim() && !confirm("重新写会盖掉现在的摘要，继续吗？")) return;
    setBusy(true);
    try {
      await form.flush();
      await write();
      toast("摘要写好了");
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="field summary">
      <div className="row">
        <label htmlFor={label}>{label}</label>
        <span className="spacer" />
        <Button busy={busy} disabled={disabled} title={disabled ? "这一章还没有内容" : undefined} onClick={() => void run()}>{busy ? "正在写……" : form.value.trim() ? "重新写" : "自动写"}</Button>
      </div>
      <textarea id={label} rows={6} maxLength={4000} value={form.value} onChange={(e) => form.change(e.target.value)} />
      {note && <p className="hint">{note}</p>}
    </div>
  );
}
