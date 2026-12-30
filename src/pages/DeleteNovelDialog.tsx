import { useQuery } from "@tanstack/react-query";
import { useId, useState } from "react";
import type { NovelDeletePreview } from "../../shared/types";
import { api, ApiFailure, errorText } from "../api";
import { discardBookFields } from "../autosave";
import { forgetNovel, queryClient } from "../data";
import { discardChapters } from "../editor/sync";
import { Button, Dialog, Field, toast } from "../ui";

export function DeleteNovelDialog({ novelId, onClose, onDeleted = onClose }: {
  novelId: string; onClose: () => void; onDeleted?: () => void;
}) {
  // 每次打开都取一份新的确认信息。作者输入期间保持不变，由删除接口核对是否过期。
  const preview = useQuery({
    queryKey: ["delete-novel", novelId],
    queryFn: () => api<NovelDeletePreview>("GET", `/novels/${novelId}?view=delete`),
    gcTime: 0, staleTime: Infinity, retry: false,
  });
  const descriptionId = useId();
  const [typed, setTyped] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const title = typed.trim();
  const book = preview.data;
  const failure = preview.error ?? error;
  const missing = failure instanceof ApiFailure && failure.status === 404;
  const matches = title === book?.title;
  const mismatch = book && !book.title.startsWith(title);
  const close = () => {
    if (missing) void queryClient.invalidateQueries({ queryKey: ["novels"] });
    onClose();
  };
  const remove = async () => {
    if (!book || !matches || busy || preview.isFetching || preview.error || missing) return;
    setBusy(true);
    setError(null);
    try {
      await api("DELETE", `/novels/${novelId}`, { title, chapterCount: book.chapterIds.length, publishedCount: book.publishedCount });
    } catch (err) {
      if (err instanceof ApiFailure && err.status === 409) {
        setTyped("");
        void queryClient.invalidateQueries({ queryKey: ["novels"] });
        void preview.refetch();
      }
      setError(err);
      setBusy(false);
      return;
    }
    discardBookFields(novelId);
    const ids = new Set(book.chapterIds);
    discardChapters(ids);
    forgetNovel(novelId, ids);
    toast(`已删除《${book.title}》`);
    onDeleted();
  };

  return (
    <Dialog title="删除作品" onClose={close} dismissable={!busy}>
      {preview.isPending && <p className="quiet" role="status">正在核对作品……</p>}
      {(missing || preview.error) && (
        <>
          <p className="field-error" role="alert">{missing ? "找不到这部作品，可能已在别处删除。" : errorText(preview.error)}</p>
          <div className="dialog-actions">
            <Button onClick={close}>{missing ? "知道了" : "取消"}</Button>
            {!missing && <Button onClick={() => void preview.refetch()}>重试</Button>}
          </div>
        </>
      )}
      {book && !preview.error && !missing && (
        <div className="delete-novel">
          <div id={descriptionId}>
            <p className="delete-title">《<bdi>{book.title}</bdi>》</p>
            <p className="quiet">共 {book.chapterIds.length} 章 · 链接名 {book.slug}</p>
            <div className="delete-warning">
              <p>全部章节、设定、历史版本和 AI 稿件都会删除，<strong>无法恢复</strong>。AI 生成也会停止。</p>
              {book.publishedCount > 0 && <p>已发布的 {book.publishedCount} 章将同时下架。</p>}
            </div>
          </div>
          <Field label="请输入完整作品名以确认删除" error={error ? errorText(error) : mismatch ? "作品名不一致，请核对后再输入" : null}>
            {(id) => (
              <input id={id} required autoFocus autoComplete="off" aria-describedby={descriptionId} aria-invalid={mismatch} disabled={busy || preview.isFetching} value={typed}
                onChange={(e) => { setTyped(e.target.value); setError(null); }} />
            )}
          </Field>
          <div className="dialog-actions">
            <Button disabled={busy} onClick={close}>取消</Button>
            <Button kind="danger" busy={busy} disabled={!matches || preview.isFetching} onClick={() => void remove()}>
              {busy ? "正在删除……" : "确认删除"}
            </Button>
          </div>
        </div>
      )}
    </Dialog>
  );
}
