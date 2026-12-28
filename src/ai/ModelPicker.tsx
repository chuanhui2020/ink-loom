import type { Action, Effort, ModelOption } from "../../shared/types";
import { errorText } from "../api";
import { Button } from "../ui";
import { useActionModel, useModelList } from "./data";

export const EFFORT_LABELS: Record<Effort, string> = { low: "低", medium: "中", high: "高", xhigh: "很高", max: "最高" };

export function ModelOptions({ models }: { models: ModelOption[] }) {
  const groups = [...new Set(models.map((m) => m.providerName))];
  if (groups.length === 1) return models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>);
  return groups.map((name) => (
    <optgroup key={name} label={name}>
      {models.filter((m) => m.providerName === name).map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
    </optgroup>
  ));
}

/** 放在生成按钮旁边的模型选择。换了就成为这个动作以后的默认 */
export function ModelPicker({ action, effort = false }: { action: Action; effort?: boolean }) {
  const { model, params, models, choose } = useActionModel(action);
  if (!model) return null;
  return (
    <span className="model-picker">
      <select aria-label="用哪个模型" value={model.id} onChange={(e) => choose(e.target.value)}>
        <ModelOptions models={models} />
      </select>
      {effort && model.caps.efforts.length > 0 && (
        <select
          aria-label="思考强度"
          title="思考强度。越高写得越慢、花费越多"
          value={params.effort ?? ""}
          onChange={(e) => choose(model.id, { ...params, effort: (e.target.value || undefined) as Effort | undefined })}
        >
          <option value="">思考：默认</option>
          {model.caps.efforts.map((v) => <option key={v} value={v}>思考：{EFFORT_LABELS[v]}</option>)}
        </select>
      )}
    </span>
  );
}

/** 作者自己配不了模型，只能等管理员提供 */
export function NoModel() {
  const { error, isFetching, refetch } = useModelList();
  return (
    <div className="empty small">
      <p>{error ? `没能读到模型列表：${errorText(error)}` : "管理员还没有提供模型，暂时不能用 AI 写作。请联系管理员添加，添加后这里就能选。"}</p>
      <Button busy={isFetching} onClick={() => void refetch()}>{error ? "重试" : "重新检查"}</Button>
    </div>
  );
}
