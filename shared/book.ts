import { type Block, parseProse, proseToPlain, serializeProse } from "./prose";

export type ImportedChapter = { title: string; body: string };
export type ImportedVolume = { title: string; chapters: ImportedChapter[] };

const NUM = "[零〇一二两三四五六七八九十百千万\\d０-９]+";
const VOLUME = new RegExp(`^第\\s*${NUM}\\s*[卷部集](?:[\\s:：、.·—-].{0,40})?$`);
const CHAPTER = new RegExp(`^(?:第\\s*${NUM}\\s*[章回节](?:[\\s:：、.·—-]*.{0,40})?|(?:序章|序言|楔子|引子|尾声|终章|后记|番外)(?:[\\s:：、.·—-].{0,40}|${NUM})?|Chapter\\s+\\d+.{0,60})$`, "i");
/** 行尾是句子标点的多半是正文，不是标题 */
const SENTENCE = /[。！？!?…，,；;”"]$/;

const plainToProse = (lines: string[]) => serializeProse(lines.map((l) => l.trim()).filter(Boolean).map((text): Block => ({ type: "p", runs: [{ text }] })));

/** 把一整本书的文本按卷和章拆开。认不出章节就整本当一章 */
export function splitBook(source: string, options: { markdown: boolean; name: string }): ImportedVolume[] {
  const lines = source.replace(/^\ufeff/, "").replace(/\r\n?/g, "\n").split("\n");
  const levels = options.markdown ? lines.map((l) => /^(#{1,6})\s+\S/.exec(l)?.[1]!.length ?? 0) : [];
  // Markdown 里用得最多的那一级标题是章，更高的是卷或书名
  const used = levels.filter(Boolean);
  const chapterLevel = used.length ? Math.max(...used) : 0;

  const volumes: ImportedVolume[] = [];
  let volume: ImportedVolume | null = null;
  let title: string | null = null;
  let buffer: string[] = [];
  const flush = () => {
    const body = options.markdown ? serializeProse(parseProse(buffer.join("\n"))) : plainToProse(buffer);
    buffer = [];
    // 第一个标题之前的零散文字单独成章，空的不要
    if (title === null && !body.trim()) return;
    if (!volume) volumes.push((volume = { title: "", chapters: [] }));
    volume.chapters.push({ title: (title ?? "开头").slice(0, 100), body });
  };
  lines.forEach((raw, i) => {
    const line = raw.trim();
    const level = levels[i] ?? 0;
    const text = level ? line.replace(/^#+\s+/, "").replace(/\s+#+$/, "") : line;
    const heading = !SENTENCE.test(text);
    if (level ? level < chapterLevel && !CHAPTER.test(text) : heading && VOLUME.test(text)) {
      flush();
      title = null;
      volume = { title: text.slice(0, 100), chapters: [] };
      volumes.push(volume);
    } else if (level || (heading && CHAPTER.test(text))) {
      flush();
      title = text;
    } else {
      buffer.push(raw);
    }
  });
  flush();
  const filled = volumes.filter((v) => v.chapters.length);
  if (filled.length === 1 && filled[0]!.chapters.length === 1 && title === null) filled[0]!.chapters[0]!.title = options.name.slice(0, 100);
  return filled;
}

type ExportBook = { title: string; intro: string; volumes: { title: string; chapters: { title: string; body: string }[] }[] };

export function bookToMarkdown(book: ExportBook): string {
  const many = book.volumes.length > 1;
  return [
    `# ${book.title}`,
    book.intro.trim(),
    ...book.volumes.flatMap((v) => [many ? `## ${v.title}` : "", ...v.chapters.flatMap((c) => [`${many ? "###" : "##"} ${c.title}`, c.body.trim()])]),
  ].filter(Boolean).join("\n\n") + "\n";
}

export function bookToText(book: ExportBook): string {
  const many = book.volumes.length > 1;
  const indent = (body: string) => proseToPlain(body).split("\n").filter((l) => l.trim()).map((l) => `　　${l}`).join("\n");
  return [
    book.title,
    book.intro.trim(),
    ...book.volumes.flatMap((v) => [many ? v.title : "", ...v.chapters.flatMap((c) => [c.title, indent(c.body)])]),
  ].filter(Boolean).join("\n\n") + "\n";
}
