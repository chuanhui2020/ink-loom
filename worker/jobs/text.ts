/** 模型写不出更多内容时按约定输出的记号，不会进正文 */
export const DONE_MARK = "[[完]]";
export const RESUME_ASK = "上面写到一半停住了。从最后一句之后另起一段接着写完，不要重复已有的文字，也不要解释。";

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

export const segmentWords = (total: number, count: number) => Math.max(100, Math.round(total / count / 50) * 50);

/** 逐段写时追加的指令，预览和实际调用共用。 */
export function segmentAsk(points: string[], targetWords: number | null, i: number) {
  const each = targetWords ? segmentWords(targetWords, points.length) : null;
  const end = i === points.length - 1 ? "这是最后一段，写到章末该停的地方。" : "写完这一条就停，不要写后面的要点，也不要收尾。";
  return `现在只写第 ${i + 1} 条要点：${points[i]}\n${each ? `约 ${each} 字。` : ""}${end}只输出这一段正文。`;
}
