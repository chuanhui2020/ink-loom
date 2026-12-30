import { useIsMutating, useMutation, useQuery } from "@tanstack/react-query";
import { type KeyboardEvent, useLayoutEffect, useMemo, useRef, useState } from "react";
import { type BibleEntry, CAST_MAX, type ChapterBrief, type ChapterMeta, type ContextCoverage, EXTRA_MAX, type NovelDetail, POINT_MAX, POINTS_MAX, WORDS_MAX, WORDS_MIN } from "../../../shared/types";
import { errorText } from "../../api";
import { type BriefEditor, useFlushMaterials } from "../../ai/brief";
import { orderedChapters } from "../../data";
import { askModel, runHelper, startJob, useActionModel } from "../../ai/data";
import { reveal } from "../../ai/actions";
import { ManifestDialog } from "../../ai/Manifest";
import { ModelPicker, NoModel } from "../../ai/ModelPicker";
import { type Picks, toggleCast } from "../../ai/picks";
import { useSummaryBatch } from "../../ai/summaries";
import { Button, Field, IconButton, toast, useStored } from "../../ui";
import { checkBrief, mentioned, parsePoints, summaryScope, wantsSummary } from "../checks";
import { MaterialConflict } from "./MaterialConflict";

const EXAMPLES = ["例：沈砚冒雨赶到旧宅，发现约他的人不是写信的人", "例：两人对质，得知旧印重新出现", "例：回来时信已经不见了"];

/** 本章生成单。作者只写发生什么，提示词由服务端拼 */
type Idea = { idea: string; setIdea: (text: string) => void };

export function BriefTab({ detail, chapter, bible, form, picks, idea, setIdea, onOpen }: Idea & {
  detail: NovelDetail; chapter: ChapterMeta; bible: BibleEntry[]; form: BriefEditor; picks: Picks; onOpen: (tab: "bible" | "story" | "context") => void;
}) {
  const { value: brief, change } = form;
  const flush = useFlushMaterials();
  const novelId = detail.novel.id;
  const [mode, setMode] = useStored<"oneshot" | "segmented">("chapter:mode", "oneshot");
  const [busy, setBusy] = useState(false);
  const { progress: filling, fill: update } = useSummaryBatch(novelId);
  const { model, params, ready } = useActionModel("chapter");
  const set = (patch: Partial<ChapterBrief>) => change({ ...brief, ...patch });

  const earlier = useMemo(() => {
    const all = orderedChapters(detail);
    return all.slice(0, all.findIndex((c) => c.id === chapter.id));
  }, [detail, chapter.id]);
  const volumeIndex = detail.volumes.findIndex((v) => v.id === chapter.volumeId);
  const volumes = detail.volumes.slice(0, volumeIndex);
  // 只比较检查依赖的前文和设定。目录挪动或摘要更新后，旧结论仍能从托盘复看。
  const checkSources = useMemo(() => JSON.stringify([
    detail.novel.settings.outline, detail.volumes[volumeIndex]?.outline, detail.volumes[volumeIndex]?.title,
    detail.volumes.slice(0, volumeIndex).map((v) => [v.id, v.title, v.summaryAt, !!v.summary, v.summaryOrderChanged]),
    earlier.map((c) => [c.id, c.volumeId, c.title, c.version, c.summaryAt, !!c.summary]),
    bible.map((e) => [e.id, e.updatedAt]),
  ]), [detail, volumeIndex, earlier, bible]);
  const hasPoints = brief.points.some((p) => p.trim());
  const coverage = useQuery({
    queryKey: ["context", chapter.id, "coverage", form.status === "saved" ? brief : null, picks, model, params, mode],
    enabled: ready && !!model && hasPoints && form.status === "saved",
    queryFn: async ({ signal }) => {
      if (!(await flush())) throw new Error("前情还没保存，请核对后重试");
      signal.throwIfAborted();
      return askModel<ContextCoverage>(`/chapters/${chapter.id}/context?coverage=1`, { action: "chapter", mode, modelId: model!.id, params, ...picks }, signal);
    },
    // 查询会先保存待同步的前情。失败时交给作者重试，避免后台反复写入和提示。
    staleTime: 0, gcTime: 0, retry: false,
  });
  // 未确认带了哪些原文时，不按默认范围推荐付费补写，也不沿用失败前的结果。
  const history = coverage.isSuccess
    ? { earlier, volumes, coverage: coverage.data, excludes: picks.excludes }
    : { earlier: [], volumes: [] };
  const checks = checkBrief({
    brief, defaultWords: detail.novel.settings.defaultWords, bible, caps: model?.caps ?? null, segmented: mode === "segmented",
    ...history,
  });

  const generate = async () => {
    setBusy(true);
    try {
      if (!(await flush())) return;
      const job = await startJob(chapter.id, { action: "chapter", mode, modelId: model?.id, params, ...picks });
      reveal(job.groupId);
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  const fill = () => {
    const scope = summaryScope(history);
    update(scope.chapters.filter(wantsSummary), scope.volumes.map((v) => v.id));
  };

  return (
    <div className="tab-body brief">
      {form.status === "conflict" && <MaterialConflict label="生成单" form={form} bible={bible} />}
      <Points points={brief.points} onChange={(points) => set({ points })} />
      <Expand picks={picks} chapterId={chapter.id} flush={flush} idea={idea} setIdea={setIdea} hasPoints={hasPoints} onPoints={(points) => {
        const next = [...brief.points.filter((p) => p.trim()), ...points];
        if (!points.length || next.length > POINTS_MAX || points.some((p) => p.length > POINT_MAX)) return false;
        set({ points: next });
        return true;
      }} />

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

      {coverage.error && <p className="field-error" role="alert">{errorText(coverage.error)} <button type="button" className="link" onClick={() => void coverage.refetch()}>重试</button></p>}
      {checks.length > 0 && (
        <ul className="checks" aria-label="生成前的提醒">
          {checks.map((c) => (
            <li key={c.key}>
              {c.text}
              {c.fix === "summaries" && <button type="button" className="link" disabled={!!filling || coverage.isFetching} onClick={() => void fill()}>{filling ?? "更新摘要"}</button>}
              {c.fix === "story" && <button type="button" className="link" onClick={() => onOpen("story")}>去看看</button>}
              {c.fix === "segmented" && <button type="button" className="link" onClick={() => setMode("segmented")}>改成逐段写</button>}
              {c.fix === "context" && <button type="button" className="link" onClick={() => onOpen("context")}>查看发送内容</button>}
              {c.fix === "bible" && <button type="button" className="link" onClick={() => onOpen("bible")}>去填写</button>}
            </li>
          ))}
        </ul>
      )}
      {hasPoints && model && form.status !== "conflict" && <ModelCheck stamp={checkSources + JSON.stringify([brief, picks, chapter.title])} picks={picks} chapterId={chapter.id} flush={flush} />}

      <div className="tab-foot">
        {form.status === "error" && (
          <p className="field-error" role="alert">生成单未保存。<button type="button" className="link" onClick={() => void form.flush()}>重试保存</button></p>
        )}
        {ready && !model ? <NoModel /> : (
          <>
            <ModelPicker action="chapter" effort />
            <div className="row">
              <button type="button" className="link" onClick={() => onOpen("context")}>看看会发送什么</button>
              <span className="spacer" />
              <Button kind="primary" busy={busy} disabled={!ready || !hasPoints || form.status === "conflict"} title={hasPoints ? undefined : "先写至少一条要点"} onClick={() => void generate()}>生成这一章</Button>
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
    if (next.length > POINTS_MAX) return toast(`每章最多 ${POINTS_MAX} 条要点，请先合并或删除几条。`);
    if (next.some((p) => p.length > POINT_MAX)) return toast(`每条要点最多 ${POINT_MAX} 字，请缩短或拆成几条。`);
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
              maxLength={POINT_MAX}
              aria-label={`第 ${i + 1} 条要点`}
              placeholder={points.some((p) => p.trim()) ? "" : EXAMPLES[i % EXAMPLES.length]}
              value={point}
              onChange={(e) => put(rows.map((p, j) => (j === i ? e.target.value.replace(/\n/g, " ") : p)))}
              onKeyDown={(e) => keys(e, i)}
              onPaste={(e) => {
                const text = e.clipboardData.getData("text/plain");
                const lines = parsePoints(text);
                if (lines.length < 2) {
                  const el = e.currentTarget;
                  if (point.length - (el.selectionEnd - el.selectionStart) + text.length > POINT_MAX) {
                    e.preventDefault();
                    toast(`粘贴后会超过 ${POINT_MAX} 字，请缩短或拆成几条。`);
                  }
                  return;
                }
                e.preventDefault();
                put([...rows.slice(0, i), ...(point.trim() ? [point] : []), ...lines, ...rows.slice(i + 1)]);
              }}
            />
            {rows.length > 1 && <IconButton icon="close" label={`删除第 ${i + 1} 条要点`} onClick={() => put(rows.filter((_, j) => j !== i), Math.max(0, i - 1))} />}
          </li>
        ))}
      </ol>
      {rows.length < POINTS_MAX
        ? <button type="button" className="link" onClick={() => put([...rows, ""], rows.length)}>加一条</button>
        : <span className="hint">已达到每章 {POINTS_MAX} 条要点的上限</span>}
    </div>
  );
}

/** 作者写一句话，便宜的模型拆成几条要点，作者再改 */
function Expand({ picks, chapterId, flush, hasPoints, onPoints, idea, setIdea }: Idea & {
  picks: Picks; chapterId: string; flush: () => Promise<boolean>; hasPoints: boolean; onPoints: (points: string[]) => boolean;
}) {
  const [open, setOpen] = useState(!!idea);
  const { model, params, ready } = useActionModel("outline");
  // 只追加到仍然打开的生成单，不能让发起时的副本覆盖等待期间的手写内容。
  const append = useRef<typeof onPoints | null>(null);
  useLayoutEffect(() => {
    append.current = onPoints;
    return () => { append.current = null; };
  }, [onPoints]);
  const mutationKey = ["outline", chapterId];
  const busy = useIsMutating({ mutationKey }) > 0;
  const expand = useMutation({
    mutationKey,
    mutationFn: async () => {
      if (!(await flush())) return;
      const { text } = await runHelper(`/chapters/${chapterId}/generate`, { action: "outline", modelId: model?.id, params, ...picks, instruction: idea.trim() });
      if (!append.current) return toast("要点已写好。生成单已关闭，结果可在任务清单中查看。");
      if (!append.current(parsePoints(text))) return toast(`结果未追加。每章最多 ${POINTS_MAX} 条，每条最多 ${POINT_MAX} 字，可在任务清单中查看原文。`);
      setIdea("");
      setOpen(false);
      toast("要点写好了，改成你想要的再生成正文");
    },
    onError: (error) => toast(errorText(error), { tone: "error" }),
    gcTime: 0,
  });
  if (!open && hasPoints && !idea && !busy) return <button type="button" className="link gap" onClick={() => setOpen(true)}>用一句话再展开几条</button>;
  return (
    <div className="expand">
      <label htmlFor="idea">只有个大概的想法？写一句话，帮你展开成要点</label>
      <textarea id="idea" rows={2} maxLength={1000} readOnly={busy} placeholder="例：沈砚去赴约，发现是个圈套" value={idea} onChange={(e) => setIdea(e.target.value)} />
      <Button busy={busy} disabled={!ready || !model || !idea.trim()} onClick={() => expand.mutate()}>{busy ? "正在展开……" : "展开成要点"}</Button>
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
              const manual = brief.characters.includes(e.id);
              return (
                <button
                  key={e.id}
                  type="button"
                  className="chip"
                  aria-pressed={auto || manual}
                  disabled={auto && !manual}
                  title={auto ? manual ? "取消手选后仍会按名字自动匹配" : "生成单里提到了，自动带上" : undefined}
                  onClick={() => {
                    const next = toggleCast(brief.characters, people, e.id);
                    if (!next) return toast(`每章最多手选 ${CAST_MAX} 个出场人物。请先取消一些，名字自动匹配的不占名额。`);
                    onChange(next);
                  }}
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
function ModelCheck({ stamp, picks, chapterId, flush }: { stamp: string; picks: Picks; chapterId: string; flush: () => Promise<boolean> }) {
  const { model, params, ready } = useActionModel("check");
  const [manifestId, setManifestId] = useState<string | null>(null);
  const mutationKey = ["check", chapterId];
  const busy = useIsMutating({ mutationKey }) > 0;
  const check = useMutation({
    mutationKey,
    mutationFn: async (started: string) => {
      if (!(await flush())) return;
      const { id, text } = await runHelper(`/chapters/${chapterId}/generate`, { action: "check", modelId: model?.id, params, ...picks });
      return { id, started, lines: parsePoints(text) };
    },
    onError: (error) => toast(errorText(error), { tone: "error" }),
    gcTime: 0,
  });
  const found = check.data?.started === stamp ? check.data : null;
  return (
    <div className="model-check">
      <button type="button" className="link" disabled={busy || !ready} onClick={() => check.mutate(stamp)}>{busy ? "正在对照前文和设定……" : "让模型看看要点和前文有没有矛盾"}</button>
      <p className="hint">有旧章可回查时，会先提取关键词。每次检查最多调用两次模型。</p>
      {found && (
        <div className="checks" role="status">
          <ul>{found.lines.map((line, i) => <li key={i}>{line}</li>)}</ul>
          <button type="button" className="link" onClick={() => setManifestId(found.id)}>查看本次检查清单</button>
        </div>
      )}
      {manifestId && <ManifestDialog id={manifestId} onClose={() => setManifestId(null)} />}
    </div>
  );
}
