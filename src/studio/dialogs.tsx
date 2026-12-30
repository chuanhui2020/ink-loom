import type { Editor } from "@tiptap/core";
import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { countProse, proseToHtml } from "../../shared/prose";
import { CONSTRAINTS } from "../../shared/templates";
import { type ConstraintKey, type Novel, type NovelSettings, type SnapshotMeta, type SnapshotReason, WORDS_MAX, WORDS_MIN } from "../../shared/types";
import { api, errorText } from "../api";
import { queryClient, refreshNovel } from "../data";
import { discardBookFields } from "../autosave";
import { docToProse, proseToJson } from "../editor/doc";
import type { ChapterSync } from "../editor/sync";
import { ImportDialog } from "../pages/ImportDialog";
import { Button, Dialog, Field, formatTime, formatWords, toast } from "../ui";

/** 只读的正文预览。HTML 由共享的渲染函数生成，文字都已转义 */
export function ProsePreview({ body }: { body: string }) {
  const html = useMemo(() => proseToHtml(body), [body]);
  return <div className="prose preview" tabIndex={0} dangerouslySetInnerHTML={{ __html: html }} />;
}

export function ConflictDialog({ sync, theirs, onResolved }: {
  sync: ChapterSync; theirs: { body: string }; onResolved: (kept: "mine" | "theirs") => void;
}) {
  const [busy, setBusy] = useState(false);
  const choose = async (keep: "mine" | "theirs") => {
    setBusy(true);
    try {
      await sync.resolve(keep);
      toast("没选的那一份已存到历史版本里");
      onResolved(keep);
    } catch (error) {
      toast(errorText(error), { tone: "error" });
      setBusy(false);
    }
  };
  return (
    <Dialog title="这一章有两份不同的内容" onClose={() => {}} wide dismissable={false}>
      <p>它在别的窗口或设备上也被改过。选一份继续写，另一份会存进历史版本，随时能找回。</p>
      <div className="versus">
        {([["mine", "这里的内容", sync.body], ["theirs", "服务器上的内容", theirs.body]] as const).map(([key, label, body]) => (
          <section key={key}>
            <h3>{label}<span>{formatWords(countProse(body))}</span></h3>
            <ProsePreview body={body} />
            <Button kind="primary" busy={busy} onClick={() => void choose(key)}>用{label}</Button>
          </section>
        ))}
      </div>
    </Dialog>
  );
}

const REASONS: Record<SnapshotReason, string> = {
  auto: "自动保存",
  publish: "发布时",
  "before-ai": "采用 AI 文字前",
  conflict: "冲突时没选的一份",
  restore: "恢复旧版本前",
};

export function HistoryDialog({ chapterId, editor, onClose }: { chapterId: string; editor: Editor; onClose: () => void }) {
  const [picked, setPicked] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const list = useQuery({
    queryKey: ["snapshots", chapterId],
    queryFn: () => api<SnapshotMeta[]>("GET", `/chapters/${chapterId}/snapshots`),
    staleTime: 0,
  });
  const current = picked ?? list.data?.[0]?.id ?? null;
  const body = useQuery({
    queryKey: ["snapshot", current],
    queryFn: () => api<{ body: string }>("GET", `/chapters/${chapterId}/snapshots/${current}`),
    enabled: !!current,
    staleTime: Infinity,
  });
  const restore = async () => {
    setBusy(true);
    try {
      await api("POST", `/chapters/${chapterId}/snapshots`, { reason: "restore", body: docToProse(editor.state.doc) });
      editor.commands.setContent(proseToJson(body.data!.body), { emitUpdate: true });
      toast("已恢复到这个版本");
      onClose();
    } catch (error) {
      toast(errorText(error), { tone: "error" });
      setBusy(false);
    }
  };
  return (
    <Dialog title="历史版本" onClose={onClose} wide>
      {list.isPending && <p className="quiet">正在加载……</p>}
      {list.error && <p className="quiet">{errorText(list.error)}</p>}
      {list.data?.length === 0 && <p className="quiet">还没有历史版本。写作过程中每隔一段时间会自动留一份，发布和大段删改时也会留。</p>}
      {!!list.data?.length && (
        <div className="history">
          <ul>
            {list.data.map((s) => (
              <li key={s.id}>
                <button type="button" aria-pressed={s.id === current} onClick={() => setPicked(s.id)}>
                  <span>{formatTime(s.createdAt)}</span>
                  <small>{REASONS[s.reason]} · {formatWords(s.wordCount)}</small>
                </button>
              </li>
            ))}
          </ul>
          <section>
            {body.data ? <ProsePreview body={body.data.body} /> : <p className="quiet">正在加载……</p>}
            <div className="dialog-actions">
              <Button kind="primary" busy={busy} disabled={!body.data} onClick={() => void restore()}>恢复这个版本</Button>
            </div>
          </section>
        </div>
      )}
    </Dialog>
  );
}

export function NovelDialog({ novel, tab: first, onClose }: { novel: Novel; tab: "info" | "writing"; onClose: () => void }) {
  const [tab, setTab] = useState(first);
  // 两页各存各的。存完一页时另一页还有改动，就翻过去，不直接关
  const touched = useRef({ info: false, writing: false });
  const done = (saved: "info" | "writing") => {
    touched.current[saved] = false;
    const other = saved === "info" ? "writing" : "info";
    if (!touched.current[other]) return onClose();
    setTab(other);
    toast("已保存。这一页还有没保存的改动");
  };
  return (
    <Dialog title={novel.title} onClose={onClose} guard>
      <div className="tabbar" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "writing"} onClick={() => setTab("writing")}>写作设置</button>
        <button type="button" role="tab" aria-selected={tab === "info"} onClick={() => setTab("info")}>作品信息</button>
      </div>
      <div hidden={tab !== "writing"} onChange={() => (touched.current.writing = true)}><WritingForm novel={novel} onSaved={() => done("writing")} onCancel={onClose} /></div>
      <div hidden={tab !== "info"} onChange={() => (touched.current.info = true)}><InfoForm novel={novel} onSaved={() => done("info")} onCancel={onClose} /></div>
    </Dialog>
  );
}

const CONSTRAINT_LIST = Object.entries(CONSTRAINTS) as [ConstraintKey, (typeof CONSTRAINTS)[ConstraintKey]][];

/** 全书设一次，每次生成都会用到 */
type FormProps = { novel: Novel; onSaved: () => void; onCancel: () => void };
function WritingForm({ novel, onSaved, onCancel }: FormProps) {
  const s = novel.settings;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = new FormData(e.currentTarget);
    const text = (name: string) => String(form.get(name) ?? "");
    const settings: NovelSettings = {
      pov: text("pov") as NovelSettings["pov"], style: text("style"), styleSample: text("styleSample"), taboo: text("taboo"), outline: text("outline"),
      defaultWords: Number(text("defaultWords")), customRequirements: text("customRequirements"),
      disabledConstraints: CONSTRAINT_LIST.map(([key]) => key).filter((key) => form.get(key) !== "on"),
    };
    setBusy(true);
    try {
      await api("PATCH", `/novels/${novel.id}`, { settings });
      await refreshNovel(novel.id);
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit}>
      <p className="hint lead">这些设一次就行，每次生成都会带上。都可以不填。</p>
      <div className="grid2">
        <Field label="人称">
          {(id) => (
            <select id={id} name="pov" defaultValue={s.pov}>
              <option value="">不限</option>
              <option value="first">第一人称</option>
              <option value="third">第三人称</option>
            </select>
          )}
        </Field>
        <Field label="每章默认字数">{(id) => <input id={id} name="defaultWords" type="number" required min={WORDS_MIN} max={WORDS_MAX} step={100} defaultValue={s.defaultWords} />}</Field>
      </div>
      <Field label="文风">{(id) => <textarea id={id} name="style" rows={3} maxLength={4000} placeholder="例：冷峻克制，短句多，少用形容词，对话推进情节" defaultValue={s.style} />}</Field>
      <Field label="文风样本" hint="贴几段你自己满意的文字，比描述文风更管用">{(id) => <textarea id={id} name="styleSample" rows={4} maxLength={8000} defaultValue={s.styleSample} />}</Field>
      <Field label="雷点">{(id) => <textarea id={id} name="taboo" rows={2} maxLength={2000} placeholder="绝对不要出现的情节或写法。例：主角不能降智，不要现代网络用语" defaultValue={s.taboo} />}</Field>
      <Field label="全书大纲" hint="模型用它把握方向，不会提前写到后面">{(id) => <textarea id={id} name="outline" rows={8} maxLength={30000} defaultValue={s.outline} />}</Field>
      <details open={!!s.customRequirements || s.disabledConstraints.length > 0}>
        <summary>高级</summary>
        <fieldset className="choices">
          <legend>默认写作约束</legend>
          {CONSTRAINT_LIST.map(([key, c]) => (
            <label key={key}><input type="checkbox" name={key} defaultChecked={!s.disabledConstraints.includes(key)} />{c.label}</label>
          ))}
        </fieldset>
        <Field label="自定义要求" hint="原样加进每次的请求">{(id) => <textarea id={id} name="customRequirements" rows={4} maxLength={4000} defaultValue={s.customRequirements} />}</Field>
      </details>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <Button onClick={onCancel}>取消</Button>
        <Button type="submit" kind="primary" busy={busy}>保存</Button>
      </div>
    </form>
  );
}

function InfoForm({ novel, onSaved, onCancel }: FormProps) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    try {
      await api("PATCH", `/novels/${novel.id}`, form);
      await refreshNovel(novel.id);
      void queryClient.invalidateQueries({ queryKey: ["novels"] });
      onSaved();
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  };
  const [importing, setImporting] = useState(false);
  const remove = async () => {
    if (prompt(`删除后所有章节、设定和历史版本都无法恢复。\n要继续，请输入作品名：${novel.title}`)?.trim() !== novel.title) return;
    try {
      await api("DELETE", `/novels/${novel.id}`);
      discardBookFields(novel.id);
      void queryClient.invalidateQueries({ queryKey: ["novels"] });
      void navigate("/studio", { replace: true });
    } catch (err) {
      setError(errorText(err));
    }
  };
  return (
      <form onSubmit={submit}>
        <Field label="作品名">{(id) => <input id={id} name="title" required maxLength={100} defaultValue={novel.title} />}</Field>
        <Field label="简介" hint="读者在作品页会看到">{(id) => <textarea id={id} name="intro" rows={6} maxLength={5000} defaultValue={novel.intro} />}</Field>
        <Field label="链接名" hint={`读者地址：${location.origin}/n/${novel.slug}。改了以后旧地址会失效`}>
          {(id) => <input id={id} name="slug" required pattern="[a-z0-9][a-z0-9\-]{2,59}" title="3 到 60 个小写字母、数字或短横线" defaultValue={novel.slug} />}
        </Field>
        <div className="field">
          <span className="label">导入和导出</span>
          <div className="row wrap">
            <a className="btn" href={`/api/novels/${novel.id}/export?format=txt`} download>导出 TXT</a>
            <a className="btn" href={`/api/novels/${novel.id}/export?format=md`} download>导出 Markdown</a>
            <Button onClick={() => setImporting(true)}>导入章节</Button>
          </div>
          <p className="hint">导出的是草稿，包括没发布的章节。</p>
        </div>
        {importing && <ImportDialog novelId={novel.id} onClose={() => setImporting(false)} />}
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <Button kind="danger" onClick={() => void remove()}>删除作品</Button>
          <span className="spacer" />
          <Button onClick={onCancel}>取消</Button>
          <Button type="submit" kind="primary" busy={busy}>保存</Button>
        </div>
      </form>
  );
}
