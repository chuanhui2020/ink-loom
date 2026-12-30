import { type FormEvent, useEffect, useState } from "react";
import { Link, useNavigate } from "react-router";
import { api, errorText } from "../api";
import { queryClient, useNovels } from "../data";
import { DeleteNovelDialog } from "./DeleteNovelDialog";
import { ImportDialog } from "./ImportDialog";
import { Shell } from "./Shell";
import { Button, Dialog, Field, formatTime, formatWords, Icon } from "../ui";

export function Shelf() {
  const novels = useNovels();
  const [creating, setCreating] = useState(false);
  const [importing, setImporting] = useState(false);
  const [deleting, setDeleting] = useState<string | null>(null);
  useEffect(() => {
    document.title = "我的作品 - InkLoom";
  }, []);
  const list = novels.data ?? [];

  return (
    <Shell>
      <div className="page-head">
        <h1>我的作品</h1>
        {list.length > 1 && <p className="quiet numbers">{list.length} 部，共 {formatWords(list.reduce((n, w) => n + w.wordCount, 0))}</p>}
        <span className="spacer" />
        <Button onClick={() => setImporting(true)}>导入</Button>
        <Button kind="primary" onClick={() => setCreating(true)}>新建作品</Button>
      </div>
      {novels.isPending && <p className="quiet">正在加载……</p>}
      {novels.error && <p className="quiet">{errorText(novels.error)} <button type="button" className="link" onClick={() => void novels.refetch()}>重试</button></p>}
      {novels.data?.length === 0 && (
        <div className="empty">
          <p>还没有作品。起个暂定名就能开始，以后随时能改。</p>
          <Button kind="primary" onClick={() => setCreating(true)}>新建作品</Button>
        </div>
      )}
      {list.length > 0 && (
        <ul className="works">
          {list.map((n) => (
            <li key={n.id}>
              <Link to={`/studio/${n.id}`}>
                <h2>{n.title}</h2>
                <span>{n.chapterCount} 章</span>
                <span>{formatWords(n.wordCount)}</span>
                <span>{n.publishedCount ? `已发布 ${n.publishedCount} 章` : "未发布"}</span>
                <time dateTime={new Date(n.updatedAt).toISOString()}>{formatTime(n.updatedAt)}</time>
                {n.blockedAt && <p className="blocked">已被管理员撤下，读者看不到，恢复前不能发布</p>}
              </Link>
              <Button kind="danger" aria-label={`删除《${n.title}》`} aria-haspopup="dialog" onClick={() => setDeleting(n.id)}>
                <Icon name="trash" />删除
              </Button>
            </li>
          ))}
        </ul>
      )}
      {importing && <ImportDialog onClose={() => setImporting(false)} />}
      {creating && <CreateNovel onClose={() => setCreating(false)} />}
      {deleting && <DeleteNovelDialog novelId={deleting} onClose={() => setDeleting(null)} />}
    </Shell>
  );
}

function CreateNovel({ onClose }: { onClose: () => void }) {
  const navigate = useNavigate();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const title = String(new FormData(e.currentTarget).get("title"));
    setBusy(true);
    try {
      const { id, chapterId } = await api<{ id: string; chapterId: string }>("POST", "/novels", { title });
      void queryClient.invalidateQueries({ queryKey: ["novels"] });
      void navigate(`/studio/${id}/${chapterId}`);
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title="新建作品" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="作品名" hint="会自动建好第一卷和第一章" error={error}>
          {(id) => <input id={id} name="title" required maxLength={100} autoFocus />}
        </Field>
        <div className="dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" kind="primary" busy={busy}>创建</Button>
        </div>
      </form>
    </Dialog>
  );
}
