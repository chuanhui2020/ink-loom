import { useEffect, useState } from "react";
import { useMutation, useQuery } from "@tanstack/react-query";
import { DEFAULT_TEMPLATES, PLACEHOLDERS } from "../../shared/templates";
import { type Action, ACTION_LABELS, type AuthorSettings, type Effort, HELPER_ACTIONS, type Limits, PROSE_ACTIONS, type ProseAction } from "../../shared/types";
import { api, errorText } from "../api";
import { useActionModel, useAuthorSettings, useModels } from "../ai/data";
import { EFFORT_LABELS, ModelOptions, NoModel } from "../ai/ModelPicker";
import { queryClient } from "../data";
import { Button, formatCost, NumberField, toast } from "../ui";
import { Sections, Shell, useSection } from "./Shell";

const SECTIONS = { defaults: "选模型", spending: "用量", templates: "提示词模板" } as const;

/** 作者的设置。模型由管理员提供，这里只选用哪个 */
export function Settings() {
  const section = useSection(SECTIONS);
  useEffect(() => {
    document.title = "设置 - InkLoom";
  }, []);
  return (
    <Shell>
      {/* 切换分区只是藏起来，没保存的模板草稿不会丢 */}
      <Sections title="设置" sections={SECTIONS} current={section}>
        <section hidden={section !== "defaults"}><Defaults /><ContextBudget /></section>
        <section hidden={section !== "spending"}><UsageTable /></section>
        <section hidden={section !== "templates"}><Templates /></section>
      </Sections>
    </Shell>
  );
}

function Defaults() {
  const { models, ready } = useModels();
  return (
    <>
      <div className="page-head"><h2>每种动作用哪个模型</h2></div>
      {!ready ? <p className="quiet">正在加载……</p> : models.length === 0 ? <NoModel /> : (
        <>
          <p className="hint">模型由管理员提供。写作时换过模型，这里也会跟着变。</p>
          <table className="defaults">
            <thead><tr><th scope="col">动作</th><th scope="col">模型</th><th scope="col">思考强度</th><th scope="col">温度</th></tr></thead>
            <tbody>
              <tr className="group"><th scope="rowgroup" colSpan={4}>写正文，用好一点的</th></tr>
              {PROSE_ACTIONS.map((a) => <DefaultRow key={a} action={a} />)}
            </tbody>
            <tbody>
              <tr className="group"><th scope="rowgroup" colSpan={4}>整理和检查，用便宜的就够</th></tr>
              {HELPER_ACTIONS.map((a) => <DefaultRow key={a} action={a} />)}
            </tbody>
          </table>
        </>
      )}
    </>
  );
}

function DefaultRow({ action }: { action: Action }) {
  const { model, params, models, choose } = useActionModel(action);
  if (!model) return null;
  const off = params.thinking === false;
  const level = off ? "off" : (params.effort ?? "");
  return (
    <tr>
      <th scope="row">{ACTION_LABELS[action]}</th>
      <td><select aria-label={`${ACTION_LABELS[action]}用的模型`} value={model.id} onChange={(e) => choose(e.target.value)}><ModelOptions models={models} /></select></td>
      <td>
        {model.caps.thinking === "none" ? <span className="quiet">不思考</span> : (
          <select
            aria-label={`${ACTION_LABELS[action]}的思考强度`}
            value={level}
            onChange={(e) => {
              const { effort: _effort, thinking: _thinking, ...rest } = params;
              const v = e.target.value;
              choose(model.id, { ...rest, ...(v === "off" ? { thinking: false } : v ? { effort: v as Effort } : {}) });
            }}
          >
            <option value="">默认</option>
            {model.caps.thinking === "optional" && <option value="off">关闭</option>}
            {model.caps.efforts.map((v) => <option key={v} value={v}>{EFFORT_LABELS[v]}</option>)}
          </select>
        )}
      </td>
      <td>
        {model.caps.sampling ? (
          <input
            type="number" min={0} max={2} step={0.1} placeholder="默认" aria-label={`${ACTION_LABELS[action]}的温度`}
            key={`${model.id}:${params.temperature}`} defaultValue={params.temperature ?? ""}
            onBlur={(e) => {
              const raw = e.target.value;
              const temperature = raw === "" ? undefined : Math.min(2, Math.max(0, Number(raw)));
              if (temperature !== params.temperature) choose(model.id, { ...params, temperature });
            }}
          />
        ) : <span className="quiet">不支持</span>}
      </td>
    </tr>
  );
}

function useSaveSettings() {
  return useMutation({
    scope: { id: "author-settings" },
    mutationFn: (patch: Partial<AuthorSettings>) => api<AuthorSettings>("PATCH", "/author-settings", patch),
    onSuccess: (result) => {
      queryClient.setQueryData(["author-settings"], result);
      void queryClient.invalidateQueries({ queryKey: ["context"] });
    },
    onError: (error) => {
      toast(errorText(error), { tone: "error" });
      void queryClient.invalidateQueries({ queryKey: ["author-settings"] });
    },
  });
}

function ContextBudget() {
  const settings = useAuthorSettings();
  const update = useSaveSettings();
  if (!settings.data) return null;
  const save = (patch: Partial<AuthorSettings>) => update.mutate(patch, { onSuccess: () => toast("已保存") });
  return (
    <section className="after">
      <div className="page-head"><h2>带多少前情和设定</h2></div>
      <NumberField label="每次最多带多少（token）" hint="带得越多，花费越高。1 万 token 大约 7 千多字。实际还受模型上限约束。" value={settings.data.contextBudget} min={4000} max={1_000_000} step={1000} onSave={(n) => save({ contextBudget: Math.round(n) })} />
      <NumberField label="最近带几章原文" hint="可选 1 到 10 章，默认 3 章。预算不够时，较早的章先换回摘要。" value={settings.data.recentChapters} min={1} max={10} step={1} onSave={(n) => save({ recentChapters: Math.round(n) })} />
    </section>
  );
}

/** 每个动作的模板里不能少的占位符，少了模型就看不到要处理的内容 */
const REQUIRED: Record<ProseAction, string> = { chapter: "要点", continue: "前文", rewrite: "选中", polish: "选中", expand: "选中", condense: "选中" };

function Templates() {
  const settings = useAuthorSettings();
  const [action, setAction] = useState<ProseAction>("chapter");
  const [drafts, setDrafts] = useState<Partial<Record<ProseAction, string>>>({});
  const update = useSaveSettings();
  const busy = update.isPending;
  if (!settings.data) return null;
  const saved = settings.data.templates;
  const value = drafts[action] ?? (saved[action] || DEFAULT_TEMPLATES[action]);
  const changed = value !== (saved[action] || DEFAULT_TEMPLATES[action]);
  const missing = !value.includes(`{{${REQUIRED[action]}}}`);
  const save = (text: string) => {
    const reset = text === DEFAULT_TEMPLATES[action];
    update.mutate({ templates: { [action]: reset ? "" : text } }, {
      onSuccess: () => {
        setDrafts((current) => current[action] === drafts[action] ? { ...current, [action]: undefined } : current);
        toast(reset ? "已改回默认模板" : "模板已保存");
      },
    });
  };
  return (
    <>
        <div className="page-head"><h2>提示词模板</h2></div>
        <p className="hint">这是高级设置，默认模板已经够用。改之前先在写作页的“发送内容”里看看现在发的是什么。双花括号里的字会换成实际内容，内容是空的那一行不会发送。</p>
        <div className="tabbar" role="tablist">
          {PROSE_ACTIONS.map((a) => <button key={a} type="button" role="tab" aria-selected={a === action} onClick={() => setAction(a)}>{ACTION_LABELS[a]}{saved[a] ? "（已改）" : ""}</button>)}
        </div>
        <textarea className="template" aria-label={`${ACTION_LABELS[action]}的模板`} rows={14} maxLength={8000} spellCheck={false} value={value} onChange={(e) => setDrafts({ ...drafts, [action]: e.target.value })} />
        <p className="hint">可以用的占位符：{PLACEHOLDERS.map((p) => `{{${p}}}`).join(" ")}</p>
        {missing && <p className="field-error" role="alert">不能少了 {`{{${REQUIRED[action]}}}`}，否则模型看不到要处理的内容。</p>}
        <div className="dialog-actions">
          <Button disabled={busy || (!saved[action] && !changed)} onClick={() => void save(DEFAULT_TEMPLATES[action])}>恢复默认</Button>
          <Button kind="primary" busy={busy} disabled={!changed || missing} onClick={() => void save(value)}>保存模板</Button>
        </div>
    </>
  );
}

type UsageRow = { date: string; modelLabel: string; jobs: number; inputTokens: number; outputTokens: number; costMicros: number };
function UsageTable() {
  const usage = useQuery({ queryKey: ["usage"], queryFn: () => api<{ today: string; limits: Limits; rows: UsageRow[] }>("GET", "/usage"), staleTime: 10_000 });
  const rows = usage.data?.rows ?? [];
  const sum = (list: UsageRow[]) => list.reduce((n, r) => n + r.costMicros, 0);
  const n = (v: number) => v.toLocaleString("zh-CN");
  const today = sum(rows.filter((r) => r.date === usage.data?.today));
  return (
    <>
      {usage.data && (
        <>
          <div className="page-head"><h2>今天</h2></div>
          <p>已花 {formatCost(today)}，每天最多 {formatCost(usage.data.limits.dailyCostLimitMicros)}，北京时间早上 8 点重新计算。</p>
          <p className="hint">最多同时写 {usage.data.limits.maxConcurrentJobs} 份。这两个上限由管理员定，不够用可以请管理员调高。</p>
        </>
      )}
      <div className="page-head"><h2>最近 30 天</h2></div>
      {rows.length === 0 ? <p className="quiet">{usage.isPending ? "正在加载……" : usage.error ? errorText(usage.error) : "还没有用量。生成过内容以后，这里按天列出花费。"}</p> : <>
      <p>合计 {formatCost(sum(rows))}，按模型价格估算。</p>
      <div className="scroll-x">
        <table className="usage">
          <thead><tr><th scope="col">日期</th><th scope="col">模型</th><th scope="col">次数</th><th scope="col">输入 token</th><th scope="col">输出 token</th><th scope="col">花费</th></tr></thead>
          <tbody>
            {rows.map((r) => (
              <tr key={`${r.date}${r.modelLabel}`}><td>{r.date}</td><td>{r.modelLabel}</td><td>{n(r.jobs)}</td><td>{n(r.inputTokens)}</td><td>{n(r.outputTokens)}</td><td>{formatCost(r.costMicros)}</td></tr>
            ))}
          </tbody>
        </table>
      </div>
      </>}
    </>
  );
}
