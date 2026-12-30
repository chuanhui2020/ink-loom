import type { Editor } from "@tiptap/core";
import { memo, type ReactNode, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { type Block, countWords, parseProse, serializeProse } from "../../shared/prose";
import { ACTION_LABELS, type Job } from "../../shared/types";
import { api, errorText } from "../api";
import { docToProse } from "../editor/doc";
import type { ChapterSync } from "../editor/sync";
import { Button, formatCost, Menu, toast } from "../ui";
import { ManifestDialog } from "./Manifest";
import { useFlushMaterials } from "./brief";
import { Compare } from "./Compare";
import { addPending, askModel, settleJob, useModels, usePending } from "./data";
import { refreshJobs, useFeed } from "./feed";
import type { Picks } from "./picks";
import { hostOf, insertProse, isEmptyDoc, moveSpots, spotsOf } from "./placement";

/** 正在请求接口、还没拿到任务编号时先占住的位置 */
export const holdId = () => `hold:${crypto.randomUUID()}`;

export type DraftGroup = { id: string; jobs: Job[] };

type DraftProps = { editor: Editor; chapterId: string; sync: ChapterSync; picks: Picks };

/** 稿子里所有没处理的 AI 稿。每组候选占一个位置，内容画在编辑器留出的空位里 */
export function DraftLayer({ editor, chapterId, sync, picks }: DraftProps) {
  const pending = usePending(chapterId);
  const groups = useMemo(() => {
    const map = new Map<string, Job[]>();
    for (const job of pending.data ?? []) map.set(job.groupId, [...(map.get(job.groupId) ?? []), job]);
    return [...map].map(([id, jobs]): DraftGroup => ({ id, jobs }));
  }, [pending.data]);
  const [placed, setPlaced] = useState<string[]>([]);

  useLayoutEffect(() => {
    if (editor.isDestroyed) return;
    const spots = spotsOf(editor.state);
    const put = Object.fromEntries(groups.filter((g) => !spots.has(g.id)).map((g) => [g.id, { anchor: g.jobs[0]!.anchor }]));
    const drop = [...spots.keys()].filter((id) => !id.startsWith("hold:") && !groups.some((g) => g.id === id));
    if (Object.keys(put).length || drop.length) moveSpots(editor, { put, drop });
    setPlaced(groups.map((g) => g.id));
  }, [groups, editor]);

  return groups
    .filter((g) => placed.includes(g.id))
    .map((group) => createPortal(<DraftBlock editor={editor} group={group} chapterId={chapterId} sync={sync} picks={picks} />, hostOf(editor, group.id), group.id));
}

/** 编辑器里的位置信息。只在这个待定稿的位置真的变了时才重画 */
function useSpot(editor: Editor, id: string) {
  const last = useRef<{ from: number; to: number; lost: boolean; touched: boolean; empty: boolean } | null>(null);
  return useSyncExternalStore(
    (fn) => {
      editor.on("transaction", fn);
      return () => void editor.off("transaction", fn);
    },
    () => {
      if (editor.isDestroyed) return last.current;
      const spot = spotsOf(editor.state).get(id);
      if (!spot) return null;
      const { doc } = editor.state;
      const original = spot.anchor?.original ?? "";
      const touched = !!original && !spot.lost && doc.textBetween(spot.from, spot.to, "\n", "\n") !== original;
      const next = { from: spot.from, to: spot.to, lost: spot.lost, touched, empty: !spot.anchor && isEmptyDoc(doc) };
      const old = last.current;
      if (old && (Object.keys(next) as (keyof typeof next)[]).every((k) => old[k] === next[k])) return old;
      return (last.current = next);
    },
  );
}

const Paragraph = memo(function Paragraph({ block, children }: { block: Block; children?: ReactNode }) {
  if (block.type === "hr") return <hr />;
  return (
    <p>
      {block.runs.map((run, i) => (run.bold ? <strong key={i}>{run.italic ? <em>{run.text}</em> : run.text}</strong> : run.italic ? <em key={i}>{run.text}</em> : run.text))}
      {children}
    </p>
  );
}, (a, b) => a.children === b.children && JSON.stringify(a.block) === JSON.stringify(b.block));

const STATUS: Record<Job["status"], string> = { running: "正在写", done: "写好了", interrupted: "中途断了", failed: "没写成", refused: "模型没有写", cancelled: "已停止" };
const PHASE = { connecting: "正在连接模型", thinking: "正在构思", writing: "正在写", retrying: "稍后重试" };

export function useTicking(on: boolean) {
  const [, tick] = useState(0);
  useEffect(() => {
    if (!on) return;
    const timer = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(timer);
  }, [on]);
}
export const seconds = (ms: number) => (ms < 60_000 ? `${Math.max(0, Math.round(ms / 1000))} 秒` : `${Math.floor(ms / 60_000)} 分 ${Math.round((ms % 60_000) / 1000)} 秒`);

function DraftBlock({ editor, group, chapterId, sync, picks }: DraftProps & { group: DraftGroup }) {
  const { jobs } = group;
  const flush = useFlushMaterials();
  const [picked, setPicked] = useState<string | null>(null);
  // 新来的候选自动切过去
  const [count, setCount] = useState(jobs.length);
  if (count !== jobs.length) {
    setCount(jobs.length);
    if (jobs.length > count) setPicked(null);
  }
  const job = jobs.find((j) => j.id === picked) ?? jobs[jobs.length - 1]!;
  const running = job.status === "running";
  const feed = useFeed(running ? job.id : null);
  useTicking(running);
  const spot = useSpot(editor, group.id);
  const { models } = useModels();
  const [busy, setBusy] = useState(false);
  const [manifestId, setManifestId] = useState<string | null>(null);
  const [comparing, setComparing] = useState(false);
  /** 只采用到第几段（不含），空表示全部 */
  const [until, setUntil] = useState<number | null>(null);
  // 触屏没有悬停，点一下段落才出现“只要到这里”
  const [tapped, setTapped] = useState<number | null>(null);
  useEffect(() => { setUntil(null); setTapped(null); }, [job.id]);

  const ended = feed.ended?.status;
  const status = running && ended ? ended : job.status;
  const live = status === "running";
  const text = running ? feed.text : (job.text ?? "");
  const blocks = useMemo(() => parseProse(text), [text]);
  const words = useMemo(() => countWords(blocks.map((b) => (b.type === "p" ? b.runs.map((r) => r.text).join("") : "")).join("\n")), [blocks]);
  const hasText = words > 0;

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    try {
      await work();
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };

  const accept = (where: "spot" | "all" | "end" | "cursor") =>
    act(async () => {
      const chosen = until === null ? blocks : blocks.slice(0, until);
      const replaces = where === "all" ? !isEmptyDoc(editor.state.doc) : where === "spot" && !!spot && spot.from < spot.to;
      if (replaces) await api("POST", `/chapters/${chapterId}/snapshots`, { reason: "before-ai", body: docToProse(editor.state.doc) });
      await settleJob(job.id, "accepted");
      const at = spotsOf(editor.state).get(group.id);
      const { from, to } = where === "cursor" || !at ? editor.state.selection : at;
      const before = editor.state.doc;
      const after = insertProse(editor, serializeProse(chosen), where === "all" || where === "end" ? { kind: where } : { kind: "range", from, to });
      void sync.flush();
      toast(until === null ? "已放进正文" : `已放进前 ${until} 段`, {
        action: {
          label: "撤销",
          run: () => {
            if (editor.isDestroyed || !editor.state.doc.eq(after)) {
              toast("之后又改过正文，请用 Ctrl+Z 一步步撤回");
              return;
            }
            editor.commands.undo();
            if (editor.state.doc.eq(before)) void settleJob(job.id, "pending").catch(() => {});
          },
        },
      });
    });

  const discard = () =>
    act(async () => {
      await settleJob(job.id, "discarded");
      if (hasText) toast("已放弃这一份", { action: { label: "撤销", run: () => void settleJob(job.id, "pending").catch((e) => toast(errorText(e), { tone: "error" })) } });
    });
  const again = (mode: "regenerate" | "resume", modelId?: string) =>
    act(async () => {
      if (!(await flush())) return;
      const next = await askModel(`/jobs/${job.id}/again`, { mode, ...picks, ...(modelId ? { modelId } : {}) });
      if (mode === "resume") refreshJobs();
      addPending(chapterId, next);
    });
  const stop = () => act(() => api("POST", `/jobs/${job.id}/cancel`));

  if (!spot) return null;
  const whole = !job.anchor;
  const progress = live
    ? feed.phase === "writing"
      ? `${words.toLocaleString("zh-CN")}${job.targetWords ? ` / 约 ${job.targetWords.toLocaleString("zh-CN")}` : ""} 字`
      : feed.note || `${PHASE[feed.phase]}……`
    : hasText ? `${words.toLocaleString("zh-CN")} 字` : "";
  const elapsed = live ? seconds(Date.now() - job.createdAt) : job.finishedAt ? seconds(job.finishedAt - job.createdAt) : "";
  const error = job.error ?? feed.ended?.error;

  return (
    <section className={`draft ${live ? "live" : ""}`} aria-label={`${ACTION_LABELS[job.action]}的待定稿`} data-draft={group.id}>
      <header>
        <strong>{ACTION_LABELS[job.action]}</strong>
        {jobs.length > 1 ? (
          <span className="tabs" role="tablist" aria-label="候选">
            {jobs.map((j) => (
              <button key={j.id} type="button" role="tab" aria-selected={j.id === job.id} onClick={() => setPicked(j.id)}>
                {j.modelLabel}{j.status === "running" ? "（在写）" : ""}
              </button>
            ))}
          </span>
        ) : (
          <span>{job.modelLabel}</span>
        )}
        <button type="button" className="link" onClick={() => setManifestId(job.id)}>当时带了什么</button>
        <span className="spacer" />
        <span className="numbers" role="status">
          {!live && status !== "done" && <b>{STATUS[status]}</b>}
          {progress && <span>{progress}</span>}
          <span>{elapsed}</span>
          {!live && job.costMicros > 0 && <span title={job.usageEstimated ? "按字数估算" : "按模型返回的用量计算"}>{job.usageEstimated ? "约 " : ""}{formatCost(job.costMicros)}</span>}
        </span>
      </header>

      {!live && error && <p className="draft-note" role="alert">{error}</p>}
      {spot.lost && <p className="draft-note">正文改动较大，找不到它原来的位置了。把光标放到想要的地方，再点“放到光标处”。</p>}

      {hasText && (
        <div className="prose draft-text" aria-live="off">
          {blocks.map((block, i) => {
            const skipped = until !== null && i >= until;
            return (
              <div key={i} className={`row ${skipped ? "skipped" : ""} ${tapped === i ? "tapped" : ""}`} onClick={() => setTapped(i)}>
                <Paragraph block={block} />
                {!live && blocks.length > 1 && i < blocks.length - 1 && block.type === "p" && (
                  <button type="button" className="cut" aria-pressed={until === i + 1} onClick={() => setUntil(until === i + 1 ? null : i + 1)}>
                    {until === i + 1 ? "恢复全部" : "只要到这里"}
                  </button>
                )}
              </div>
            );
          })}
          {live && <span className="caret" aria-hidden="true" />}
        </div>
      )}

      <footer>
        {live ? (
          <Button busy={busy} onClick={() => void stop()}>停止</Button>
        ) : (
          <>
            {hasText && (spot.lost ? (
              <Button kind="primary" busy={busy} onClick={() => void accept("cursor")}>放到光标处</Button>
            ) : whole && !spot.empty ? (
              <>
                <Button kind="primary" busy={busy} onClick={() => void accept("end")}>接到正文末尾</Button>
                <Button busy={busy} onClick={() => void accept("all")}>替换全章正文</Button>
              </>
            ) : (
              <Button kind="primary" busy={busy} onClick={() => void accept("spot")}>
                {spot.from < spot.to ? (spot.touched ? "原文改过了，仍然替换" : "替换原文") : "放进正文"}{until !== null ? `（前 ${until} 段）` : ""}
              </Button>
            ))}
            {hasText && (status === "interrupted" || status === "cancelled") && <Button busy={busy} onClick={() => void again("resume")}>从断点接着写</Button>}
            <Button busy={busy} onClick={() => void again("regenerate")}>{hasText ? "再写一份" : "重试"}</Button>
            {models.length > 1 && (
              <Menu
                label="换个模型写"
                text="换模型写"
                items={models.filter((m) => m.label !== job.modelLabel).map((m) => ({ label: m.label, onSelect: () => void again("regenerate", m.id) }))}
              />
            )}
            {jobs.filter((j) => j.status !== "running" && j.text).length > 1 && <Button onClick={() => setComparing(true)}>并排对比</Button>}
            <span className="spacer" />
            <Button busy={busy} onClick={() => void discard()}>{hasText ? "放弃" : "关闭"}</Button>
          </>
        )}
      </footer>
      {manifestId && <ManifestDialog id={manifestId} onClose={() => setManifestId(null)} />}
      {comparing && (
        <Compare
          jobs={jobs.filter((j) => j.status !== "running" && j.text)}
          original={job.anchor?.original ?? ""}
          onPick={(id) => {
            setPicked(id);
            setComparing(false);
          }}
          onClose={() => setComparing(false)}
        />
      )}
    </section>
  );
}
