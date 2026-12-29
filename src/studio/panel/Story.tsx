import { useState } from "react";
import { Link } from "react-router";
import type { ChapterMeta, NovelDetail, Volume } from "../../../shared/types";
import { api, errorText } from "../../api";
import { useAutosave } from "../../autosave";
import { orderedChapters, queryClient, refreshNovel } from "../../data";
import { summarize, summarizeVolume, updateSummaries } from "../../ai/summaries";
import type { ChapterSync } from "../../editor/sync";
import { Button, toast } from "../../ui";
import { lacksSummary, staleSummary, staleVolume } from "../checks";

/** 前情：摘要和大纲。写后面的章节时，模型靠它们知道前面发生了什么 */
export function StoryTab({ detail, chapter, sync, onNovelSettings }: { detail: NovelDetail; chapter: ChapterMeta; sync: ChapterSync; onNovelSettings: () => void }) {
  const novelId = detail.novel.id;
  const volume = detail.volumes.find((v) => v.id === chapter.volumeId)!;
  const all = orderedChapters(detail);
  const [progress, setProgress] = useState<string | null>(null);
  const missing = all.filter(lacksSummary);
  const stale = all.filter((c) => staleSummary(c) && !c.summaryEdited);
  const edited = all.filter((c) => staleSummary(c) && c.summaryEdited);
  const oldVolumes = detail.volumes.filter((v) => v.id !== volume.id && staleVolume(v, detail.chapters));
  const fill = async (list: ChapterMeta[], volumeIds: string[] = []) => {
    setProgress("正在写……");
    await sync.flush();
    await updateSummaries(novelId, list, volumeIds, setProgress);
    setProgress(null);
  };
  const saveChapter = async (summary: string) => {
    await api("PATCH", `/chapters/${chapter.id}`, { summary });
    void refreshNovel(novelId);
    void queryClient.invalidateQueries({ queryKey: ["context"] });
  };
  return (
    <div className="tab-body">
      <p className="hint">写后面的章节时，模型靠这些摘要和大纲知道前面发生了什么。</p>
      {(missing.length > 0 || stale.length > 0 || edited.length > 0 || oldVolumes.length > 0) && (
        <ul className="checks">
          {missing.length > 0 && <li>有 {missing.length} 章还没有摘要。<button type="button" className="link" disabled={!!progress} onClick={() => void fill(missing)}>{progress ?? "全部写上"}</button></li>}
          {stale.length > 0 && <li>有 {stale.length} 章写完摘要后又改过。<button type="button" className="link" disabled={!!progress} onClick={() => void fill(stale)}>{progress ?? "重新写"}</button></li>}
          {edited.length > 0 && (
            <li>
              有 {edited.length} 章的摘要你改过，之后正文又变了，不会自动重写。点开看看还准不准：
              {edited.slice(0, 5).map((c) => <Link key={c.id} className="link" to={`/studio/${novelId}/${c.id}`}>{c.title}</Link>)}
              {edited.length > 5 && "……"}
            </li>
          )}
          {oldVolumes.map((v) => {
            const first = all.find((c) => c.volumeId === v.id);
            return (
              <li key={v.id}>
                {v.title}的章摘要变过，卷摘要可能过时了。
                {v.summaryEdited
                  ? <>你改过它，不会自动重写。{first && <Link className="link" to={`/studio/${novelId}/${first.id}`}>去看看</Link>}</>
                  : <button type="button" className="link" disabled={!!progress} onClick={() => void fill([], [v.id])}>{progress ?? "重新写"}</button>}
              </li>
            );
          })}
        </ul>
      )}
      <Summary
        key={chapter.id}
        label={`《${chapter.title}》的摘要`}
        value={chapter.summary}
        edited={chapter.summaryEdited}
        stale={staleSummary(chapter) ? "正文在这之后改过。" : undefined}
        disabled={chapter.wordCount === 0}
        save={saveChapter}
        write={async () => {
          if (!(await sync.flush())) throw new Error("正文还没同步到服务器，稍后再试");
          await summarize(novelId, chapter.id);
        }}
      />
      <VolumeFields key={volume.id} novelId={novelId} volume={volume} stale={staleVolume(volume, detail.chapters)} />
      <p className="hint">全书大纲在<button type="button" className="link" onClick={onNovelSettings}>全书设置</button>里。</p>
    </div>
  );
}

function VolumeFields({ novelId, volume, stale }: { novelId: string; volume: Volume; stale: boolean }) {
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
        edited={volume.summaryEdited}
        stale={stale ? "这一卷的章摘要在这之后变过。" : undefined}
        save={async (summary) => {
          await api("PATCH", `/volumes/${volume.id}`, { summary });
          void refreshNovel(novelId);
          void queryClient.invalidateQueries({ queryKey: ["context"] });
        }}
        write={() => summarizeVolume(novelId, volume.id)}
      />
    </>
  );
}

function Summary({ label, value, note, edited, stale, disabled, save, write }: {
  label: string; value: string; note?: string; /** 作者改过 */ edited: boolean; /** 为什么可能过时了 */ stale?: string; disabled?: boolean;
  save: (text: string) => Promise<unknown>; write: () => Promise<unknown>;
}) {
  const form = useAutosave(value, save);
  const [busy, setBusy] = useState(false);
  const run = async () => {
    const mine = edited || form.status !== "saved";
    if (form.value.trim() && !confirm(mine ? "这份摘要你改过，重新写会盖掉你改的内容，继续吗？" : "重新写会盖掉现在的摘要，继续吗？")) return;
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
  // 原样再交一次，就是告诉服务端这份摘要对现在的内容仍然适用
  const keep = async () => {
    try {
      if (await form.flush()) await save(form.value);
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    }
  };
  return (
    <div className="field summary">
      <div className="row">
        <label htmlFor={label}>{label}</label>
        <span className="spacer" />
        <Button busy={busy} disabled={disabled} title={disabled ? "这一章还没有内容" : undefined} onClick={() => void run()}>{busy ? "正在写……" : form.value.trim() ? "重新写" : "自动写"}</Button>
      </div>
      <textarea id={label} rows={6} maxLength={4000} readOnly={busy} value={form.value} onChange={(e) => form.change(e.target.value)} />
      {stale && !busy && <p className="hint">{stale}{edited && "你改过这份摘要，不会自动重写。"}<button type="button" className="link" onClick={() => void keep()}>不用改，仍然适用</button></p>}
      {note && <p className="hint">{note}</p>}
    </div>
  );
}
