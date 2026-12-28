import { useInfiniteQuery } from "@tanstack/react-query";
import { useEffect } from "react";
import { useSearchParams } from "react-router";
import { ACTION_LABELS, type AdminFailure, type AdminFailures, FAILURE_KINDS, type FailureKind, type FailureOutcome } from "../../shared/types";
import { api, errorText } from "../api";
import { Button } from "../ui";
import { Shell } from "./Shell";

const KINDS: Record<FailureKind, { label: string; advice: string }> = {
  auth: { label: "Key 或权限", advice: "到“模型”页点“测试”确认，不行就换一个 Key。" },
  quota: { label: "余额或额度", advice: "给这家供应商充值或提高额度，或者先换一个 Key。" },
  transient: { label: "临时故障", advice: "偶尔出现不用管，系统会自动重试。经常出现就是这家供应商不稳定，可以减少同时写的份数，或换一家。" },
  not_found: { label: "地址或模型名", advice: "到“模型”页核对接口地址和模型名。" },
  bad_request: { label: "请求被拒", advice: "多半是模型参数填得不对，或者这个 Key 的分组里没有这个模型。对照原文，到“模型”页的“修改参数和价格”里核对。" },
  refused: { label: "内容被拒", advice: "厂商不肯写这段内容。作者可以改一下要点再试，或换一个模型。" },
  region: { label: "地区限制", advice: "到“模型”页把这家供应商的运行地区改成厂商支持的地区。" },
  timeout: { label: "超时", advice: "模型太久没有写完。可以降低思考强度、减少目标字数，或改用按要点逐段写。" },
  interrupted: { label: "任务中断", advice: "多半是平台重启或网站更新造成的。作者可以从断点接着写，或重新生成。" },
};
const OUTCOMES: Record<FailureOutcome, { label: string; bad: boolean }> = {
  failed: { label: "没有写成", bad: true },
  partial: { label: "写到一半断了", bad: true },
  recovered: { label: "重试后写成了", bad: false },
  cancelled: { label: "作者已停止", bad: false },
};

const exact = (time: number) => new Date(time).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", hour12: false });

/** 同一个任务接连重试，报的又是同一个错，合成一条 */
type Group = AdminFailure & { times: number; since: number };
function group(rows: AdminFailure[]): Group[] {
  const out: Group[] = [];
  for (const row of rows) {
    const last = out[out.length - 1];
    if (last && row.jobId && last.jobId === row.jobId && last.kind === row.kind && last.message === row.message) {
      last.times++;
      last.since = row.createdAt;
    } else out.push({ ...row, times: 1, since: row.createdAt });
  }
  return out;
}

/** 模型调用失败的完整记录，作者那边只看得到一句“请告诉管理员” */
export function Failures() {
  const [params, setParams] = useSearchParams();
  const kind = FAILURE_KINDS.find((k) => k === params.get("kind"));
  const lost = params.get("lost") === "1";
  useEffect(() => {
    document.title = "失败记录 - InkLoom";
  }, []);
  const list = useInfiniteQuery({
    queryKey: ["admin", "failures", kind, lost],
    queryFn: ({ pageParam }) => api<AdminFailures>("GET", `/admin/failures?${new URLSearchParams({ ...(kind ? { kind } : {}), ...(lost ? { lost: "1" } : {}), ...(pageParam ? { before: pageParam } : {}) })}`),
    initialPageParam: "",
    getNextPageParam: (page) => page.next,
    staleTime: 0,
  });
  const change = (key: string, value: string) => setParams((old) => {
    const next = new URLSearchParams(old);
    if (value) next.set(key, value);
    else next.delete(key);
    return next;
  }, { replace: true });
  const rows = group(list.data?.pages.flatMap((p) => p.rows) ?? []);
  const recent = list.data?.pages[0]?.recent;
  const filtered = !!kind || lost;
  return (
    <Shell>
      <div className="page-head">
        <h1>失败记录</h1>
        {recent && <p className="quiet">{recent.total === 0 ? "最近 24 小时没有失败" : `最近 24 小时 ${recent.total} 次，其中 ${recent.lost} 次没有成功`}</p>}
        <span className="spacer" />
        <Button busy={list.isRefetching && !list.isFetchingNextPage} onClick={() => void list.refetch()}>刷新</Button>
      </div>
      {(rows.length > 0 || filtered) && (
        <div className="filters">
          <label>
            原因
            <select value={kind ?? ""} onChange={(e) => change("kind", e.target.value)}>
              <option value="">全部</option>
              {(Object.keys(KINDS) as FailureKind[]).map((k) => <option key={k} value={k}>{KINDS[k].label}</option>)}
            </select>
          </label>
          <label><input type="checkbox" checked={lost} onChange={(e) => change("lost", e.target.checked ? "1" : "")} />只看没成功的</label>
        </div>
      )}
      {list.isPending && <p className="quiet">正在加载……</p>}
      {list.error && <p className="field-error">{errorText(list.error)} <button type="button" className="link" onClick={() => void list.refetch()}>重试</button></p>}
      {list.data && rows.length === 0 && (filtered
        ? <p className="quiet">没有符合条件的记录。<button type="button" className="link" onClick={() => setParams({}, { replace: true })}>看全部</button></p>
        : <div className="empty"><p>还没有失败。作者生成内容、你测试模型时出的错都会记在这里，包括自动重试后又写成的，附上供应商返回的原文。记录保留 90 天。</p></div>)}
      <ul className="people failures">{rows.map((r) => <Row key={r.id} row={r} />)}</ul>
      {list.hasNextPage && <Button className="more" busy={list.isFetchingNextPage} onClick={() => void list.fetchNextPage()}>再看更早的</Button>}
      {rows.length > 0 && !list.hasNextPage && <p className="hint more">记录保留 90 天。</p>}
    </Shell>
  );
}

function Row({ row }: { row: Group }) {
  const outcome = OUTCOMES[row.outcome];
  const who = row.source === "test" ? "管理员测试模型" : row.source === "discover" ? "管理员拉取模型列表" : `${row.authorName ?? "已删除的作者"}，${row.action ? ACTION_LABELS[row.action] : "生成"}`;
  const reply = [
    row.httpStatus !== null ? `HTTP ${row.httpStatus}` : row.kind === "transient" ? "没有收到 HTTP 响应" : "这不是供应商报的错，是系统自己判断的",
    row.requestId && `请求编号 ${row.requestId}`,
    row.detail || (row.httpStatus !== null && "（没有返回错误内容）"),
  ].filter(Boolean).join("\n");
  return (
    <li>
      <b>
        {KINDS[row.kind].label}
        {row.source === "job" && <span className={outcome.bad ? "tag bad" : "tag"}>{outcome.label}</span>}
        {row.times > 1 && <span className="tag">连续 {row.times} 次</span>}
      </b>
      <p>{row.message}</p>
      <p className="meta">
        <time dateTime={new Date(row.createdAt).toISOString()}>{row.times > 1 ? `${exact(row.since)} 到 ${exact(row.createdAt)}` : exact(row.createdAt)}</time>
        {"，"}{who}，{row.modelLabel ? `${row.modelLabel}（${row.providerName}）` : row.providerName}
      </p>
      <details>
        <summary>供应商返回的原文和处理办法</summary>
        <pre>{reply}</pre>
        <p>{KINDS[row.kind].advice}</p>
      </details>
    </li>
  );
}
