import type { Editor } from "@tiptap/core";
import { type FormEvent, useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { countWords } from "../../shared/prose";
import { ACTION_LABELS, type GenerateInput, type Job } from "../../shared/types";
import { errorText } from "../api";
import type { ChapterSync } from "../editor/sync";
import { Button, toast, useStored } from "../ui";
import { type BriefEditor, useFlushMaterials } from "./brief";
import { pickModel, startJob, useActionDefaults, useActionModel } from "./data";
import { holdId } from "./Drafts";
import { ModelPicker, NoModel } from "./ModelPicker";
import type { Picks } from "./picks";
import { anchorAt, around, moveSpots, spotsOf } from "./placement";

/** 对光标或选中处发起一次生成。等接口返回期间先占住位置，这时继续改稿也不会错位 */
async function generateHere(editor: Editor, chapterId: string, sync: ChapterSync, flush: BriefEditor["flush"], input: Pick<GenerateInput, "action" | "instruction" | "words" | "modelId" | "params"> & Picks): Promise<Job | null> {
  const { doc, selection } = editor.state;
  const from = selection.from;
  const to = input.action === "continue" ? selection.from : selection.to;
  const anchor = anchorAt(doc, from, to, sync.version);
  const { before, selection: text, after } = around(doc, from, to);
  const hold = holdId();
  moveSpots(editor, { put: { [hold]: { anchor, at: { from, to } } } });
  try {
    if (!(await flush()) || editor.isDestroyed) return null;
    const job = await startJob(chapterId, { ...input, before, after, ...(input.action === "continue" ? {} : { selection: text }), anchor });
    if (editor.isDestroyed) return null;
    const spot = spotsOf(editor.state).get(hold);
    moveSpots(editor, { put: { [job.groupId]: { anchor, at: spot && !spot.lost ? { from: spot.from, to: spot.to } : undefined } }, drop: [hold] });
    return job;
  } finally {
    if (!editor.isDestroyed && spotsOf(editor.state).has(hold)) moveSpots(editor, { drop: [hold] });
  }
}

export const SELECTION_ACTIONS = ["rewrite", "polish", "expand", "condense"] as const;
type SelectionAction = (typeof SELECTION_ACTIONS)[number];

/** 选中文字后出现的工具条 */
export function SelectionBar({ editor, chapterId, sync, picks, instruction, setInstruction }: {
  editor: Editor; chapterId: string; sync: ChapterSync; picks: Picks; instruction: string; setInstruction: (value: string) => void;
}) {
  const [box, setBox] = useState<{ top: number; bottom: number; left: number; words: number } | null>(null);
  const [busy, setBusy] = useState<SelectionAction | null>(null);
  const flush = useFlushMaterials();
  const bar = useRef<HTMLDivElement>(null);
  const dismissed = useRef("");
  const pressing = useRef(false);

  const measure = useCallback(() => {
    if (editor.isDestroyed) return;
    const { selection, doc } = editor.state;
    const id = `${selection.from}-${selection.to}`;
    const focused = editor.isFocused || bar.current?.contains(document.activeElement);
    const words = selection.empty ? 0 : countWords(doc.textBetween(selection.from, selection.to, "\n"));
    if (words < 2 || pressing.current || !focused || dismissed.current === id || editor.view.composing) {
      setBox(null);
      return;
    }
    const start = editor.view.coordsAtPos(selection.from, 1);
    const end = editor.view.coordsAtPos(selection.to, -1);
    setBox({ top: start.top, bottom: end.bottom, left: (start.left + end.left) / 2, words });
  }, [editor]);

  useEffect(() => {
    let frame = 0;
    const later = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(measure);
    };
    const down = (e: PointerEvent) => {
      if (bar.current?.contains(e.target as Node)) return;
      pressing.current = true;
      later();
    };
    const up = () => {
      pressing.current = false;
      later();
    };
    editor.on("selectionUpdate", later);
    editor.on("blur", later);
    editor.on("focus", later);
    document.addEventListener("pointerdown", down);
    document.addEventListener("pointerup", up);
    document.addEventListener("scroll", later, true);
    window.addEventListener("resize", later);
    return () => {
      cancelAnimationFrame(frame);
      editor.off("selectionUpdate", later);
      editor.off("blur", later);
      editor.off("focus", later);
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("scroll", later, true);
      window.removeEventListener("resize", later);
    };
  }, [editor, measure]);

  // 优先放在选中文字的下面，放不下就放上面；选得比一屏还长时贴着底边
  useLayoutEffect(() => {
    const el = bar.current;
    if (!el || !box) return;
    const { offsetWidth: w, offsetHeight: h } = el;
    const limit = innerHeight - 60;
    const top = box.bottom + 10 + h <= limit ? box.bottom + 10 : box.top - 10 - h >= 56 ? box.top - 10 - h : limit - h;
    el.style.transform = `translate(${Math.round(Math.min(Math.max(8, box.left - w / 2), innerWidth - w - 8))}px, ${Math.round(top)}px)`;
  });

  const { model, models, ready } = useActionModel("rewrite");
  const defaults = useActionDefaults();
  if (!box) return null;
  const dismiss = () => {
    const { from, to } = editor.state.selection;
    dismissed.current = `${from}-${to}`;
    setBox(null);
  };
  const run = async (action: SelectionAction) => {
    if (busy || !ready) return;
    setBusy(action);
    try {
      const chosen = pickModel(models, defaults.data ?? [], action);
      const job = await generateHere(editor, chapterId, sync, flush, { action, instruction: instruction.trim() || undefined, modelId: chosen.model?.id, params: chosen.params, ...picks });
      if (!job) return;
      setInstruction("");
      dismiss();
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(null);
    }
  };
  return (
    <div
      ref={bar}
      className="selection-bar"
      role="toolbar"
      aria-label="用 AI 处理选中的文字"
      onKeyDown={(e) => {
        if (e.key !== "Escape") return;
        e.stopPropagation();
        dismiss();
        editor.view.focus();
      }}
    >
      {ready && !model ? <NoModel /> : (
        <>
          <div className="row">
            {SELECTION_ACTIONS.map((action) => (
              <Button key={action} busy={busy === action} disabled={!!busy || !ready} onClick={() => void run(action)}>{ACTION_LABELS[action]}</Button>
            ))}
            <SharedPicker />
          </div>
          <input
            aria-label="这一次的要求"
            readOnly={!!busy}
            placeholder="有具体要求就写在这里，不写也可以"
            maxLength={500}
            value={instruction}
            onChange={(e) => setInstruction(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.nativeEvent.isComposing) void run("rewrite");
            }}
          />
        </>
      )}
    </div>
  );
}

/** 四个选段动作共用一个模型选择，免得每个动作挑一次 */
function SharedPicker() {
  const picked = useActionModel("rewrite");
  const others = [useActionModel("polish"), useActionModel("expand"), useActionModel("condense")];
  if (!picked.model) return null;
  const same = others.every((o) => o.model?.id === picked.model!.id);
  return (
    <select
      aria-label="用哪个模型"
      value={same ? picked.model.id : ""}
      onChange={(e) => {
        picked.choose(e.target.value);
        for (const o of others) o.choose(e.target.value);
      }}
    >
      {!same && <option value="">按各自的默认模型</option>}
      {picked.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
    </select>
  );
}

const LENGTHS = [300, 600, 1000, 1500, 2500];

/** 预览与提交共用一份续写要求，只有字数跨章保存。 */
export function useContinuation() {
  const [words, setWords] = useStored("continue:words", 600);
  const [instruction, setInstruction] = useState("");
  return { words, setWords, instruction, setInstruction };
}
export type Continuation = ReturnType<typeof useContinuation>;

/** 续写：从光标处接着写 */
export function ContinueButton({ editor, chapterId, sync, picks, open, setOpen, continuation }: {
  editor: Editor; chapterId: string; sync: ChapterSync; picks: Picks; open: boolean; setOpen: (open: boolean) => void; continuation: Continuation;
}) {
  const { words, setWords, instruction, setInstruction } = continuation;
  const flush = useFlushMaterials();
  const [busy, setBusy] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const { model, params, ready } = useActionModel("continue");
  useEffect(() => {
    if (!open) return;
    root.current?.querySelector<HTMLElement>("input, a")?.focus();
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open, setOpen]);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const job = await generateHere(editor, chapterId, sync, flush, { action: "continue", modelId: model?.id, params, words, instruction: instruction.trim() || undefined, ...picks });
      if (!job) return;
      setInstruction("");
      setOpen(false);
      editor.view.focus();
      reveal(job.groupId);
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <div
      className="popup-root"
      ref={root}
      onKeyDown={(e) => {
        if (e.key !== "Escape" || !open) return;
        e.stopPropagation();
        setOpen(false);
        editor.view.focus();
      }}
    >
      <Button aria-expanded={open} title="从光标处接着写（Ctrl+J）" onClick={() => setOpen(!open)}>续写</Button>
      {open && (
        <form className="popup" onSubmit={submit}>
          {ready && !model ? <NoModel /> : (
            <>
              <p className="hint">从光标处接着往下写。</p>
              <input aria-label="接下来写什么" placeholder="接下来发生什么？不写就顺着往下写" maxLength={500} value={instruction} onChange={(e) => setInstruction(e.target.value)} />
              <div className="row">
                <select aria-label="写多长" value={words} onChange={(e) => setWords(Number(e.target.value))}>
                  {LENGTHS.map((n) => <option key={n} value={n}>约 {n} 字</option>)}
                </select>
                <ModelPicker action="continue" />
                <Button type="submit" kind="primary" disabled={!ready} busy={busy}>开始续写</Button>
              </div>
            </>
          )}
        </form>
      )}
    </div>
  );
}

/** 把某一份待定稿滚到眼前 */
export function reveal(groupId: string, tries = 10) {
  const el = document.querySelector(`[data-draft="${CSS.escape(groupId)}"]`);
  if (el) el.scrollIntoView({ block: "start", behavior: matchMedia("(prefers-reduced-motion: reduce)").matches ? "auto" : "smooth" });
  else if (tries > 0) setTimeout(() => reveal(groupId, tries - 1), 100);
}
