import { useQuery } from "@tanstack/react-query";
import { createPortal } from "react-dom";
import { ACTION_LABELS, type ContextItemKind, type JobManifest } from "../../shared/types";
import { api, errorText } from "../api";
import { Dialog, formatTime } from "../ui";
import { summaryMessage } from "./summary-result";

export const GROUPS: { kinds: ContextItemKind[]; label: string }[] = [
  { kinds: ["template"], label: "写作要求" },
  { kinds: ["bible", "character"], label: "设定和人物现状" },
  { kinds: ["threads"], label: "未收的伏笔" },
  { kinds: ["outline", "summary", "previous"], label: "大纲和前情" },
  { kinds: ["passage"], label: "回查原文" },
  { kinds: ["brief", "written"], label: "这一次的请求" },
];
const number = (n: number) => n.toLocaleString("zh-CN");

/** 从任务快照读取。避免在候选列表里一次下载所有清单。 */
export function ManifestDialog({ id, onClose }: { id: string; onClose: () => void }) {
  const detail = useQuery({
    queryKey: ["job-manifest", id], queryFn: () => api<JobManifest>("GET", `/jobs/${id}?view=manifest`),
    gcTime: 0,
    refetchInterval: (q) => q.state.data?.status === "running" ? 2000 : false,
  });
  return createPortal(
    <Dialog title="当时带了什么" onClose={onClose}>
      {detail.isPending && <p role="status">正在读取清单……</p>}
      {detail.error && <p role="alert" className="field-error">{errorText(detail.error)} <button type="button" className="link" onClick={() => void detail.refetch()}>重试</button></p>}
      {detail.data && <Manifest job={detail.data} />}
    </Dialog>, document.body,
  );
}

function Manifest({ job }: { job: JobManifest }) {
  const { usage, manifest, estimatedInputTokens } = job;
  const multiple = (usage.calls ?? 1) > 1;
  const total = usage.input + usage.cacheRead + usage.cacheWrite;
  const skipped = manifest.filter((item) => !item.included && item.reason !== "limit");
  const limited = manifest.filter((item) => item.reason === "limit");
  return (
    <div className="manifest">
      <p className="quiet">{ACTION_LABELS[job.action]} · {job.modelLabel} · {formatTime(job.createdAt)}</p>
      {job.summaryResult && <p>{summaryMessage[job.summaryResult]}</p>}
      {job.outlineResult && (
        <section>
          <h3>{job.status === "done" ? "当时展开的要点" : "中断前展开的要点"}</h3>
          <p className="result">{job.outlineResult}</p>
        </section>
      )}
      {job.checkResult && (
        <section>
          <h3>{job.status === "done" ? "当时的检查结果" : "中断前的检查结果"}</h3>
          <p className="result">{job.checkResult}</p>
          {job.status === "done" && manifest.some((i) => i.key === "keywords") && !manifest.some((i) => i.kind === "passage" && i.included) && (
            <p className="hint">没有可用的回查摘录，这次检查只用了清单中的其他材料。</p>
          )}
        </section>
      )}
      {!manifest.length ? <p>这次任务没有保存清单。</p> : (
        <>
          <dl className="numbers">
            <div><dt>预计输入</dt><dd>{number(usage.estimatedInput ?? estimatedInputTokens)} token</dd></div>
            <div><dt>{(usage.inputEstimated ?? job.usageEstimated) ? "用量估算" : "实际输入"}</dt><dd>{job.status === "running" ? "生成中" : total ? `${number(total)} token` : "未返回"}</dd></div>
          </dl>
          <p className="hint">输入量含缓存。{multiple ? `上方合计 ${usage.calls} 次调用，下面的材料只列一次。` : "各条材料分别取整，合计可能与整次请求的估算略有差异。"}</p>
          {usage.rounds && (
            <details>
              <summary>查看每次调用的输入量</summary>
              <ol>{usage.rounds.map((round, i) => (
                <li key={i}>
                  <span>{job.action === "check" ? i === 0 ? "提取关键词" : "对照检查" : `第 ${i + 1} 次`}{round.history && <small className="quiet">含已写正文约 {number(round.history)} token</small>}</span>
                  <span>预计 {number(round.estimatedInput)}<br />{round.input === undefined ? "用量未返回" : `实际 ${number(round.input)}`}</span>
                </li>
              ))}</ol>
            </details>
          )}
          {GROUPS.map(({ kinds, label }) => {
            const items = manifest.filter((i) => i.included && kinds.includes(i.kind));
            return items.length > 0 && (
              <section key={label}>
                <h3>{label}</h3>
                <ul>{items.map((i) => <li key={i.key}><span>{i.title}</span><span>{number(i.tokens)}</span></li>)}</ul>
              </section>
            );
          })}
          {skipped.length > 0 && (
            <section>
              <h3>预算放不下，未发送</h3>
              <ul>{skipped.map((i) => <li key={i.key}><span>{i.pinned && "已钉住 · "}{i.title}</span><span>{number(i.tokens)}</span></li>)}</ul>
            </section>
          )}
          {limited.length > 0 && (
            <section>
              <h3>已达回查段数上限，未发送</h3>
              <ul>{limited.map((i) => <li key={i.key}><span>{i.title}</span><span>{number(i.tokens)}</span></li>)}</ul>
            </section>
          )}
        </>
      )}
    </div>
  );
}
