import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import { Link } from "react-router";
import { staleChange, type ChapterStory, type StoryChange } from "../../../shared/types";
import { useBible } from "../../ai/data";
import { api, ApiFailure, errorText } from "../../api";
import { queryClient } from "../../data";
import type { ChapterSync } from "../../editor/sync";
import { Button, Dialog, Field, toast } from "../../ui";

type Target = { chapterId: string; revision: number; chapterTitle?: string };
type Form = Target & { kind: "character" | "plant"; id?: string; text: string; characterId?: string; error?: string; conflict?: boolean };
type ChangeInput =
  | { op: "edit"; id: string; text: string }
  | { op: "remove" | "confirm"; id: string }
  | { op: "character"; characterId: string; text: string }
  | { op: "plant"; text: string }
  | { op: "resolve"; threadId: string };

export function StoryChanges({ novelId, sync }: { novelId: string; sync: ChapterSync }) {
  const { chapterId, version: draftVersion } = sync;
  const path = `/chapters/${chapterId}/story`;
  const query = useQuery({ queryKey: ["story", novelId, chapterId], queryFn: () => api<ChapterStory>("GET", path), staleTime: 0, gcTime: 0 });
  const bible = useBible(novelId);
  const [form, setForm] = useState<Form | null>(null);
  const [busy, setBusy] = useState(false);
  // 第一次改动使自动记录过期时才需要重算未收的伏笔。继续打字不反复下载全书记录。
  const { data, refetch } = query;
  useEffect(() => {
    if (data && draftVersion > data.version && data.changes.some((c) => !c.edited && c.sourceVersion === data.version)) {
      void refetch();
    }
  }, [data, draftVersion, refetch]);
  if (!query.data) return query.error
    ? <p role="alert">{errorText(query.error)} <button type="button" className="link" onClick={() => void query.refetch()}>重试</button></p>
    : <p role="status" className="quiet">正在整理故事变化……</p>;

  const { changes, open, before, revision, version, outdated } = query.data;
  const elsewhere = outdated.filter((ch) => ch.id !== chapterId);
  const here = { chapterId, revision };
  const people = bible.data?.filter((e) => e.kind === "character") ?? [];
  const available = people.filter((e) => !changes.some((c) => c.kind === "character" && c.ref === e.id));
  // 弹窗可能在改前章的伏笔。冲突时按原编号核对，绝不把手里的文字投给另一条记录。
  const latest = form?.conflict && form.id
    ? form.chapterId === chapterId
      ? changes.find((c) => c.id === form.id)
      : open.find((t) => t.chapterId === form.chapterId && t.id === form.id)
    : undefined;
  const latestRevision = latest && "revision" in latest ? latest.revision : revision;
  const canReview = form?.id ? !!latest : form?.kind === "plant" || available.some((e) => e.id === form?.characterId);
  const save = async (target: Target, data: ChangeInput) => {
    if (busy) return;
    setBusy(true);
    try {
      const confirmDraft = data.op === "confirm";
      if (confirmDraft && !(await sync.flush())) throw new Error("正文还没同步到服务器，稍后再核对");
      await api("PATCH", `/chapters/${target.chapterId}/story`, {
        ...data, baseRevision: target.revision, version: confirmDraft ? sync.version : undefined,
      });
      void queryClient.invalidateQueries({ queryKey: ["context"] });
      await queryClient.invalidateQueries({ queryKey: ["story", novelId] });
      setForm(null);
    } catch (error) {
      const conflict = error instanceof ApiFailure && error.code === "story_changed";
      if (conflict) {
        void queryClient.invalidateQueries({ queryKey: ["context"] });
        await queryClient.invalidateQueries({ queryKey: ["story", novelId] });
      }
      if (form) setForm({ ...form, conflict, error: errorText(error) });
      else toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const remove = (target: Target, id: string, resolve = false) => {
    if (confirm(resolve ? "撤销本章的收束，让伏笔重新出现在未收清单里？" : "删除这条记录？后续章节用到的前情也会改变。")) {
      void save(target, { op: "remove", id });
    }
  };
  const label = (item: StoryChange) => item.kind === "character"
    ? people.find((e) => e.id === item.ref)?.name ?? "人物"
    : item.kind === "plant" ? "埋下伏笔" : "收掉伏笔";
  const openForm = (item: StoryChange) => {
    if (item.kind !== "resolve") setForm({ ...here, kind: item.kind, id: item.id, text: item.text, characterId: item.kind === "character" ? item.ref : undefined });
  };
  return (
    <section className="story-changes">
      <h3>本章的变化</h3>
      <p className="hint">自动写章摘要时一起记录。改过的条目会保留，写本章时只用之前的变化。</p>
      {changes.some((c) => staleChange(c, version)) && (
        <p className="checks">正文改过，旧稿的自动记录已暂停使用。可以逐条确认、修改，或重写章摘要。</p>
      )}
      <ul aria-label="本章的变化">
        {changes.map((c) => (
          <li key={c.id}>
            <strong>{label(c)}</strong>{c.edited && <span className="quiet"> · 你改过</span>}
            {staleChange(c, version) && <span className="quiet"> · 来自旧稿</span>}
            <p>{c.kind === "resolve" ? before.find((t) => t.id === c.ref)?.text : c.text}</p>
            <div className="row">
              {staleChange(c, version) && (
                <button className="link" type="button" disabled={busy} onClick={() => void save(here, { op: "confirm", id: c.id })}>仍然适用</button>
              )}
              {c.kind !== "resolve" && <button className="link" type="button" disabled={busy} onClick={() => openForm(c)}>修改</button>}
              <button className="link" type="button" disabled={busy} onClick={() => remove(here, c.id, c.kind === "resolve")}>{c.kind === "resolve" ? "撤销收束" : "删除"}</button>
            </div>
          </li>
        ))}
      </ul>
      <div className="row">
        {available.length > 0 && <Button disabled={busy} onClick={() => setForm({ ...here, kind: "character", text: "", characterId: available[0]!.id })}>记人物状态</Button>}
        <Button disabled={busy} onClick={() => setForm({ ...here, kind: "plant", text: "" })}>埋下伏笔</Button>
      </div>
      {elsewhere.length > 0 && (
        <details>
          <summary>另有 {elsewhere.length} 章的旧稿记录待核对</summary>
          <ul>{elsewhere.map((ch) => (
            <li key={ch.id}><Link className="link" to={`/studio/${novelId}/${ch.id}`}>{ch.title}</Link></li>
          ))}</ul>
        </details>
      )}
      <h3>全书未收的伏笔（{open.length}）</h3>
      {!open.length && <p className="hint">还没有未收的伏笔。</p>}
      <ul aria-label="全书未收的伏笔">
        {open.map((t) => (
          <li key={t.id}>
            <Link className="link" to={`/studio/${novelId}/${t.chapterId}`}>{t.chapterTitle}</Link>
            <p>{t.text}</p>
            <div className="row">
              {before.some((b) => b.id === t.id) && !changes.some((c) => c.kind === "resolve" && c.ref === t.id) && (
                <button type="button" className="link" disabled={busy} onClick={() => void save(here, { op: "resolve", threadId: t.id })}>在本章收掉</button>
              )}
              <button type="button" className="link" disabled={busy} onClick={() => setForm({ ...t, kind: "plant" })}>修改</button>
              <button type="button" className="link" disabled={busy} onClick={() => remove(t, t.id)}>删除</button>
            </div>
          </li>
        ))}
      </ul>
      {form && (
        <Dialog title={form.kind === "plant" ? "伏笔" : "人物状态"} onClose={() => setForm(null)} guard dismissable={!busy}>
          <form onSubmit={(e) => {
            e.preventDefault();
            if (form.conflict) return;
            if (form.id) void save(form, { op: "edit", id: form.id, text: form.text });
            else if (form.kind === "plant") void save(form, { op: "plant", text: form.text });
            else if (form.characterId) void save(form, { op: "character", characterId: form.characterId, text: form.text });
          }}>
            {form.kind === "character" && <Field label="关联人物">{(id) => (
              <select id={id} disabled={busy || !!form.id || form.conflict} value={form.characterId} onChange={(e) => setForm({ ...form, characterId: e.target.value })}>
                {(form.id || form.conflict ? people : available).map((e) => <option key={e.id} value={e.id}>{e.name}</option>)}
              </select>
            )}</Field>}
            <Field label={form.kind === "character" ? "本章结束时的完整状态" : form.chapterTitle ? `《${form.chapterTitle}》埋下的伏笔` : "本章埋下的伏笔"} error={form.error}>
              {(id) => <textarea id={id} required readOnly={busy} rows={5} maxLength={500} value={form.text} onChange={(e) => setForm({ ...form, text: e.target.value })} />}
            </Field>
            {form.conflict && (
              query.error ? <Button onClick={() => void query.refetch()}>重新读取记录</Button> :
              canReview ? (
                <>
                  {latest && <p className="hint">当前保存的是「{latest.text}」</p>}
                  <Button onClick={() => setForm({ ...form, revision: latestRevision, conflict: false, error: undefined })}>保留输入，按最新版本继续编辑</Button>
                </>
              ) : <p className="hint">这条记录已移除或已由别人填写。请复制需要保留的文字，再关闭窗口查看最新记录。</p>
            )}
            <div className="dialog-actions">
              <Button disabled={busy} onClick={() => setForm(null)}>取消</Button>
              <Button type="submit" kind="primary" busy={busy} disabled={form.conflict || !form.text.trim()}>保存</Button>
            </div>
          </form>
        </Dialog>
      )}
    </section>
  );
}
