import { Extension, type JSONContent } from "@tiptap/core";
import { Bold } from "@tiptap/extension-bold";
import { Document } from "@tiptap/extension-document";
import { HorizontalRule } from "@tiptap/extension-horizontal-rule";
import { Italic } from "@tiptap/extension-italic";
import { Paragraph } from "@tiptap/extension-paragraph";
import { Text } from "@tiptap/extension-text";
import { Placeholder, UndoRedo } from "@tiptap/extensions";
import { Fragment, type Node as PMNode, type Schema, Slice } from "@tiptap/pm/model";
import { type Block, parseProse, serializeProse } from "../../shared/prose";

export function blocksToJson(blocks: Block[]): JSONContent {
  const content = blocks.map((block): JSONContent => {
    if (block.type === "hr") return { type: "horizontalRule" };
    if (block.runs.length === 0) return { type: "paragraph" };
    return {
      type: "paragraph",
      content: block.runs.map((run) => ({
        type: "text",
        text: run.text,
        ...(run.bold || run.italic
          ? { marks: [...(run.bold ? [{ type: "bold" }] : []), ...(run.italic ? [{ type: "italic" }] : [])] }
          : {}),
      })),
    };
  });
  return { type: "doc", content: content.length ? content : [{ type: "paragraph" }] };
}

export const proseToJson = (body: string) => blocksToJson(parseProse(body));

export function docToBlocks(doc: PMNode | Fragment): Block[] {
  const blocks: Block[] = [];
  doc.forEach((node) => {
    if (node.type.name === "horizontalRule") {
      blocks.push({ type: "hr" });
      return;
    }
    const runs: Extract<Block, { type: "p" }>["runs"] = [];
    const collect = (child: PMNode) => {
      if (!child.isText || !child.text) return;
      const has = (name: string) => child.marks.some((m) => m.type.name === name);
      runs.push({ text: child.text, ...(has("bold") ? { bold: true } : {}), ...(has("italic") ? { italic: true } : {}) });
    };
    if (node.isText) collect(node);
    else node.forEach(collect);
    blocks.push({ type: "p", runs });
  });
  return blocks;
}

export const docToProse = (doc: PMNode) => serializeProse(docToBlocks(doc));

/** 把一段正文变成可以插入编辑器的片段。两端开放，首尾段落会和光标所在的段落接上 */
export function proseToSlice(schema: Schema, text: string, open: boolean): Slice {
  const nodes = (blocksToJson(parseProse(text)).content ?? []).map((json) => schema.nodeFromJSON(json));
  const edge = (node: PMNode | undefined) => (open && node?.type.name === "paragraph" ? 1 : 0);
  return new Slice(Fragment.from(nodes), edge(nodes[0]), edge(nodes[nodes.length - 1]));
}

const Keys = Extension.create({
  name: "proseKeys",
  addKeyboardShortcuts() {
    // 正文格式里没有段内换行，Shift+Enter 也当分段
    return { "Shift-Enter": () => this.editor.commands.splitBlock() };
  },
});

const INDENT = /^(?:[ \t\u3000\u00a0]|&nbsp;|&emsp;|&ensp;|&#12288;)+/;

/** 从网页或 Word 粘贴：<br> 当分段，去掉用空格打的段首缩进 */
export const cleanPastedHtml = (html: string) =>
  html
    .replace(/<br\s*\/?>/gi, "</p><p>")
    .replace(/(<(?:p|div|li|h[1-6]|blockquote)(?:\s[^>]*)?>(?:\s*<(?:span|font|strong|b|em|i)(?:\s[^>]*)?>)*)((?:[ \t\u3000\u00a0]|&nbsp;|&emsp;|&ensp;|&#12288;)+)/gi, "$1");

/** 粘贴纯文本：一行一段，星号等符号按原样保留 */
export function plainToSlice(schema: Schema, text: string): Slice {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").map((l) => l.replace(INDENT, "").trimEnd()).filter(Boolean);
  const nodes = lines.map((line) => schema.nodes.paragraph!.create(null, schema.text(line)));
  return nodes.length ? new Slice(Fragment.from(nodes), 1, 1) : Slice.empty;
}

export const extensions = [
  // 待定稿的位置由 DraftSpots 管，见 src/ai/placement.ts
  Document,
  Paragraph,
  Text,
  Bold,
  Italic,
  HorizontalRule,
  Keys,
  UndoRedo.configure({ depth: 500, newGroupDelay: 800 }),
  Placeholder.configure({ placeholder: "从这里开始写……" }),
];
