import { useQuery } from "@tanstack/react-query";
import { createPortal } from "react-dom";
import type { ContextUsage } from "../../shared/types";
import { api, errorText } from "../api";
import { Dialog } from "../ui";

const number = (n: number) => n.toLocaleString("zh-CN");
const percent = (n: number) => n.toLocaleString("zh-CN", { style: "percent", maximumFractionDigits: 1 });

export function ContextUsageDialog({ novelId, onClose }: { novelId: string; onClose: () => void }) {
  const usage = useQuery({
    queryKey: ["context-usage", novelId], queryFn: () => api<ContextUsage[]>("GET", `/novels/${novelId}/context-usage`),
    staleTime: 0, gcTime: 0,
  });
  return createPortal(
    <Dialog title="本书的上下文用量" onClose={onClose}>
      <div className="manifest">
        <p className="hint">取最近 100 个任务中已完成的记录，按供应商和模型名称汇总。仅比较有预计值且模型返回了实际输入量的任务，包含缓存和多轮调用。</p>
        {usage.isPending && <p role="status">正在汇总……</p>}
        {usage.error && <p role="alert" className="field-error">{errorText(usage.error)} <button type="button" className="link" onClick={() => void usage.refetch()}>重试</button></p>}
        {usage.data?.length === 0 && <p>还没有可比较的输入用量或章摘要记录。</p>}
        {usage.data?.map((row) => <ModelUsage key={JSON.stringify([row.providerName, row.modelLabel])} row={row} />)}
      </div>
    </Dialog>, document.body,
  );
}

function ModelUsage({ row }: { row: ContextUsage }) {
  const diff = row.estimated - row.actual;
  const attempted = row.summaries - row.budget;
  const partial = row.budget + row.invalid + row.storyChanged;
  return (
    <section>
      <h3>{row.modelLabel} · {row.providerName}</h3>
      {row.compared > 0 && (
        <>
          <dl className="numbers">
            <div><dt>预计输入</dt><dd>{number(row.estimated)} token</dd></div>
            <div><dt>实际输入</dt><dd>{number(row.actual)} token</dd></div>
          </dl>
          <p>共 {row.compared} 个任务，{diff ? `预估比实际${diff > 0 ? "高" : "低"} ${percent(Math.abs(diff) / row.actual)}` : "预估与实际一致"}。</p>
        </>
      )}
      {row.summaries > 0 && (
        <>
          <p>保存了 {row.summaries} 份章摘要，{partial} 份只更新了摘要。</p>
          {attempted > 0 && <p>故事变化格式可用 {attempted - row.invalid} / {attempted} 次（{percent(1 - row.invalid / attempted)}）。</p>}
          {partial > 0 && <p className="hint">预算不足 {row.budget} 次，格式或编号异常 {row.invalid} 次，保存冲突 {row.storyChanged} 次。</p>}
        </>
      )}
    </section>
  );
}
