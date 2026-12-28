import { useEffect, useRef, useState } from "react";
import { useNavigate } from "react-router";
import { ACTION_LABELS, type Job } from "../../shared/types";
import { countProse } from "../../shared/prose";
import { api, errorText } from "../api";
import { reveal } from "../ai/actions";
import { useNovelJobs } from "../ai/data";
import { seconds, useTicking } from "../ai/Drafts";
import { refreshJobs, useFeed } from "../ai/feed";
import { formatCost, formatTime, Icon, toast } from "../ui";

const isProse = (j: Job) => j.disposition !== "auto";
const OUTCOME: Record<Job["status"], string> = { running: "", done: "写好了", interrupted: "中途断了", failed: "没写成", refused: "模型没有写", cancelled: "已停止" };

/** 任务托盘：全书正在写的和最近写完的 */
export function Tray({ novelId, chapterId }: { novelId: string; chapterId: string | null }) {
  const jobs = useNovelJobs(novelId);
  const navigate = useNavigate();
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = jobs.data ?? [];
  const running = list.filter((j) => j.status === "running");
  const waiting = list.filter((j) => j.status !== "running" && j.disposition === "pending");

  // 别的章节写完时说一声
  const seen = useRef<Map<string, Job["status"]>>(new Map());
  useEffect(() => {
    for (const job of list) {
      const before = seen.current.get(job.id);
      seen.current.set(job.id, job.status);
      if (before !== "running" || job.status === "running" || !isProse(job) || job.chapterId === chapterId) continue;
      toast(`《${job.chapterTitle}》${OUTCOME[job.status]}`, {
        tone: job.status === "done" || job.status === "cancelled" ? "info" : "error",
        action: { label: "去看看", run: () => void navigate(`/studio/${novelId}/${job.chapterId}`) },
      });
    }
  }, [list, chapterId, navigate, novelId]);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);

  const visit = (job: Job) => {
    setOpen(false);
    if (job.chapterId && job.chapterId !== chapterId) void navigate(`/studio/${novelId}/${job.chapterId}`);
    if (job.disposition === "pending") reveal(job.groupId, 30);
  };
  const label = running.length ? `${running.length} 个任务正在写` : waiting.length ? `${waiting.length} 份稿子等你处理` : "生成任务";
  return (
    <div
      className="popup-root"
      ref={root}
      onKeyDown={(e) => {
        if (e.key === "Escape") setOpen(false);
      }}
    >
      <button type="button" className={`tray-btn ${running.length ? "busy" : ""}`} aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen(!open)}>
        <Icon name="tray" />
        {running.length > 0 ? <span><i>在写 </i>{running.length}</span> : waiting.length > 0 ? <span><i>待处理 </i>{waiting.length}</span> : null}
      </button>
      {open && (
        <div className="popup tray" role="region" aria-label="生成任务">
          {list.length === 0 && <p className="quiet">最近 7 天没有生成任务。</p>}
          <ul>
            {list.slice(0, 40).map((job) => <Row key={job.id} job={job} onVisit={() => visit(job)} />)}
          </ul>
        </div>
      )}
    </div>
  );
}

function Row({ job, onVisit }: { job: Job; onVisit: () => void }) {
  const running = job.status === "running";
  const feed = useFeed(running ? job.id : null);
  useTicking(running);
  const words = running ? countProse(feed.text) : job.wordCount;
  const stop = async () => {
    try {
      await api("POST", `/jobs/${job.id}/cancel`);
      refreshJobs();
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    }
  };
  return (
    <li>
      <button type="button" className="job" onClick={onVisit} disabled={!job.chapterId}>
        <b>{ACTION_LABELS[job.action]}{job.chapterTitle && `：${job.chapterTitle}`}</b>
        <span>
          {job.modelLabel} · {running ? seconds(Date.now() - job.createdAt) : formatTime(job.createdAt)}
          {words > 0 && ` · ${words.toLocaleString("zh-CN")} 字`}
          {!running && job.costMicros > 0 && ` · ${formatCost(job.costMicros)}`}
        </span>
      </button>
      {running ? <button type="button" className="link" onClick={() => void stop()}>停止</button> : (
        <span className={job.status === "done" ? "state" : "state trouble"}>
          {job.status === "done" ? (job.disposition === "pending" ? "待处理" : job.disposition === "accepted" ? "已采用" : job.disposition === "discarded" ? "已放弃" : "完成") : OUTCOME[job.status]}
        </span>
      )}
    </li>
  );
}
