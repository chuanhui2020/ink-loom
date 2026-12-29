import { type KeyboardEvent, useMemo, useRef, useState } from "react";
import { type BibleEntry, type ChapterBrief, type ChapterMeta, EXTRA_MAX, type NovelDetail, WORDS_MAX, WORDS_MIN } from "../../../shared/types";
import { errorText } from "../../api";
import { useAutosave } from "../../autosave";
import { orderedChapters } from "../../data";
import { runHelper, startJob, useActionModel } from "../../ai/data";
import { reveal, type Picks } from "../../ai/actions";
import { ModelPicker, NoModel } from "../../ai/ModelPicker";
import { updateSummaries } from "../../ai/summaries";
import { Button, Field, IconButton, toast, useStored } from "../../ui";
import { checkBrief, mentioned, parsePoints, summarized, wantsSummary } from "../checks";

const EXAMPLES = ["例：沈砚冒雨赶到旧宅，发现约他的人不是写信的人", "例：两人对质，得知旧印重新出现", "例：回来时信已经不见了"];

export type BriefEditor = ReturnType<typeof useAutosave<ChapterBrief>>;

/** 本章生成单。作者只写发生什么，提示词由服务端拼 */
export function BriefTab({ detail, chapter, bible, form, picks, onOpen }: {
  detail: NovelDetail; chapter: ChapterMeta; bible: BibleEntry[]; form: BriefEditor; picks: Picks; onOpen: (tab: "bible" | "story" | "context") => void;
}) {
  const { value: brief, change, flush } = form;
  const novelId = detail.novel.id;
  const [mode, setMode] = useStored<"oneshot" | "segmented">("chapter:mode", "oneshot");
  const [busy, setBusy] = useState(false);
  const [filling, setFilling] = useState<string | null>(null);
  const { model, ready } = useActionModel("chapter");
  const set = (patch: Partial<ChapterBrief>) => change({ ...brief, ...patch });

  const earlier = useMemo(() => {
    const all = orderedChapters(detail);
    return all.slice(0, all.findIndex((c) => c.id === chapter.id));
  }, [detail, chapter.id]);
  const volumes = detail.volumes.slice(0, detail.volumes.findIndex((v) => v.id === chapter.volumeId));
  const checks = checkBrief({ brief, defaultWords: detail.novel.settings.defaultWords, earlier, volumes, bible, caps: model?.caps ?? null, segmented: mode === "segmented" });
  const hasPoints = brief.points.some((p) => p.trim());

  const generate = async () => {
    setBusy(true);
    try {
      if (!(await flush())) return;
      const job = await startJob(chapter.id, { action: "chapter", mode, ...picks });
      reveal(job.groupId);
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const fill = async () => {
    setFilling("正在写……");
    await updateSummaries(novelId, summarized(earlier).filter(wantsSummary), volumes.map((v) => v.id), setFilling);
    setFilling(null);
  };

  return (
    <div className="tab-body brief">
      <Points points={brief.points} onChange={(points) => set({ points })} />
      <Expand chapterId={chapter.id} flush={flush} hasPoints={hasPoints} onPoints={(points) => set({ points: [...brief.points.filter((p) => p.trim()), ...points] })} />

      <Cast brief={brief} bible={bible} onChange={(characters) => set({ characters })} onAdd={() => onOpen("bible")} />
      <Field label="章末停在哪">
        {(id) => <input id={id} maxLength={500} placeholder="例：她的指尖停在火漆上" value={brief.ending} onChange={(e) => set({ ending: e.target.value })} />}
      </Field>
      <Words value={brief.targetWords} fallback={detail.novel.settings.defaultWords} onChange={(targetWords) => set({ targetWords })} />
      <Field label="补充要求" hint={brief.extra.length > EXTRA_MAX * 0.8 ? `${brief.extra.length} / ${EXTRA_MAX}` : undefined}>
        {(id) => <textarea id={id} rows={2} maxLength={EXTRA_MAX} placeholder="可以不填。例：对话多一些，节奏慢下来" value={brief.extra} onChange={(e) => set({ extra: e.target.value })} />}
      </Field>
      <fieldset className="choices">
        <legend>怎么写</legend>
        <label><input type="radio" name="mode" checked={mode === "oneshot"} onChange={() => setMode("oneshot")} />一次写完整章</label>
        <label><input type="radio" name="mode" checked={mode === "segmented"} onChange={() => setMode("segmented")} />按要点逐段写<span className="hint">更长更细，花费也更多</span></label>
      </fieldset>

      {checks.length > 0 && (
        <ul className="checks" aria-label="生成前的提醒">
          {checks.map((c) => (
            <li key={c.key}>
              {c.text}
              {c.fix === "summaries" && <button type="button" className="link" disabled={!!filling} onClick={() => void fill()}>{filling ?? "更新摘要"}</button>}
              {c.fix === "story" && <button type="button" className="link" onClick={() => onOpen("story")}>去看看</button>}
              {c.fix === "segmented" && <button type="button" className="link" onClick={() => setMode("segmented")}>改成逐段写</button>}
              {c.fix === "bible" && <button type="button" className="link" onClick={() => onOpen("bible")}>去填写</button>}
            </li>
          ))}
        </ul>
      )}
      {hasPoints && model && <ModelCheck chapterId={chapter.id} flush={flush} />}

      <div className="tab-foot">
        {ready && !model ? <NoModel /> : (
          <>
            <ModelPicker action="chapter" effort />
            <div className="row">
              <button type="button" className="link" onClick={() => onOpen("context")}>看看会发送什么</button>
              <span className="spacer" />
              <Button kind="primary" busy={busy} disabled={!hasPoints} title={hasPoints ? undefined : "先写至少一条要点"} onClick={() => void generate()}>生成这一章</Button>
            </div>
          </>
        )}
      </div>
    </div>
  );
}

function Points({ points, onChange }: { points: string[]; onChange: (points: string[]) => void }) {
  const list = useRef<HTMLOListElement>(null);
  const rows = points.length ? points : [""];
  const focus = (i: number) => requestAnimationFrame(() => list.current?.querySelectorAll("textarea")[i]?.focus());
  const put = (next: string[], at?: number) => {
    onChange(next);
    if (at !== undefined) focus(at);
  };
  const keys = (e: KeyboardEvent<HTMLTextAreaElement>, i: number) => {
    if (e.nativeEvent.isComposing) return;
    const el = e.currentTarget;
    if (e.key === "Enter") {
      e.preventDefault();
      put([...rows.slice(0, i), el.value.slice(0, el.selectionStart), el.value.slice(el.selectionEnd), ...rows.slice(i + 1)], i + 1);
    } else if (e.key === "Backspace" && el.selectionStart === 0 && el.selectionEnd === 0 && i > 0) {
      e.preventDefault();
      put([...rows.slice(0, i - 1), rows[i - 1]! + rows[i]!, ...rows.slice(i + 1)], i - 1);
    } else if (e.altKey && (e.key === "ArrowUp" || e.key === "ArrowDown")) {
      const to = i + (e.key === "ArrowUp" ? -1 : 1);
      if (to < 0 || to >= rows.length) return;
      e.preventDefault();
      const next = [...rows];
      [next[i], next[to]] = [next[to]!, next[i]!];
      put(next, to);
    }
  };
  return (
    <div className="field">
      <span className="label" id="points-label">本章要点</span>
      <p className="hint">写发生了什么，不用写怎么写。一般 3 到 8 条，按先后排。</p>
      <ol className="points" ref={list} aria-labelledby="points-label">
        {rows.map((point, i) => (
          <li key={i}>
            <textarea
              rows={1}
              maxLength={500}
              aria-label={`第 ${i + 1} 条要点`}
              placeholder={points.some((p) => p.trim()) ? "" : EXAMPLES[i % EXAMPLES.length]}
              value={point}
              onChange={(e) => put(rows.map((p, j) => (j === i ? e.target.value.replace(/\n/g, " ") : p)))}
              onKeyDown={(e) => keys(e, i)}
              onPaste={(e) => {
                const lines = parsePoints(e.clipboardData.getData("text/plain"));
                if (lines.length < 2) return;
                e.preventDefault();
                put([...rows.slice(0, i), ...(point.trim() ? [point] : []), ...lines, ...rows.slice(i + 1)]);
              }}
            />
            {rows.length > 1 && <IconButton icon="close" label={`删除第 ${i + 1} 条要点`} onClick={() => put(rows.filter((_, j) => j !== i), Math.max(0, i - 1))} />}
          </li>
        ))}
      </ol>
      <button type="button" className="link" onClick={() => put([...rows, ""], rows.length)}>加一条</button>
    </div>
  );
}

/** 作者写一句话，便宜的模型拆成几条要点，作者再改 */
function Expand({ chapterId, flush, hasPoints, onPoints }: { chapterId: string; flush: () => Promise<boolean>; hasPoints: boolean; onPoints: (points: string[]) => void }) {
  const [open, setOpen] = useState(false);
  const [idea, setIdea] = useState("");
  const [busy, setBusy] = useState(false);
  const run = async () => {
    setBusy(true);
    try {
      await flush();
      const points = parsePoints(await runHelper(`/chapters/${chapterId}/generate`, { action: "outline", instruction: idea.trim() }));
      onPoints(points);
      setIdea("");
      setOpen(false);
      toast("要点写好了，改成你想要的再生成正文");
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  if (!open && hasPoints) return <button type="button" className="link gap" onClick={() => setOpen(true)}>用一句话再展开几条</button>;
  return (
    <div className="expand">
      <label htmlFor="idea">只有个大概的想法？写一句话，帮你展开成要点</label>
      <textarea id="idea" rows={2} maxLength={1000} placeholder="例：沈砚去赴约，发现是个圈套" value={idea} onChange={(e) => setIdea(e.target.value)} />
      <Button busy={busy} disabled={!idea.trim()} onClick={() => void run()}>{busy ? "正在展开……" : "展开成要点"}</Button>
    </div>
  );
}

function Cast({ brief, bible, onChange, onAdd }: { brief: ChapterBrief; bible: BibleEntry[]; onChange: (ids: string[]) => void; onAdd: () => void }) {
  const text = [...brief.points, brief.ending, brief.extra].join("\n");
  const people = bible.filter((e) => e.kind === "character");
  return (
    <div className="field">
      <span className="label">出场人物</span>
      {people.length === 0 ? (
        <p className="hint">设定里还没有人物。<button type="button" className="link" onClick={onAdd}>添加人物</button>后，写到名字时会自动带上设定。</p>
      ) : (
        <>
          <div className="chips">
            {people.map((e) => {
              const auto = mentioned(e, text);
              const on = auto || brief.characters.includes(e.id);
              return (
                <button
                  key={e.id}
                  type="button"
                  className="chip"
                  aria-pressed={on}
                  disabled={auto}
                  title={auto ? "要点里提到了，自动带上" : undefined}
                  onClick={() => onChange(on ? brief.characters.filter((id) => id !== e.id) : [...brief.characters, e.id])}
                >
                  {e.name}
                </button>
              );
            })}
          </div>
          <p className="hint">要点里提到的会自动选中，没提到但要出场的点一下。</p>
        </>
      )}
    </div>
  );
}

function Words({ value, fallback, onChange }: { value: number | null; fallback: number; onChange: (value: number | null) => void }) {
  const [draft, setDraft] = useState(value === null ? "" : String(value));
  const [known, setKnown] = useState(value);
  if (known !== value) {
    setKnown(value);
    setDraft(value === null ? "" : String(value));
  }
  const commit = () => {
    const n = Math.round(Number(draft));
    if (!draft.trim() || !Number.isFinite(n)) {
      setDraft("");
      onChange(null);
      return;
    }
    const next = Math.min(WORDS_MAX, Math.max(WORDS_MIN, n));
    if (next !== n) toast(`字数要在 ${WORDS_MIN} 到 ${WORDS_MAX} 之间，已改成 ${next}`);
    setDraft(String(next));
    onChange(next);
  };
  return (
    <Field label="目标字数" hint={`不填就用全书设置的 ${fallback.toLocaleString("zh-CN")} 字`}>
      {(id) => <input id={id} type="number" inputMode="numeric" min={WORDS_MIN} max={WORDS_MAX} step={100} placeholder={String(fallback)} value={draft} onChange={(e) => setDraft(e.target.value)} onBlur={commit} />}
    </Field>
  );
}

/** 让模型对照设定和前情看一遍要点 */
function ModelCheck({ chapterId, flush }: { chapterId: string; flush: () => Promise<boolean> }) {
  const [busy, setBusy] = useState(false);
  const [found, setFound] = useState<string[] | null>(null);
  const run = async () => {
    setBusy(true);
    setFound(null);
    try {
      await flush();
      setFound(parsePoints(await runHelper(`/chapters/${chapterId}/generate`, { action: "check" })));
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="model-check">
      <button type="button" className="link" disabled={busy} onClick={() => void run()}>{busy ? "正在对照前文和设定……" : "让模型看看要点和前文有没有矛盾"}</button>
      {found && <ul className="checks" role="status">{found.map((line, i) => <li key={i}>{line}</li>)}</ul>}
    </div>
  );
}
