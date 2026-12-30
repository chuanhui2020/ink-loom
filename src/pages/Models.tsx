import { type FormEvent, useEffect, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { DEFAULT_CAPS, DEFAULT_PRICE, type ModelPreset, PROVIDER_PRESETS, type ProviderPreset, relayBaseUrl } from "../../shared/presets";
import { EFFORTS, type Limits, type Model, type ProbeResult, type Provider, type Region } from "../../shared/types";
import { api, errorText } from "../api";
import { EFFORT_LABELS } from "../ai/ModelPicker";
import { queryClient } from "../data";
import { Button, Dialog, Field, Menu, NumberField, toast } from "../ui";
import { Shell } from "./Shell";

const REGIONS: { value: Region; label: string }[] = [
  { value: "us", label: "美国（Claude、GPT 选这个）" },
  { value: "eu", label: "欧盟" },
  { value: "apac", label: "亚太（国内厂商选这个）" },
  { value: "auto", label: "不指定" },
];
const NAME_HINT = "有几家供应商时，作者按这个名字分辨";
const refresh = () => queryClient.invalidateQueries({ queryKey: ["admin", "providers"] });

/** 管理员在这里接入模型，所有作者共用。作者那边只有选用，没有配置 */
export function Models() {
  const providers = useQuery({ queryKey: ["admin", "providers"], queryFn: () => api<Provider[]>("GET", "/admin/providers") });
  const [adding, setAdding] = useState(false);
  useEffect(() => {
    document.title = "模型 - InkLoom";
  }, []);
  return (
    <Shell>
      <div className="page-head">
        <h1>模型</h1>
        <p className="quiet">所有作者共用</p>
        <span className="spacer" />
        {!!providers.data?.length && <Button kind="primary" onClick={() => setAdding(true)}>添加供应商</Button>}
      </div>
      {providers.isPending && <p className="quiet">正在加载……</p>}
      {providers.error && <p className="field-error">{errorText(providers.error)} <button type="button" className="link" onClick={() => void providers.refetch()}>重试</button></p>}
      {providers.data?.length === 0 && (
        <div className="empty">
          <p>还没有模型，作者现在用不了 AI 写作。接入一家供应商，它的模型就会出现在每位作者的选择里。费用由厂商向你收取，Key 加密保存，页面上只显示末四位。</p>
          <Button kind="primary" onClick={() => setAdding(true)}>添加第一家供应商</Button>
        </div>
      )}
      {providers.data?.map((p) => <ProviderCard key={p.id} provider={p} />)}
      <LimitsForm />
      {adding && <AddProvider onClose={() => setAdding(false)} />}
    </Shell>
  );
}

function LimitsForm() {
  const limits = useQuery({ queryKey: ["admin", "limits"], queryFn: () => api<Limits>("GET", "/admin/limits") });
  if (!limits.data) return limits.error ? <p className="field-error">{errorText(limits.error)}</p> : null;
  const save = async (patch: Partial<Limits>) => {
    try {
      queryClient.setQueryData(["admin", "limits"], await api<Limits>("PATCH", "/admin/limits", patch));
      toast("已保存，对所有作者生效");
    } catch (error) {
      toast(errorText(error), { tone: "error" });
      void limits.refetch();
    }
  };
  return (
    <section className="after">
      <div className="page-head"><h2>每位作者的用量上限</h2></div>
      <div className="grid3">
        <NumberField label="每天最多花多少（美元）" hint="每位作者单独计算。到了就不能再发起新任务，北京时间早上 8 点重置" value={limits.data.dailyCostLimitMicros / 1_000_000} min={0} max={1000} step={1} onSave={(n) => save({ dailyCostLimitMicros: Math.round(n * 1_000_000) })} />
        <NumberField label="最多同时写几份" hint="同一位作者在所有作品里同时进行的生成任务" value={limits.data.maxConcurrentJobs} min={1} max={10} step={1} onSave={(n) => save({ maxConcurrentJobs: Math.round(n) })} />
      </div>
    </section>
  );
}

function ProviderCard({ provider }: { provider: Provider }) {
  const [dialog, setDialog] = useState<"edit" | "add" | Model | null>(null);
  const remove = async () => {
    if (!confirm(`删除“${provider.name}”和它的 ${provider.models.length} 个模型？\n所有作者都不能再选它们，已经生成的文字不受影响。`)) return;
    await api("DELETE", `/admin/providers/${provider.id}`).catch((e) => toast(errorText(e), { tone: "error" }));
    void refresh();
  };
  return (
    <div className="provider">
      <header>
        <h2>{provider.name}</h2>
        <span className="quiet">Key {provider.keyHint}</span>
        <span className="spacer" />
        <Button onClick={() => setDialog("add")}>添加模型</Button>
        <Menu label={`${provider.name}的操作`} items={[{ label: "修改地址或 Key", onSelect: () => setDialog("edit") }, { label: "删除这家供应商", danger: true, onSelect: () => void remove() }]} />
      </header>
      {provider.models.length === 0 && <p className="hint">还没有模型，作者选不到这一家。点“添加模型”。</p>}
      <ul>{provider.models.map((m) => <ModelRow key={m.id} model={m} onEdit={() => setDialog(m)} />)}</ul>
      {dialog === "edit" && <EditProvider provider={provider} onClose={() => setDialog(null)} />}
      {dialog === "add" && <ModelDialog provider={provider} model={null} onClose={() => setDialog(null)} />}
      {dialog !== null && typeof dialog === "object" && <ModelDialog provider={provider} model={dialog} onClose={() => setDialog(null)} />}
    </div>
  );
}

const COUNTRY = new Intl.DisplayNames("zh-CN", { type: "region" });
function ModelRow({ model, onEdit }: { model: Model; onEdit: () => void }) {
  const [test, setTest] = useState<{ busy?: boolean; ok?: boolean; message?: string }>({});
  const run = async () => {
    setTest({ busy: true });
    try {
      const res = await api<ProbeResult>("POST", `/admin/models/${model.id}/test`);
      if (res.ok) setTest({ ok: true, message: `能用，${(res.ms / 1000).toFixed(1)} 秒有回应` });
      else setTest({ ok: false, message: res.origin && res.message.includes("运行地区") ? `${res.message}。这次厂商看到的来源是${COUNTRY.of(res.origin.country)}，任务跑在 ${res.origin.colo} 机房` : res.message });
    } catch (error) {
      setTest({ ok: false, message: errorText(error) });
    }
  };
  const remove = async () => {
    if (!confirm(`删除模型“${model.label}”？\n所有作者都不能再选它，已经生成的文字不受影响。`)) return;
    await api("DELETE", `/admin/models/${model.id}`).catch((e) => toast(errorText(e), { tone: "error" }));
    void refresh();
  };
  const free = model.price.input === 0 && model.price.output === 0;
  return (
    <li>
      <div className="who">
        <b>{model.label}</b>
        <span className="quiet">{model.modelName}</span>
        {test.message && <span role="status" className={test.ok ? "ok" : "field-error"}>{test.message}</span>}
      </div>
      <span className={free ? "price missing" : "price"}>{free ? "没填价格，算不出花费" : `每百万 token：输入 $${model.price.input}，输出 $${model.price.output}`}</span>
      <Button busy={test.busy} onClick={() => void run()}>{test.busy ? "测试中" : "测试"}</Button>
      <Menu label={`${model.label}的操作`} items={[{ label: "修改参数和价格", onSelect: onEdit }, { label: "删除", danger: true, onSelect: () => void remove() }]} />
    </li>
  );
}

const pickPreset = (m: ModelPreset) => ({ modelName: m.modelName, label: m.label, caps: m.caps, price: m.price });

function AddProvider({ onClose }: { onClose: () => void }) {
  const [preset, setPreset] = useState<ProviderPreset | null>(null);
  return (
    <Dialog title={preset ? `接入 ${preset.name}` : "选一家供应商"} onClose={onClose}>
      {preset ? <ProviderForm preset={preset} onBack={() => setPreset(null)} onClose={onClose} /> : (
        <ul className="preset-list">
          {PROVIDER_PRESETS.map((p) => (
            <li key={p.id}>
              <button type="button" onClick={() => setPreset(p)}>
                <b>{p.name}</b>
                <span>{p.id === "sub2api" ? "填一个地址和一个 Key，接入 GPT-6.3 Astra" : p.models.length ? p.models.map((m) => m.label).join("、") : "接入后选择或填写模型名"}</span>
              </button>
            </li>
          ))}
        </ul>
      )}
    </Dialog>
  );
}

function ProviderForm({ preset, onBack, onClose }: { preset: ProviderPreset; onBack: () => void; onClose: () => void }) {
  const [chosen, setChosen] = useState(() => new Set(preset.models.map((m) => m.modelName)));
  const [protocol, setProtocol] = useState(preset.protocol);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const custom = preset.id === "custom";
  const relay = preset.id === "sub2api";
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/admin/providers", { name: form.name, protocol, baseUrl: relay ? relayBaseUrl(form.baseUrl!) : form.baseUrl, region: form.region, apiKey: form.apiKey, models: preset.models.filter((m) => chosen.has(m.modelName)).map(pickPreset) });
      await refresh();
      toast(chosen.size ? "已接入，作者现在就能选用。点“测试”确认能用" : "已接入。接着添加要给作者用的模型");
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <form onSubmit={submit} autoComplete="off">
      {relay && (
        <Field label="地址" hint="填 sub2api 的网址就行，后面带不带 /v1 都可以">
          {(id) => <input id={id} name="baseUrl" inputMode="url" required autoFocus maxLength={300} spellCheck={false} autoCapitalize="none" placeholder="https://api.example.com" />}
        </Field>
      )}
      <Field label="API Key" hint={`${preset.keyHelp}。加密保存，只在生成时使用`}>
        {(id) => <input id={id} name="apiKey" type="password" required autoFocus={!relay} autoComplete="off" spellCheck={false} />}
      </Field>
      {relay && <p className="hint gap">接入的模型是 {preset.models[0]!.label}。花费按 OpenAI 官方价估算，实际扣多少以 sub2api 后台为准。</p>}
      {!relay && preset.models.length > 0 && (
        <fieldset className="choices">
          <legend>给作者用的模型</legend>
          {preset.models.map((m) => (
            <label key={m.modelName}>
              <input
                type="checkbox"
                checked={chosen.has(m.modelName)}
                onChange={(e) => setChosen((old) => new Set(e.target.checked ? [...old, m.modelName] : [...old].filter((x) => x !== m.modelName)))}
              />
              {m.label}<span className="hint">{m.note}</span>
            </label>
          ))}
        </fieldset>
      )}
      <details open={custom || (!relay && !preset.baseUrl)}>
        <summary>{relay ? "显示名和运行地区" : "接口地址和运行地区"}</summary>
        <Field label="显示名" hint={NAME_HINT}>{(id) => <input id={id} name="name" required maxLength={60} defaultValue={custom ? "" : relay ? "sub2api" : preset.name.replace(/（.*）/, "")} />}</Field>
        {custom && (
          <Field label="接口协议">
            {(id) => (
              <select id={id} value={protocol} onChange={(e) => setProtocol(e.target.value as Provider["protocol"])}>
                <option value="openai">OpenAI 兼容</option>
                <option value="anthropic">Anthropic 兼容</option>
              </select>
            )}
          </Field>
        )}
        {!relay && <Field label="接口地址">{(id) => <input id={id} name="baseUrl" required placeholder="https://…/v1" defaultValue={preset.baseUrl} />}</Field>}
        <RegionField value={preset.region} />
      </details>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        <Button onClick={onBack}>换一家</Button>
        <span className="spacer" />
        <Button type="submit" kind="primary" busy={busy}>接入</Button>
      </div>
    </form>
  );
}

const RegionField = ({ value }: { value: Region }) => (
  <Field label="任务在哪个地区运行" hint="有些厂商会拒绝来自某些地区的请求。厂商也可能按你自己所在的地区判断，那个不受这里影响">
    {(id) => <select id={id} name="region" defaultValue={value}>{REGIONS.map((r) => <option key={r.value} value={r.value}>{r.label}</option>)}</select>}
  </Field>
);

function EditProvider({ provider, onClose }: { provider: Provider; onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const { apiKey, ...rest } = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    try {
      await api("PATCH", `/admin/providers/${provider.id}`, { ...rest, ...(apiKey ? { apiKey } : {}) });
      await refresh();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title={`修改 ${provider.name}`} onClose={onClose}>
      <form onSubmit={submit} autoComplete="off">
        <Field label="显示名" hint={NAME_HINT}>{(id) => <input id={id} name="name" required maxLength={60} defaultValue={provider.name} />}</Field>
        <Field label="API Key" hint={`现在用的是 ${provider.keyHint}，不换就留空`}>{(id) => <input id={id} name="apiKey" type="password" autoComplete="off" spellCheck={false} />}</Field>
        <Field label="接口地址">{(id) => <input id={id} name="baseUrl" required defaultValue={provider.baseUrl} />}</Field>
        <RegionField value={provider.region} />
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" kind="primary" busy={busy}>保存</Button>
        </div>
      </form>
    </Dialog>
  );
}

type Discovered = { modelName: string; label: string; contextWindow?: number; maxInput?: number; maxOutput?: number; input?: number; output?: number };

function ModelDialog({ provider, model, onClose }: { provider: Provider; model: Model | null; onClose: () => void }) {
  const known = PROVIDER_PRESETS.flatMap((p) => p.models);
  const [form, setForm] = useState(() => model ?? { modelName: "", label: "", caps: DEFAULT_CAPS, price: DEFAULT_PRICE });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const list = useQuery({ queryKey: ["discover", provider.id], queryFn: () => api<Discovered[]>("GET", `/admin/providers/${provider.id}/discover`), enabled: !model, retry: false, staleTime: 300_000 });

  /** 认识的模型直接带出参数，供应商给了参数就用它的 */
  const choose = (modelName: string) => {
    const preset = known.find((m) => m.modelName === modelName || modelName.endsWith(`/${m.modelName}`));
    const found = list.data?.find((m) => m.modelName === modelName);
    setForm({
      modelName,
      label: preset?.label ?? found?.label ?? modelName,
      caps: {
        ...(preset?.caps ?? DEFAULT_CAPS),
        ...(found?.contextWindow ? { contextWindow: found.contextWindow } : {}),
        ...(found?.maxInput ? { maxInput: found.maxInput } : {}),
        ...(found?.maxOutput ? { maxOutput: found.maxOutput } : {}),
      },
      price: preset?.price ?? { ...DEFAULT_PRICE, input: found?.input ?? 0, output: found?.output ?? 0, cacheRead: found?.input ?? 0, cacheWrite: found?.input ?? 0 },
    });
  };
  const caps = (patch: Partial<Model["caps"]>) => setForm({ ...form, caps: { ...form.caps, ...patch } });
  const price = (key: "input" | "output" | "cacheRead" | "cacheWrite", value: string) => setForm({ ...form, price: { ...form.price, [key]: Number(value) || 0 } });

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const body = { modelName: form.modelName, label: form.label, caps: form.caps, price: form.price };
    setBusy(true);
    try {
      await (model ? api("PUT", `/admin/models/${model.id}`, body) : api("POST", `/admin/providers/${provider.id}/models`, body));
      await refresh();
      onClose();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title={model ? `修改 ${model.label}` : `给${provider.name}添加模型`} onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="模型名" hint={model ? undefined : list.isFetching ? "正在向供应商要模型列表……" : list.data ? `有 ${list.data.length} 个可选，输入几个字母筛选` : list.error ? `没拿到模型列表，照厂商文档里的名字填就行` : undefined}>
          {(id) => (
            <>
              <input id={id} list={`${id}-list`} required maxLength={200} autoFocus={!model} spellCheck={false} value={form.modelName} onChange={(e) => (model ? setForm({ ...form, modelName: e.target.value }) : choose(e.target.value))} />
              <datalist id={`${id}-list`}>{list.data?.map((m) => <option key={m.modelName} value={m.modelName}>{m.label}</option>)}</datalist>
            </>
          )}
        </Field>
        <Field label="显示名" hint="作者选模型时看到的就是它">{(id) => <input id={id} required maxLength={80} value={form.label} onChange={(e) => setForm({ ...form, label: e.target.value })} />}</Field>
        <fieldset className="grid2">
          <legend>价格（美元，每百万 token）</legend>
          {([["input", "输入"], ["output", "输出"], ["cacheRead", "缓存读取"], ["cacheWrite", "缓存写入"]] as const).map(([key, label]) => (
            <Field key={key} label={label}>{(id) => <input id={id} type="number" min={0} step="any" value={form.price[key]} onChange={(e) => price(key, e.target.value)} />}</Field>
          ))}
        </fieldset>
        {form.price.long && <p className="hint">输入超过 {form.price.long.above.toLocaleString("zh-CN")} token 时按厂商的长输入价格另算。</p>}
        <details>
          <summary>模型参数</summary>
          <fieldset className="grid2">
            <Field label="上下文窗口（token）">{(id) => <input id={id} type="number" min={4000} value={form.caps.contextWindow} onChange={(e) => caps({ contextWindow: Number(e.target.value) })} />}</Field>
            <Field label="单次最多输出（token）">{(id) => <input id={id} type="number" min={500} value={form.caps.maxOutput} onChange={(e) => caps({ maxOutput: Number(e.target.value) })} />}</Field>
            <Field label="输入上限（token，可选）" hint="留空时按窗口和预留输出计算">
              {(id) => <input id={id} type="number" min={1} max={20_000_000} value={form.caps.maxInput ?? ""} onChange={(e) => caps({ maxInput: e.target.value ? Number(e.target.value) : undefined })} />}
            </Field>
          </fieldset>
          <Field label="思考">
            {(id) => (
              <select id={id} value={form.caps.thinking} onChange={(e) => caps({ thinking: e.target.value as Model["caps"]["thinking"] })}>
                <option value="none">不会思考</option>
                <option value="optional">可以开关</option>
                <option value="always">一直开着</option>
              </select>
            )}
          </Field>
          <fieldset className="choices inline">
            <legend>支持的思考强度</legend>
            {EFFORTS.map((v) => (
              <label key={v}>
                <input type="checkbox" checked={form.caps.efforts.includes(v)} onChange={(e) => caps({ efforts: EFFORTS.filter((x) => (x === v ? e.target.checked : form.caps.efforts.includes(x))) })} />
                {EFFORT_LABELS[v]}
              </label>
            ))}
          </fieldset>
          <label className="check"><input type="checkbox" checked={form.caps.sampling} onChange={(e) => caps({ sampling: e.target.checked })} />可以调温度。新的 Claude 和 GPT 不支持，勾上会报错</label>
        </details>
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" kind="primary" busy={busy}>保存</Button>
        </div>
      </form>
    </Dialog>
  );
}
