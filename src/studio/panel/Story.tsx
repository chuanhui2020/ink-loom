import { useIsMutating, useMutation } from "@tanstack/react-query";
import { useState } from "react";
import { Link } from "react-router";
import { type ChapterMeta, lastSummaryAt, type NovelDetail, pausedSummary, type SummaryResult, type Volume } from "../../../shared/types";
import { api, errorText } from "../../api";
import { saveMaterial, useAutosave, useBookForms } from "../../autosave";
import type { SaveField } from "../../fields";
import { orderedChapters, refreshNovel } from "../../data";
import { summarize, summarizeVolume, useSummaryBatch } from "../../ai/summaries";
import { summaryMessage } from "../../ai/summary-result";
import type { ChapterSync } from "../../editor/sync";
import { Button, toast } from "../../ui";
import { StoryChanges } from "./StoryChanges";
import { MaterialConflict } from "./MaterialConflict";
import { canSummarizeVolume, lacksSummary, staleSummary, staleVolume } from "../checks";

async function confirmSummary(novelId: string, path: string, data: { summary: string } & (
  { version: number } | { orderVersion: number; lastSummaryAt: number | null }
)) {
  try {
    await api("POST", `${path}/confirm-summary`, data);
  } finally {
    await refreshNovel(novelId);
  }
}

/** 前情：摘要和大纲。写后面的章节时，模型靠它们知道前面发生了什么 */
export function StoryTab({ detail, chapter, sync, onNovelSettings }: { detail: NovelDetail; chapter: ChapterMeta; sync: ChapterSync; onNovelSettings: () => void }) {
  const novelId = detail.novel.id;
  const forms = useBookForms();
  const volume = detail.volumes.find((v) => v.id === chapter.volumeId)!;
  const all = orderedChapters(detail);
  const { progress, fill } = useSummaryBatch(novelId);
  const missing = all.filter(lacksSummary);
  const stale = all.filter((c) => c.wordCount > 0 && staleSummary(c) && !c.summaryEdited);
  const paused = all.filter(pausedSummary);
  const edited = all.filter((c) => staleSummary(c) && c.summaryEdited);
  const oldVolumes = detail.volumes.filter((v) => v.id !== volume.id && staleVolume(v, all) && all.some((c) => c.volumeId === v.id));
  return (
    <div className="tab-body">
      <p className="hint">写后面的章节时，模型靠这些摘要和大纲知道前面发生了什么。</p>
      {(missing.length > 0 || stale.length > 0 || paused.length > 0 || edited.length > 0 || oldVolumes.length > 0) && (
        <ul className="checks">
          {missing.length > 0 && <li>有 {missing.length} 章还没有摘要。<button type="button" className="link" disabled={!!progress} onClick={() => void fill(missing)}>{progress ?? "全部写上"}</button></li>}
          {stale.length > 0 && <li>有 {stale.length} 章写完摘要后又改过。<button type="button" className="link" disabled={!!progress} onClick={() => void fill(stale)}>{progress ?? "重新写"}</button></li>}
          {paused.length > 0 && (
            <li>
              有 {paused.length} 章清空了正文，旧自动摘要已暂停使用。
              {paused.slice(0, 5).map((c) => <Link key={c.id} className="link" to={`/studio/${novelId}/${c.id}`}>{c.title}</Link>)}
              {paused.length > 5 && "……"}
            </li>
          )}
          {edited.length > 0 && (
            <li>
              有 {edited.length} 章的摘要你改过，之后正文又变了，不会自动重写。点开看看还准不准：
              {edited.slice(0, 5).map((c) => <Link key={c.id} className="link" to={`/studio/${novelId}/${c.id}`}>{c.title}</Link>)}
              {edited.length > 5 && "……"}
            </li>
          )}
          {oldVolumes.map((v) => {
            const first = all.find((c) => c.volumeId === v.id)!;
            return (
              <li key={v.id}>
                {v.title}{v.summaryOrderChanged ? "的目录变了或有章摘要被移除，已暂停使用旧卷摘要。" : "的章摘要变过，卷摘要可能过时了。"}
                {v.summaryEdited && "你改过它，不会自动重写。"}
                <Link className="link" to={`/studio/${novelId}/${first.id}`}>去看看</Link>
                {!v.summaryEdited && canSummarizeVolume(v, all) && (
                  <button type="button" className="link" disabled={!!progress} onClick={() => void fill([], [v.id])}>{progress ?? "重新写"}</button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      <Summary
        key={chapter.id}
        kind="chapter"
        id={chapter.id}
        label={`《${chapter.title}》的摘要`}
        value={chapter.summary}
        edited={chapter.summaryEdited}
        stale={pausedSummary(chapter) ? "正文已清空，确认前不会发送这份自动摘要。" : staleSummary(chapter) ? "正文在这之后改过。" : undefined}
        disabled={chapter.wordCount === 0 ? "这一章还没有内容" : undefined}
        save={(value, base) => saveMaterial(`/chapters/${chapter.id}`, "summary", value, base, () => void refreshNovel(novelId))}
        review={async (summary) => {
          if (!(await sync.flush())) throw new Error("正文还没同步到服务器，稍后再核对");
          await confirmSummary(novelId, `/chapters/${chapter.id}`, { summary, version: sync.version });
        }}
        write={async (expectedSummary) => {
          if (!(await sync.flush())) throw new Error("正文还没同步到服务器，稍后再试");
          if (!(await forms.brief.flush((id) => id === chapter.id))) throw new Error("生成单还没保存，请稍后再试");
          return summarize(novelId, chapter.id, { expectedSummary });
        }}
      />
      <StoryChanges novelId={novelId} sync={sync} />
      <VolumeFields key={volume.id} novelId={novelId} volume={volume} chapters={all} />
      <p className="hint">全书大纲在<button type="button" className="link" onClick={onNovelSettings}>全书设置</button>里。</p>
    </div>
  );
}

function VolumeFields({ novelId, volume, chapters }: { novelId: string; volume: Volume; chapters: ChapterMeta[] }) {
  const canWrite = canSummarizeVolume(volume, chapters);
  const forms = useBookForms();
  const outline = useAutosave(forms.outline, volume.id, volume.outline, (value, base) =>
    saveMaterial(`/volumes/${volume.id}`, "outline", value, base, () => void refreshNovel(novelId)));
  return (
    <>
      <div className="field">
        <label htmlFor="volume-outline">{volume.title}的大纲</label>
        <textarea id="volume-outline" rows={6} maxLength={20000} placeholder="这一卷要讲什么、怎么收束。可以不写" value={outline.value} onChange={(e) => outline.change(e.target.value)} />
        {outline.status === "error" && <RetrySave flush={outline.flush} />}
        {outline.status === "conflict" && <MaterialConflict label="卷大纲" form={outline} />}
      </div>
      <Summary
        kind="volume"
        id={volume.id}
        label={`${volume.title}的摘要`}
        value={volume.summary}
        note={!canWrite ? "自动写卷摘要需要先写至少一份章摘要。" : volume.summary ? undefined : "写到后面的卷时，用它代替这一卷每章的摘要"}
        disabled={canWrite ? undefined : "先给本卷的章节写摘要"}
        edited={volume.summaryEdited}
        stale={staleVolume(volume, chapters) ? volume.summaryOrderChanged
          ? "卷内目录变了或有章摘要被移除。确认或重写前，写后文时会改用各章摘要。" : "这一卷的章摘要在这之后变过。" : undefined}
        save={(value, base) => saveMaterial(`/volumes/${volume.id}`, "summary", value, base, () => void refreshNovel(novelId))}
        review={(summary) => confirmSummary(novelId, `/volumes/${volume.id}`, {
          summary, orderVersion: volume.orderVersion,
          lastSummaryAt: lastSummaryAt(chapters.filter((c) => c.volumeId === volume.id)),
        })}
        write={async (expectedSummary) => {
          const saved = await forms.chapter.flush((id) => chapters.some((c) => c.id === id && c.volumeId === volume.id));
          if (!saved) throw new Error("卷内的章摘要还没保存，请稍后再试");
          return summarizeVolume(novelId, volume.id, { expectedSummary });
        }}
      />
    </>
  );
}

function RetrySave({ flush }: { flush: () => Promise<boolean> }) {
  return <p className="field-error" role="alert">修改未保存。<button type="button" className="link" onClick={() => void flush()}>重试保存</button></p>;
}

function Summary({ kind, id, label, value, note, edited, stale, disabled, save, review, write }: {
  kind: "volume" | "chapter"; id: string;
  label: string; value: string; note?: string; /** 作者改过 */ edited: boolean; /** 为什么可能过时了 */ stale?: string; disabled?: string;
  save: SaveField<string>; review: (text: string) => Promise<void>; write: (expectedSummary: string) => Promise<SummaryResult | null | undefined>;
}) {
  const forms = useBookForms();
  const form = useAutosave(forms[kind], id, value, save);
  const mutationKey = ["summary", kind, id];
  const busy = useIsMutating({ mutationKey }) > 0;
  const task = useMutation({
    mutationKey, gcTime: 0,
    mutationFn: async (expectedSummary: string) => {
      if (!(await form.flush())) return;
      const result = await write(expectedSummary);
      toast(result ? summaryMessage[result] : "摘要写好了");
    },
    onError: (error) => toast(errorText(error), { tone: "error" }),
  });
  const run = () => {
    const mine = edited || form.status !== "saved";
    if (form.value.trim() && !confirm(mine ? "这份摘要你改过，重新写会盖掉你改的内容，继续吗？" : "重新写会盖掉现在的摘要，继续吗？")) return;
    task.mutate(form.value);
  };
  const [reviewing, setReviewing] = useState(false);
  const keep = async () => {
    setReviewing(true);
    try {
      await review(form.value);
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setReviewing(false);
    }
  };
  return (
    <div className="field summary">
      <div className="row">
        <label htmlFor={label}>{label}</label>
        <span className="spacer" />
        <Button busy={busy} disabled={!!disabled || reviewing || form.status === "conflict"} title={disabled} onClick={() => void run()}>{busy ? "正在写……" : form.value.trim() ? "重新写" : "自动写"}</Button>
      </div>
      <textarea id={label} rows={6} maxLength={kind === "volume" ? 10000 : 4000} readOnly={busy || reviewing} value={form.value} onChange={(e) => form.change(e.target.value)} />
      {form.status === "error" && <RetrySave flush={form.flush} />}
      {form.status === "conflict" && <MaterialConflict label={kind === "chapter" ? "章摘要" : "卷摘要"} form={form} />}
      {stale && !busy && form.status === "saved" && <p className="hint">{stale}{edited && "你改过这份摘要，不会自动重写。"}<button type="button" className="link" disabled={reviewing} onClick={() => void keep()}>不用改，仍然适用</button></p>}
      {note && <p className="hint">{note}</p>}
    </div>
  );
}
