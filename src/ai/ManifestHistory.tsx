import { useQuery } from "@tanstack/react-query";
import { useState } from "react";
import { createPortal } from "react-dom";
import { ACTION_LABELS, type ManifestPage, type SummaryResult } from "../../shared/types";
import { api, errorText } from "../api";
import { Button, Dialog } from "../ui";
import { ManifestDialog } from "./Manifest";

const issues: Partial<Record<SummaryResult, string>> = {
  budget: "提取预算不足", invalid: "提取格式异常", storyChanged: "故事记录有变", skipped: "未采用",
};
const date = new Intl.DateTimeFormat("zh-CN", { year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });

/** 与托盘轮询分开，只在作者翻阅时读取这一页的标题和任务结果。 */
export function ManifestHistory({ novelId, chapterId, onClose }: { novelId: string; chapterId: string | null; onClose: () => void }) {
  const [filter, setFilter] = useState("all");
  const [current, setCurrent] = useState(false);
  const [pages, setPages] = useState<string[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const params = new URLSearchParams({ view: "history", filter });
  if (current && chapterId) params.set("chapterId", chapterId);
  if (pages.length) params.set("cursor", pages.at(-1)!);
  const history = useQuery({
    queryKey: ["manifest-history", novelId, params.toString()],
    queryFn: ({ signal }) => api<ManifestPage>("GET", `/novels/${novelId}/jobs?${params}`, undefined, { signal }),
    staleTime: 0, gcTime: 0,
  });
  const next = history.data?.next;
  return createPortal(
    <Dialog title="历史清单" onClose={onClose}>
      <div className="manifest-history">
        <div className="row filters">
          <select aria-label="筛选历史清单" value={filter} onChange={(e) => {
            setFilter(e.target.value);
            if (e.target.value === "summarizeVolume") setCurrent(false);
            setPages([]);
          }}>
            <option value="all">全部已结束的任务</option>
            <option value="attention">需要核对的摘要</option>
            {Object.entries(ACTION_LABELS).map(([action, label]) => <option key={action} value={action}>{label}</option>)}
          </select>
          {chapterId && filter !== "summarizeVolume" && (
            <label className="row"><input type="checkbox" checked={current} onChange={(e) => { setCurrent(e.target.checked); setPages([]); }} />只看本章</label>
          )}
        </div>
        <p className="hint">列表随目录改名。点开一条，查看任务当时的材料和用量。</p>
        {history.isPending && <p role="status">正在读取历史清单……</p>}
        {history.error && <p role="alert" className="field-error">{errorText(history.error)} <button type="button" className="link" onClick={() => void history.refetch()}>重试</button></p>}
        {history.data?.items.length === 0 && <p role="status" className="quiet">没有符合条件的任务。</p>}
        {!!history.data?.items.length && (
          <ul>
            {history.data.items.map((job) => {
              const warning = job.summaryResult && issues[job.summaryResult];
              return (
                <li key={job.id}>
                  <button type="button" onClick={() => setSelected(job.id)}>
                    <span>{ACTION_LABELS[job.action]}{job.title && ` · ${job.title}`}</span>
                    <small>{date.format(job.createdAt)} · {job.modelLabel}</small>
                    {warning && <small className="warning">{warning}</small>}
                    {job.status !== "done" && <small className="warning">未完成</small>}
                  </button>
                </li>
              );
            })}
          </ul>
        )}
        {(pages.length > 0 || next) && (
          <div className="row">
            <Button disabled={!pages.length} onClick={() => setPages(pages.slice(0, -1))}>上一页</Button>
            <span className="spacer" />
            <span className="quiet" aria-live="polite">第 {pages.length + 1} 页</span>
            <span className="spacer" />
            <Button disabled={!next} onClick={() => next && setPages([...pages, next])}>下一页</Button>
          </div>
        )}
      </div>
      {selected && <ManifestDialog id={selected} onClose={() => setSelected(null)} />}
    </Dialog>, document.body,
  );
}
