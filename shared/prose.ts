/**
 * 小说正文的格式：Markdown 的一个很小的子集。
 *
 * - 一行一个段落，段落之间空一行；多出来的空行表示作者有意留的空段落
 * - `**粗体**`、`*斜体*`、`***粗斜体***`
 * - 单独一行 `---` 是分隔线
 * - `\` 转义 `*`、`\` 和行首的 `-`
 *
 * 其他 Markdown 语法（标题、列表、链接、HTML）一律当普通文字，不会丢字。
 * 编辑器、读者页、导出、提示词都经过这里，格式只在这一处定义。
 */

export type Run = { text: string; bold?: boolean; italic?: boolean };
export type Block = { type: "p"; runs: Run[] } | { type: "hr" };

const HR_LINE = /^\s*(?:(?:\*\s*){3,}|(?:-\s*){3,}|(?:_\s*){3,})$/;

export function parseProse(source: string): Block[] {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: Block[] = [];
  let blanks = 0;
  for (const line of lines) {
    if (line.trim() === "") {
      blanks++;
      continue;
    }
    if (blocks.length > 0) {
      for (let i = 0; i < Math.floor(blanks / 2); i++) blocks.push({ type: "p", runs: [] });
    }
    blanks = 0;
    blocks.push(HR_LINE.test(line) ? { type: "hr" } : { type: "p", runs: parseInline(line) });
  }
  return blocks;
}

type Token = { kind: "text"; text: string } | { kind: "stars"; at: number; bold: boolean; italic: boolean };

/** 把段内的源码位置换成可见文字位置。只有看完整段，才能判定星号是否配对。 */
export function plainLineAt(line: string, at: number) {
  if (HR_LINE.test(line)) return { text: "", boundary: 0 };
  const cut = { at, visible: at };
  const text = parseInline(line, cut).map((r) => r.text).join("");
  return { text, boundary: cut.visible };
}

function parseInline(line: string, cut?: { at: number; visible: number }): Run[] {
  const tokens: Token[] = [];
  let text = "";
  const flush = () => {
    if (text) tokens.push({ kind: "text", text });
    text = "";
  };
  for (let i = 0; i < line.length; ) {
    const ch = line[i]!;
    if (ch === "\\" && i + 1 < line.length && /[!-/:-@[-`{-~]/.test(line[i + 1]!)) {
      if (cut && i < cut.at) cut.visible--;
      text += line[i + 1];
      i += 2;
    } else if (ch === "*") {
      let n = 1;
      while (line[i + n] === "*") n++;
      if (n <= 3) {
        flush();
        tokens.push({ kind: "stars", at: i, bold: n >= 2, italic: n !== 2 });
      } else {
        text += "*".repeat(n);
      }
      i += n;
    } else {
      text += ch;
      i++;
    }
  }
  flush();

  // 不成对的星号当普通文字，否则一个孤立的 * 会让整段变斜体
  const literal = new Map<Token, string>();
  for (const [mark, chars] of [["bold", "**"], ["italic", "*"]] as const) {
    const hits = tokens.filter((t) => t.kind === "stars" && t[mark]);
    if (hits.length % 2 === 1) {
      const last = hits[hits.length - 1]! as Extract<Token, { kind: "stars" }>;
      last[mark] = false;
      literal.set(last, (literal.get(last) ?? "") + chars);
    }
  }

  const runs: Run[] = [];
  let bold = false;
  let italic = false;
  const push = (value: string) => {
    if (value) runs.push(makeRun(value, bold, italic));
  };
  for (const token of tokens) {
    if (token.kind === "text") {
      push(token.text);
    } else {
      if (cut && token.at < cut.at) {
        const marks = (token.bold ? 2 : 0) + (token.italic ? 1 : 0);
        cut.visible -= Math.min(marks, cut.at - token.at);
      }
      push(literal.get(token) ?? "");
      if (token.bold) bold = !bold;
      if (token.italic) italic = !italic;
    }
  }
  return mergeRuns(runs);
}

function makeRun(text: string, bold: boolean, italic: boolean): Run {
  const run: Run = { text };
  if (bold) run.bold = true;
  if (italic) run.italic = true;
  return run;
}

function mergeRuns(runs: Run[]): Run[] {
  const out: Run[] = [];
  for (const run of runs) {
    if (!run.text) continue;
    const prev = out[out.length - 1];
    if (prev && !!prev.bold === !!run.bold && !!prev.italic === !!run.italic) prev.text += run.text;
    else out.push({ ...run });
  }
  return out;
}

export function serializeProse(blocks: Block[]): string {
  const parts: string[] = [];
  for (const block of blocks) {
    if (block.type === "hr") {
      parts.push("---");
      continue;
    }
    const line = serializeInline(block.runs);
    parts.push(line.trim() === "" ? "" : line);
  }
  while (parts.length && parts[parts.length - 1] === "") parts.pop();
  while (parts.length && parts[0] === "") parts.shift();
  return parts.join("\n\n");
}

function serializeInline(runs: Run[]): string {
  // 纯空白不带格式，否则加粗的空格会写成 `** **`，读回来就成了分隔线
  const merged = mergeRuns(
    runs.map((r) => {
      const text = r.text.replace(/[\r\n]+/g, " ");
      return text.trim() === "" ? { text } : { ...r, text };
    }),
  );
  let out = "";
  let bold = false;
  let italic = false;
  const switchTo = (b: boolean, i: boolean) => {
    const n = (b !== bold ? 2 : 0) + (i !== italic ? 1 : 0);
    out += "*".repeat(n);
    bold = b;
    italic = i;
  };
  for (const run of merged) {
    switchTo(!!run.bold, !!run.italic);
    out += run.text.replace(/[\\*]/g, "\\$&");
  }
  switchTo(false, false);
  // 作者真的打了一行 --- 或 ___ 时，不能变成分隔线
  if (HR_LINE.test(out)) out = out.replace(/\S/, "\\$&");
  return out;
}

export function blocksToPlain(blocks: Block[]): string {
  return blocks
    .map((b) => (b.type === "hr" ? "" : b.runs.map((r) => r.text).join("")))
    .filter((t) => t.trim() !== "")
    .join("\n");
}

export function proseToPlain(source: string): string {
  return blocksToPlain(parseProse(source));
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/** 渲染成 HTML。所有文字都转义，原文里的 HTML 只会显示成文字。 */
export function proseToHtml(source: string): string {
  return parseProse(source)
    .map((block) => {
      if (block.type === "hr") return "<hr>";
      if (block.runs.length === 0) return '<p class="gap"></p>';
      const inner = block.runs
        .map((run) => {
          let html = escapeHtml(run.text);
          if (run.italic) html = `<em>${html}</em>`;
          if (run.bold) html = `<strong>${html}</strong>`;
          return html;
        })
        .join("");
      return `<p>${inner}</p>`;
    })
    .join("\n");
}

const WORD =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]|[\u3001-\u303F\uFF01-\uFF0F\uFF1A-\uFF20\uFF3B-\uFF40\uFF5B-\uFF65“”‘’…—·]|[\p{Script=Latin}\p{Nd}]+(?:['’.\-][\p{Script=Latin}\p{Nd}]+)*/gu;

/** 中文字数：汉字和全角标点各算一个，连续的西文或数字算一个。 */
export function countWords(plain: string): number {
  return plain.match(WORD)?.length ?? 0;
}

export function countProse(source: string): number {
  return countWords(proseToPlain(source));
}

/**
 * 清理模型输出里不属于正文的东西：代码围栏、开头的章节标题、标题井号、
 * 行首的全角空格（段首缩进由样式负责）。流式过程中反复调用也安全。
 */
export function cleanModelProse(text: string): string {
  const lines = text.replace(/\r\n?/g, "\n").split("\n").filter((l) => !/^\s*```/.test(l));
  const first = lines.findIndex((l) => l.trim() !== "");
  if (first >= 0) {
    const line = lines[first]!.trim().replace(/^\*+|\*+$/g, "");
    if (/^#{1,6}\s/.test(line) || /^第[零〇一二三四五六七八九十百千万两\d]{1,9}[章回节](?:$|[\s:：])/.test(line)) {
      lines.splice(0, first + 1);
    }
  }
  return lines
    .map((l) => l.replace(/^[ \t\u3000]+/, "").replace(/^#{1,6}\s+/, ""))
    .join("\n")
    .replace(/^\n+/, "");
}
