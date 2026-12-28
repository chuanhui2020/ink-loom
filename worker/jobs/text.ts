/** 模型写不出更多内容时按约定输出的记号，不会进正文 */
export const DONE_MARK = "[[完]]";

const SENTENCE_END = /[。！？…”』」）!?~～.]["”』」）]?\s*$/;

/**
 * 输出在半句话处断开时，退回到一个干净的接缝，再从那里续写。
 * 优先退到上一段末尾；最后一段太长或只有一段时，退到最后一个句号。
 */
export function trimToSeam(text: string): string {
  const trimmed = text.trimEnd();
  if (!trimmed || SENTENCE_END.test(trimmed)) return trimmed;
  const lastBreak = trimmed.lastIndexOf("\n");
  const lastParagraph = trimmed.slice(lastBreak + 1);
  if (lastBreak > 0 && lastParagraph.length <= 400) return trimmed.slice(0, lastBreak).trimEnd();
  const ends = [...lastParagraph.matchAll(/[。！？…!?][”』」）"]?/g)];
  const last = ends[ends.length - 1];
  return last ? trimmed.slice(0, lastBreak + 1 + last.index + last[0].length) : trimmed;
}

/** 两段文字之间保证空一行 */
export const joinText = (text: string) => (text.trim() ? `${text.trimEnd()}\n\n` : "");
