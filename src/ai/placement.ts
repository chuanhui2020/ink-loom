import { type Editor, Extension } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { closeHistory } from "@tiptap/pm/history";
import { type EditorState, Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import type { JobAnchor } from "../../shared/types";
import { docToBlocks, docToProse, proseToSlice } from "../editor/doc";
import { serializeProse } from "../../shared/prose";

// ---------- 按文字找位置 ----------

/** 整章拉平成一串文字，段落之间一个换行，并记下每段在文档里的位置 */
function flatten(doc: PMNode) {
  const blocks: { offset: number; pos: number; length: number }[] = [];
  let text = "";
  doc.forEach((node, pos, index) => {
    if (index) text += "\n";
    blocks.push({ offset: text.length, pos: node.isTextblock ? pos + 1 : pos, length: node.textContent.length });
    text += node.textContent;
  });
  const toPos = (offset: number) => {
    let found = blocks[0]!;
    for (const b of blocks) if (b.offset <= offset) found = b;
    return found.pos + Math.min(offset - found.offset, found.length);
  };
  return { text, toPos };
}

const flat = (doc: PMNode, from: number, to: number) => doc.textBetween(from, to, "\n", "\n");
const CONTEXT = 120;

/** 从光标附近取文档片段。空段和格式会影响长度，不够再向外扩，避免每次序列化整章。 */
function nearby(doc: PMNode, at: number, side: "before" | "after", max: number, render: typeof flat): string {
  const before = side === "before";
  const available = before ? at : doc.content.size - at;
  for (let width = max + 16; ; width *= 2) {
    const size = Math.min(available, width);
    const text = before ? render(doc, at - size, at) : render(doc, at, at + size);
    if (size === available || text.length >= max + 8) {
      return before ? text.slice(-max).replace(/^[\uDC00-\uDFFF]/, "") : text.slice(0, max).replace(/[\uD800-\uDBFF]$/, "");
    }
  }
}

export function anchorAt(doc: PMNode, from: number, to: number, version: number): JobAnchor {
  return {
    from, to, version,
    before: nearby(doc, from, "before", CONTEXT, flat),
    after: nearby(doc, to, "after", CONTEXT, flat),
    original: flat(doc, from, to),
  };
}

const commonSuffix = (a: string, b: string) => {
  let n = 0;
  while (n < a.length && n < b.length && a[a.length - 1 - n] === b[b.length - 1 - n]) n++;
  return n;
};
const commonPrefix = (a: string, b: string) => {
  let n = 0;
  while (n < a.length && n < b.length && a[n] === b[n]) n++;
  return n;
};

/** 在改动过的稿子里重新找到这个位置。找不到返回 null，不猜 */
export function locate(doc: PMNode, anchor: JobAnchor): { from: number; to: number } | null {
  const { text, toPos } = flatten(doc);
  const { before, after, original } = anchor;
  const candidates: number[] = [];
  if (original) {
    for (let at = text.indexOf(original); at >= 0 && candidates.length < 500; at = text.indexOf(original, at + 1)) candidates.push(at);
  } else {
    if (!before && !after) return text ? null : { from: toPos(0), to: toPos(0) };
    // 用光标两侧的一小段文字去找，先长后短
    for (const size of [40, 20, 8]) {
      const left = before.slice(-size);
      const right = after.slice(0, size);
      if (left) for (let at = text.indexOf(left); at >= 0 && candidates.length < 500; at = text.indexOf(left, at + 1)) candidates.push(at + left.length);
      if (right) for (let at = text.indexOf(right); at >= 0 && candidates.length < 500; at = text.indexOf(right, at + 1)) candidates.push(at);
      if (candidates.length) break;
    }
  }
  let best: { at: number; score: number } | null = null;
  for (const at of candidates) {
    const score = commonSuffix(text.slice(0, at), before) + commonPrefix(text.slice(at + original.length), after);
    if (!best || score > best.score || (score === best.score && Math.abs(toPos(at) - anchor.from) < Math.abs(toPos(best.at) - anchor.from))) best = { at, score };
  }
  if (!best) return null;
  return { from: toPos(best.at), to: toPos(best.at + original.length) };
}

// ---------- 待定稿在编辑器里的位置 ----------

export type Spot = { from: number; to: number; lost: boolean; /** 空表示整章，总在稿末 */ anchor: JobAnchor | null };
type Message = { put?: Record<string, { anchor: JobAnchor | null; at?: { from: number; to: number } }>; drop?: string[] };
type State = { spots: Map<string, Spot>; decorations: DecorationSet };
const key = new PluginKey<State>("drafts");

const place = (doc: PMNode, anchor: JobAnchor | null, at?: { from: number; to: number }): Spot => {
  const end = doc.content.size;
  if (!anchor) return { from: end, to: end, lost: false, anchor };
  const found = at ?? locate(doc, anchor);
  return found ? { ...found, lost: false, anchor } : { from: end, to: end, lost: true, anchor };
};

/** 位置所在段落的后面 */
const afterBlock = (doc: PMNode, pos: number) => {
  const $pos = doc.resolve(Math.min(pos, doc.content.size));
  return $pos.depth ? $pos.after(1) : $pos.pos;
};

type Hosts = Map<string, HTMLElement>;
function decorate(doc: PMNode, spots: Map<string, Spot>, hosts: Hosts): DecorationSet {
  const list: Decoration[] = [];
  for (const [id, spot] of spots) {
    list.push(
      Decoration.widget(afterBlock(doc, spot.to), () => hosts.get(id)!, { key: `draft:${id}`, side: 1, ignoreSelection: true, stopEvent: () => true }),
    );
    if (spot.from < spot.to) list.push(Decoration.inline(spot.from, spot.to, { class: "being-changed" }));
  }
  return DecorationSet.create(doc, list);
}

export const DraftSpots = Extension.create<object, { hosts: Hosts }>({
  name: "draftSpots",
  addStorage: () => ({ hosts: new Map() }),
  addProseMirrorPlugins() {
    const hosts = this.storage.hosts;
    return [
      new Plugin<State>({
        key,
        state: {
          init: () => ({ spots: new Map(), decorations: DecorationSet.empty }),
          apply(tr, old) {
            const message = tr.getMeta(key) as Message | undefined;
            if (!tr.docChanged && !message) return old;
            const spots = new Map(old.spots);
            if (tr.docChanged && spots.size) {
              // 整章被换掉（恢复旧版本等）时位置映射没有意义，按文字重新找
              const replaced = tr.steps.some((step, i) => {
                let whole = false;
                step.getMap().forEach((from, to) => (whole ||= from === 0 && to === tr.docs[i]!.content.size));
                return whole;
              });
              for (const [id, spot] of spots) {
                if (!spot.anchor || spot.lost || replaced) spots.set(id, place(tr.doc, spot.anchor));
                else {
                  const from = tr.mapping.map(spot.from, 1);
                  spots.set(id, { ...spot, from, to: Math.max(from, tr.mapping.map(spot.to, spot.from === spot.to ? 1 : -1)) });
                }
              }
            }
            for (const [id, { anchor, at }] of Object.entries(message?.put ?? {})) spots.set(id, place(tr.doc, anchor, at));
            for (const id of message?.drop ?? []) {
              spots.delete(id);
              hosts.delete(id);
            }
            return { spots, decorations: decorate(tr.doc, spots, hosts) };
          },
        },
        props: { decorations: (state) => key.getState(state)?.decorations },
      }),
    ];
  },
});

const hostsOf = (editor: Editor) => (editor.storage as unknown as { draftSpots: { hosts: Hosts } }).draftSpots.hosts;
export function hostOf(editor: Editor, id: string): HTMLElement {
  const hosts = hostsOf(editor);
  let host = hosts.get(id);
  if (!host) {
    host = document.createElement("div");
    host.className = "draft-host";
    hosts.set(id, host);
  }
  return host;
}
export const spotsOf = (state: EditorState) => key.getState(state)!.spots;
export function moveSpots(editor: Editor, message: Message) {
  for (const id of Object.keys(message.put ?? {})) hostOf(editor, id);
  editor.view.dispatch(editor.state.tr.setMeta(key, message).setMeta("addToHistory", false));
}

// ---------- 取文字、放文字 ----------

/** 光标前、选中、光标后的正文，给模型当上下文 */
export function around(doc: PMNode, from: number, to: number) {
  const prose = (d: PMNode, a: number, b: number) => (a < b ? serializeProse(docToBlocks(d.slice(a, b, true).content)) : "");
  return {
    before: nearby(doc, from, "before", 9000, prose),
    selection: prose(doc, from, to),
    after: nearby(doc, to, "after", 900, prose),
  };
}

const isBlank = (doc: PMNode) => doc.childCount === 1 && doc.firstChild!.isTextblock && doc.firstChild!.content.size === 0;
export const isEmptyDoc = (doc: PMNode) => isBlank(doc) || docToProse(doc).trim() === "";

const SENTENCE_END = /[。！？…”』」）!?~～.—]$/;

/** 把文字放进稿子，单独算一次撤销。返回放进去以后的文档，用来判断之后有没有再改过 */
export function insertProse(editor: Editor, text: string, where: { kind: "range"; from: number; to: number } | { kind: "all" } | { kind: "end" }): PMNode {
  const { state, view } = editor;
  const { schema, doc } = state;
  const closed = proseToSlice(schema, text, false).content;
  const tr: Transaction = closeHistory(state.tr);
  let start: number;
  let end: number;
  if (where.kind === "all" || (where.kind === "end" && isEmptyDoc(doc))) {
    tr.replaceWith(0, doc.content.size, closed);
    start = 1;
    end = tr.doc.content.size;
  } else if (where.kind === "end") {
    // 稿末的空段落顺手去掉
    let at = doc.content.size;
    for (let i = doc.childCount - 1; i >= 0 && doc.child(i).isTextblock && doc.child(i).content.size === 0; i--) at -= doc.child(i).nodeSize;
    tr.replaceWith(at, doc.content.size, closed);
    start = at + 1;
    end = tr.doc.content.size;
  } else {
    const { from, to } = where;
    const $from = doc.resolve(from);
    const paragraph = $from.parent;
    const lead = $from.depth ? paragraph.textBetween(0, $from.parentOffset) : "";
    if (from === to && $from.depth && $from.parentOffset === paragraph.content.size && (!lead || SENTENCE_END.test(lead))) {
      // 续写：上一句已经完整，另起一段；光标在空段落里就用掉它
      const at = lead ? $from.after(1) : $from.before(1);
      tr.replaceWith(at, $from.after(1), closed);
      start = at + 1;
      end = at + closed.size;
    } else {
      tr.replaceRange(from, to, proseToSlice(schema, text, true));
      start = from;
      end = tr.mapping.map(to, 1);
    }
  }
  const size = tr.doc.content.size;
  tr.setSelection(where.kind === "range" ? TextSelection.near(tr.doc.resolve(Math.min(end, size)), -1) : TextSelection.near(tr.doc.resolve(Math.min(start, size))));
  view.dispatch(tr.scrollIntoView());
  view.dispatch(closeHistory(view.state.tr));
  view.focus();
  return view.state.doc;
}

