import type { Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { useEffect, useRef, useState } from "react";
import { countWords } from "../../shared/prose";
import { cleanPastedHtml, docToProse, extensions, plainToSlice, proseToJson } from "./doc";
import { DraftSpots } from "../ai/placement";
import type { ChapterSync } from "./sync";

const withDrafts = [...extensions, DraftSpots];
const cursorKey = (chapterId: string) => `cursor:${chapterId}`;

/** 只记光标，不记选区：重开一章时如果还选着一整段，一打字就把它换掉了 */
type Saved = { at: number; scroll: number };
const readCursor = (chapterId: string): Saved | null => {
  try {
    const saved = JSON.parse(localStorage.getItem(cursorKey(chapterId)) ?? "null") as Saved | null;
    return Number.isInteger(saved?.at) ? saved : null;
  } catch {
    return null;
  }
};

export type Counts = { total: number; selected: number };
export function countEditor(editor: Editor): Counts {
  const { doc, selection } = editor.state;
  return {
    total: countWords(doc.textContent),
    selected: selection.empty ? 0 : countWords(doc.textBetween(selection.from, selection.to, "\n")),
  };
}

/** 一章的编辑器。换章节时由外层换 key 重建，撤销历史也就各章独立 */
export function ProseEditor({ sync, scroller, onEditor }: {
  sync: ChapterSync;
  scroller: React.RefObject<HTMLElement | null>;
  onEditor: (editor: Editor | null) => void;
}) {
  const handler = useRef(onEditor);
  handler.current = onEditor;
  // 只在按章节或冲突处理结果重建编辑器时解析整章。保存状态和面板更新不需要重新解析。
  const [initial] = useState(() => proseToJson(sync.body));

  const editor = useEditor({
    extensions: withDrafts,
    content: initial,
    shouldRerenderOnTransaction: false,
    editorProps: {
      attributes: { class: "prose", "aria-label": "正文", spellcheck: "false" },
      transformPastedHTML: cleanPastedHtml,
      clipboardTextParser: (text, _context, _plain, view) => plainToSlice(view.state.schema, text),
      clipboardTextSerializer: (slice) => slice.content.textBetween(0, slice.content.size, "\n"),
      scrollThreshold: 80,
      scrollMargin: 120,
    },
    onUpdate: ({ editor }) => sync.changed(docToProse(editor.state.doc)),
  });

  useEffect(() => {
    if (!editor) return;
    handler.current(editor);
    const saved = readCursor(sync.chapterId);
    const max = editor.state.doc.content.size;
    editor.commands.setTextSelection(Math.min(saved?.at ?? max, max));
    if (saved) scroller.current?.scrollTo({ top: saved.scroll });
    else scroller.current?.scrollTo({ top: 0 });
    editor.view.focus();

    const remember = () => {
      if (sync.discarded) return;
      try {
        localStorage.setItem(cursorKey(sync.chapterId), JSON.stringify({ at: editor.state.selection.to, scroll: scroller.current?.scrollTop ?? 0 } satisfies Saved));
      } catch { /* 记不住光标不影响写作 */ }
    };
    window.addEventListener("pagehide", remember);
    return () => {
      window.removeEventListener("pagehide", remember);
      remember();
      handler.current(null);
    };
  }, [editor, sync, scroller]);

  return <EditorContent editor={editor} />;
}
