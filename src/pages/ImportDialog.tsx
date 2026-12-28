import { useState } from "react";
import { useNavigate } from "react-router";
import { type ImportedVolume, splitBook } from "../../shared/book";
import { countProse } from "../../shared/prose";
import { api, errorText } from "../api";
import { queryClient, refreshNovel } from "../data";
import { Button, Dialog, Field, formatWords } from "../ui";

const MAX_CHAPTER = 280_000;
const CHUNK_CHAPTERS = 20;
const CHUNK_CHARS = 600_000;

/** 老的 TXT 多半是 GBK。先按 UTF-8 严格解码，不行再换 */
async function readText(file: File): Promise<string> {
  const bytes = await file.arrayBuffer();
  if (new Uint8Array(bytes.slice(0, 2)).join() === "255,254") return new TextDecoder("utf-16le").decode(bytes);
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return new TextDecoder("gb18030").decode(bytes);
  }
}

/** 导入 TXT 或 Markdown，按标题自动分章。给了 novelId 就加到那部作品后面，否则新建一部 */
export function ImportDialog({ novelId, onClose }: { novelId?: string; onClose: () => void }) {
  const navigate = useNavigate();
  const [book, setBook] = useState<{ name: string; volumes: ImportedVolume[] } | null>(null);
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [progress, setProgress] = useState<number | null>(null);

  const choose = async (file: File | undefined) => {
    setBook(null);
    setError(null);
    if (!file) return;
    try {
      const name = file.name.replace(/\.(txt|md|markdown)$/i, "");
      const volumes = splitBook(await readText(file), { markdown: /\.(md|markdown)$/i.test(file.name), name });
      if (!volumes.length) throw new Error("这个文件里没有文字");
      const long = volumes.flatMap((v) => v.chapters).find((c) => c.body.length > MAX_CHAPTER);
      if (long) throw new Error(`《${long.title}》有 ${formatWords(countProse(long.body))}，一章放不下。请在文件里给每章加上“第一章”这样的标题行`);
      setBook({ name, volumes });
      setTitle(name);
    } catch (err) {
      setError(errorText(err));
    }
  };

  const chapters = book?.volumes.flatMap((v) => v.chapters) ?? [];
  const run = async () => {
    setError(null);
    setProgress(0);
    let done = 0;
    try {
      const target = novelId ?? (await api<{ id: string }>("POST", "/novels", { title: title.trim() || book!.name, empty: true })).id;
      for (const [i, volume] of book!.volumes.entries()) {
        const { id } = await api<{ id: string }>("POST", `/novels/${target}/volumes`, { title: volume.title || (novelId ? "导入的章节" : i ? `第 ${i + 1} 卷` : "正文") });
        let chunk: typeof volume.chapters = [];
        let size = 0;
        const send = async () => {
          if (!chunk.length) return;
          await api("POST", `/volumes/${id}/chapters/batch`, { chapters: chunk });
          setProgress((done += chunk.length));
          chunk = [];
          size = 0;
        };
        for (const chapter of volume.chapters) {
          if (chunk.length >= CHUNK_CHAPTERS || size + chapter.body.length > CHUNK_CHARS) await send();
          chunk.push(chapter);
          size += chapter.body.length;
        }
        await send();
      }
      void queryClient.invalidateQueries({ queryKey: ["novels"] });
      await refreshNovel(target);
      onClose();
      if (!novelId) void navigate(`/studio/${target}`);
    } catch (err) {
      setError(`${errorText(err)}。已导入 ${done} 章${done ? "，可以在作品里看到" : ""}`);
      setProgress(null);
      void queryClient.invalidateQueries({ queryKey: ["novels"] });
      if (novelId) void refreshNovel(novelId);
    }
  };

  return (
    <Dialog title={novelId ? "导入章节" : "导入作品"} onClose={onClose} dismissable={progress === null}>
      <Field label="文件" hint="支持 TXT 和 Markdown。按“第一章”“第二卷”这样的标题行自动分开" error={error}>
        {(id) => <input id={id} type="file" accept=".txt,.md,.markdown,text/plain,text/markdown" disabled={progress !== null} onChange={(e) => void choose(e.target.files?.[0])} />}
      </Field>
      {book && (
        <>
          {!novelId && <Field label="作品名">{(id) => <input id={id} maxLength={100} value={title} onChange={(e) => setTitle(e.target.value)} />}</Field>}
          <p>认出 {book.volumes.length > 1 ? `${book.volumes.length} 卷 ` : ""}{chapters.length} 章，共 {formatWords(chapters.reduce((n, c) => n + countProse(c.body), 0))}。</p>
          <ol className="import-list">
            {book.volumes.map((v, vi) => (
              <li key={vi}>
                {v.title && <b>{v.title}</b>}
                <ul>{v.chapters.slice(0, 200).map((c, i) => <li key={i}><span>{c.title}</span><small>{formatWords(countProse(c.body))}</small></li>)}</ul>
              </li>
            ))}
          </ol>
        </>
      )}
      <div className="dialog-actions">
        {progress !== null && <span role="status" className="quiet">正在导入 {progress} / {chapters.length}</span>}
        <span className="spacer" />
        <Button disabled={progress !== null} onClick={onClose}>取消</Button>
        <Button kind="primary" disabled={!book} busy={progress !== null} onClick={() => void run()}>导入</Button>
      </div>
    </Dialog>
  );
}
