import type { Editor } from "@tiptap/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { ACTION_LABELS, type BibleEntry, type ContextItem, type ContextPreview, type GenerateInput, type NovelDetail, PICK_LIMITS, type ProseAction } from "../../../shared/types";
import { api, ApiFailure, errorText } from "../../api";
import { refreshNovel } from "../../data";
import { askModel, useActionModel } from "../../ai/data";
import { type Continuation, SELECTION_ACTIONS } from "../../ai/actions";
import { GROUPS } from "../../ai/Manifest";
import { NoModel } from "../../ai/ModelPicker";
import { type Picks, togglePick } from "../../ai/picks";
import { around } from "../../ai/placement";
import { formatCost, IconButton, toast, useStored } from "../../ui";
import { outdatedNotice, partialPinNotice } from "../checks";

const REASON = { excluded: "你去掉的", budget: "放不下", unmatched: "没提到", limit: "已达段数上限" };
const compact = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : n.toLocaleString("zh-CN"));
const PICK_LABEL = { pins: "钉住", excludes: "排除" };
type Materials = { detail: NovelDetail; bible: BibleEntry[] };
type Toggle = (list: keyof Picks, key: string) => void;

/** 本次发送内容。和真正发出去的由同一段代码生成 */
export function ContextTab({ editor, chapterId, detail, bible, stamp, picks, setPicks, flush, continuation, idea, selectionInstruction }: Materials & {
  editor: Editor; chapterId: string; /** 生成单变了就重新算 */ stamp: string; picks: Picks; setPicks: (picks: Picks) => void; flush: () => Promise<boolean>;
  continuation: Continuation; idea: string; selectionInstruction: string;
}) {
  const [action, setAction] = useState<ProseAction | "check" | "outline">("chapter");
  const [mode] = useStored<"oneshot" | "segmented">("chapter:mode", "oneshot");
  const revision = useRef(0);
  const [cursor, setCursor] = useState<number | null>(0);
  const { model, params, ready } = useActionModel(action);
  const words = action === "continue" ? continuation.words : undefined;
  const selected = SELECTION_ACTIONS.some((a) => a === action);
  const followsEditor = selected || action === "continue";
  const noSelection = selected && editor.state.selection.empty;
  const typed = (action === "continue" ? continuation.instruction : action === "outline" ? idea : selected ? selectionInstruction : "").trim();
  const noIdea = action === "outline" && !typed;
  const over = (["pins", "excludes"] as const).find((list) => picks[list].length > PICK_LIMITS[list]);
  const [instruction, setInstruction] = useState(typed);
  useEffect(() => {
    const timer = setTimeout(() => setInstruction(typed), 400);
    return () => clearTimeout(timer);
  }, [typed]);
  useEffect(() => {
    if (!followsEditor) {
      setCursor(0);
      return;
    }
    let timer: ReturnType<typeof setTimeout>;
    const later = () => {
      // 一动光标就撤掉旧选区的预览，停手后才读一次正文并请求新预览。
      setCursor(null);
      clearTimeout(timer);
      timer = setTimeout(() => setCursor(++revision.current), 500);
    };
    editor.on("selectionUpdate", later);
    editor.on("update", later);
    return () => {
      clearTimeout(timer);
      editor.off("selectionUpdate", later);
      editor.off("update", later);
    };
  }, [editor, followsEditor]);

  const preview = useQuery({
    queryKey: ["context", chapterId, action, mode, stamp, followsEditor ? cursor : 0, picks, model, params, words, typed, noSelection],
    enabled: ready && !!model && !over && !noIdea && !noSelection && (!followsEditor || (cursor !== null && typed === instruction)),
    queryFn: async ({ signal }) => {
      const { doc, selection: { from, to } } = editor.state;
      if (!(await flush())) throw new Error("生成单或前情还没保存，请核对后重试");
      signal.throwIfAborted();
      const range = followsEditor ? around(doc, from, selected ? to : from) : undefined;
      const input: GenerateInput = {
        action, mode, modelId: model!.id, params, ...picks, instruction: typed || undefined, words,
        before: range?.before, after: range?.after, selection: selected ? range?.selection : undefined,
      };
      return askModel<ContextPreview>(`/chapters/${chapterId}/context?view=compact`, input, signal);
    },
    staleTime: 0, gcTime: 0, retry: false,
  });
  const data = preview.isSuccess ? preview.data : undefined;
  const missing = data?.items.filter((i) => i.pinned && i.reason === "budget") ?? [];
  const partial = data?.items.find((i) => i.pinned && i.included && i.partial);
  const toggle: Toggle = (list, key) => {
    const next = togglePick(picks, list, key);
    if (!next) return toast(`本章最多${PICK_LABEL[list]} ${PICK_LIMITS[list]} 项，请先取消一些。`);
    setPicks(next);
  };
  const choices = (picks.pins.length || picks.excludes.length) ? (
    <Choices detail={detail} bible={bible} items={data?.items} picks={picks} toggle={toggle} />
  ) : null;
  if (ready && !model) return <div className="tab-body">{choices}<NoModel /></div>;
  return (
    <div className="tab-body context">
      <div className="row">
        <select aria-label="看哪个动作的发送内容" value={action} onChange={(e) => setAction(e.target.value as typeof action)}>
          <option value="chapter">生成整章时</option>
          <option value="continue">从光标处续写时</option>
          {SELECTION_ACTIONS.map((a) => <option value={a} key={a}>{ACTION_LABELS[a]}选中文字时</option>)}
          <option value="outline">展开要点时</option>
          <option value="check">生成前检查时</option>
        </select>
        <span className="quiet">发给 {model?.label}</span>
      </div>
      {choices}
      {over && <p className="field-error" role="alert">本章最多{PICK_LABEL[over]} {PICK_LIMITS[over]} 项。请展开本章选择，取消 {picks[over].length - PICK_LIMITS[over]} 项后再预览或生成。</p>}
      {preview.error && <p className="field-error" role="alert">{errorText(preview.error)} <button type="button" className="link" onClick={() => void preview.refetch()}>重试</button></p>}
      {data && (
        <>
          {missing.length > 0 && <p className="checks" role="status">预算放不下已钉住的{missing.map((i) => i.title).join("、")}。可以减少其他材料或调整预算。</p>}
          {partial && <p className="checks" role="status">{partialPinNotice(partial.title)}</p>}
          {!!data.outdatedStory?.length && <p className="checks" role="status">{outdatedNotice(data.outdatedStory)}</p>}
          <p className="numbers">
            {data.segments ? `逐段写 ${data.segments.calls} 次，合计约 ${compact(data.segments.inputTokens)}` : `约 ${compact(data.inputTokens)}`} token
            {data.estimatedCostMicros > 0 && !data.recall && <>，预计花费 {formatCost(data.estimatedCostMicros)}</>}
          </p>
          {data.segments && <p className="hint">以下是第一段的材料，约 {compact(data.inputTokens)} token。后续各段会重复发送前情和要求，并带上能放下的已写正文。合计按每段目标字数估算。</p>}
          <p className="hint">每次输入上限 {compact(data.budgetTokens)} token，受模型和“设置”里的预算限制。估价未计思考、补写和缓存优惠。</p>
          {data.recall && (
            <p className="hint">另用一次调用提取关键词（约 {compact(data.recall.keywordTokens)} token），再从未带全文的旧章里最多摘 {compact(data.recall.maxTokens)} token。{data.recall.estimatedCostMicros > 0 && <>按摘满估计，两次合计 {formatCost(data.recall.estimatedCostMicros)}，未计思考。</>}检查清单会列出命中的章节和段落编号。</p>
          )}
          {GROUPS.map(({ kinds, label }) => {
            const items = data.items.filter((i) => kinds.includes(i.kind)).sort((a, b) => Number(b.included) - Number(a.included));
            return items.length > 0 && (
              <section key={label} className="entries">
                <header><h3>{label}</h3></header>
                {items.map((item) => <Item key={item.key} item={item} picks={picks} toggle={toggle} refresh={() => void refreshNovel(detail.novel.id)} />)}
              </section>
            );
          })}
        </>
      )}
      {noSelection ? <p className="hint">先在正文中选中要{ACTION_LABELS[action]}的文字，再来查看发送内容。</p>
        : noIdea ? <p className="hint">在“生成单”里写下一句话的想法，再来预览展开要点时会发送的内容。</p>
        : !over && preview.isPending && !!model && <p className="quiet" role="status">正在整理……</p>}
    </div>
  );
}

/** 即使调整目录、缩小原文范围或预览失败，也能撤销留在本机的选择。 */
function Choices({ picks, items, detail, bible, toggle }: Materials & { picks: Picks; items?: ContextItem[]; toggle: Toggle }) {
  const [open, setOpen] = useState(false);
  const titles = new Map(items?.map((i) => [i.key, i.title]));
  const rows = (["pins", "excludes"] as const).flatMap((list) =>
    picks[list].map((key) => ({ list, key, outside: !!items && !titles.has(key) })));
  const outside = rows.filter((r) => r.outside).length;
  const title = (key: string) => {
    if (titles.has(key)) return titles.get(key);
    const [kind, id] = key.split(":");
    switch (kind) {
      case "bible": return `设定 · ${bible.find((e) => e.id === id)?.name ?? "未找到条目"}`;
      case "summary":
      case "previous": return `${kind === "summary" ? "章摘要" : "原文"} · ${detail.chapters.find((c) => c.id === id)?.title ?? "未找到章节"}`;
      case "volume": return `卷摘要 · ${detail.volumes.find((v) => v.id === id)?.title ?? "未找到分卷"}`;
      case "outline": return id === "novel" ? "全书大纲" : "本卷大纲";
      case "sample": return "文风样本";
      case "threads": return "未收的伏笔";
      default: return "旧选择";
    }
  };
  return (
    <details className="context-choices" onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>本章选择 · 钉住 {picks.pins.length} 项，排除 {picks.excludes.length} 项{outside > 0 && `（${outside} 项在清单外）`}</summary>
      {open && <>
        <p className="hint">选择保存在本机，适用于本章各动作。{outside > 0 && "清单外的材料可能已移除，或超出当前动作和章节范围。"}排除的卷或章也会跳过原文回查。</p>
        <ul>
          {rows.sort((a, b) => Number(b.outside) - Number(a.outside)).map(({ list, key, outside }) => {
            const name = title(key);
            return (
              <li className="row" key={list + key}>
                <span>{outside && "清单外 · "}{name}</span>
                <button type="button" className="link" aria-label={`撤销本章${PICK_LABEL[list]}「${name}」`} onClick={() => toggle(list, key)}>取消{PICK_LABEL[list]}</button>
              </li>
            );
          })}
        </ul>
      </>}
    </details>
  );
}

function Item({ item, picks, toggle, refresh }: { item: ContextItem; picks: Picks; toggle: Toggle; refresh: () => void }) {
  const [open, setOpen] = useState(false);
  const excluded = picks.excludes.includes(item.key);
  const reason = item.reason === "replaced" ? (item.kind === "previous" ? "已带摘要" : "已带原文") : REASON[item.reason ?? "unmatched"];
  return (
    <details className={item.included ? "item" : "item off"} onToggle={(e) => setOpen(e.currentTarget.open)}>
      <summary>
        <span className="name">{item.title}</span>
        <span className="tokens">{item.included ? compact(item.tokens) : reason}</span>
        {item.optional && item.kind !== "character" && (
          <span className="tools" onClick={(e) => e.preventDefault()}>
            {item.pinnedInBible
              ? <span className="book-pin" title="可在设定中取消全书钉住">全书钉住</span>
              : <IconButton icon="pin" label={item.pinned ? `取消钉住${item.title}` : `钉住${item.title}，优先带上`} pressed={item.pinned} onClick={() => toggle("pins", item.key)} />}
            <IconButton icon={excluded ? "plus" : "close"} label={excluded ? `重新带上${item.title}` : `这次不带${item.title}`} onClick={() => toggle("excludes", item.key)} />
          </span>
        )}
      </summary>
      {item.deferred
        ? open && <ChapterBody {...item.deferred} header={item.text} refresh={refresh} />
        : <pre>{item.text}</pre>}
    </details>
  );
}

/** 只在展开长章时下载该版本的草稿，收起即释放请求和正文。 */
function ChapterBody({ chapterId, version, header, refresh }: NonNullable<ContextItem["deferred"]> & { header: string; refresh: () => void }) {
  const body = useQuery({
    queryKey: ["context-body", chapterId, version],
    queryFn: ({ signal }) => api<{ draft: string }>("GET", `/chapters/${chapterId}/context-body?version=${version}`, undefined, { signal }),
    staleTime: Infinity, gcTime: 0, retry: false,
  });
  if (body.isPending) return <p role="status" className="hint">正在读取原文……</p>;
  if (body.error) {
    const changed = body.error instanceof ApiFailure && [404, 409].includes(body.error.status);
    return (
      <p className="field-error" role="alert">
        {errorText(body.error)} <button type="button" className="link" onClick={changed ? refresh : () => void body.refetch()}>{changed ? "刷新发送内容" : "重试"}</button>
      </p>
    );
  }
  return <pre>{header}{body.data.draft}</pre>;
}
