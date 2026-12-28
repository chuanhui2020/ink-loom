import type { Editor } from "@tiptap/core";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useState } from "react";
import type { ContextItem, ContextItemKind, ContextPreview, GenerateInput } from "../../../shared/types";
import { errorText } from "../../api";
import { askModel, useActionModel } from "../../ai/data";
import type { Picks } from "../../ai/actions";
import { NoModel } from "../../ai/ModelPicker";
import { around } from "../../ai/placement";
import { formatCost, IconButton } from "../../ui";

const GROUPS: { kinds: ContextItemKind[]; label: string }[] = [
  { kinds: ["template"], label: "写作要求" },
  { kinds: ["bible"], label: "设定" },
  { kinds: ["outline", "summary", "previous"], label: "大纲和前情" },
  { kinds: ["brief", "written"], label: "这一次的请求" },
];
const REASON = { excluded: "你去掉的", budget: "放不下", unmatched: "没提到" };
const compact = (n: number) => (n >= 10_000 ? `${(n / 10_000).toFixed(1)} 万` : n.toLocaleString("zh-CN"));

/** 本次发送内容。和真正发出去的由同一段代码生成 */
export function ContextTab({ editor, chapterId, stamp, picks, setPicks, flush }: {
  editor: Editor; chapterId: string; /** 生成单变了就重新算 */ stamp: string; picks: Picks; setPicks: (picks: Picks) => void; flush: () => Promise<boolean>;
}) {
  const [action, setAction] = useState<"chapter" | "continue">("chapter");
  const [cursor, setCursor] = useState(0);
  const { model, params, ready } = useActionModel(action);
  useEffect(() => {
    if (action !== "continue") return;
    let timer: ReturnType<typeof setTimeout>;
    const later = () => {
      clearTimeout(timer);
      timer = setTimeout(() => setCursor((n) => n + 1), 1200);
    };
    editor.on("transaction", later);
    return () => {
      clearTimeout(timer);
      editor.off("transaction", later);
    };
  }, [editor, action]);

  const preview = useQuery({
    queryKey: ["context", chapterId, action, stamp, cursor, picks, model?.id, params],
    enabled: !!model,
    queryFn: async () => {
      await flush();
      const at = editor.state.selection.from;
      const input: GenerateInput = { action, modelId: model!.id, params, ...picks, ...(action === "continue" ? { ...around(editor.state.doc, at, at), selection: undefined, words: 600 } : {}) };
      return askModel<ContextPreview>(`/chapters/${chapterId}/context`, input);
    },
    placeholderData: (old) => old,
    staleTime: 0,
  });
  if (ready && !model) return <div className="tab-body"><NoModel /></div>;
  const data = preview.data;
  const toggle = (list: "pins" | "excludes", key: string) => {
    const on = picks[list].includes(key);
    const other = list === "pins" ? "excludes" : "pins";
    setPicks({ ...picks, [list]: on ? picks[list].filter((k) => k !== key) : [...picks[list], key], [other]: picks[other].filter((k) => k !== key) });
  };
  return (
    <div className="tab-body context">
      <div className="row">
        <select aria-label="看哪个动作的发送内容" value={action} onChange={(e) => setAction(e.target.value as typeof action)}>
          <option value="chapter">生成整章时</option>
          <option value="continue">从光标处续写时</option>
        </select>
        <span className="quiet">发给 {model?.label}</span>
      </div>
      {preview.error && <p className="field-error">{errorText(preview.error)}</p>}
      {data && (
        <>
          <p className="numbers">
            约 {compact(data.inputTokens)} token
            {data.estimatedCostMicros > 0 && <>，预计花费 {formatCost(data.estimatedCostMicros)} 起</>}
          </p>
          <p className="hint">最多带 {compact(data.budgetTokens)} token，可以在“设置”里改。思考会另外产生花费。</p>
          {GROUPS.map(({ kinds, label }) => {
            const items = data.items.filter((i) => kinds.includes(i.kind)).sort((a, b) => Number(b.included) - Number(a.included));
            return items.length > 0 && (
              <section key={label} className="entries">
                <header><h3>{label}</h3></header>
                {items.map((item) => <Item key={item.key} item={item} picks={picks} toggle={toggle} />)}
              </section>
            );
          })}
        </>
      )}
      {preview.isPending && !!model && <p className="quiet">正在整理……</p>}
    </div>
  );
}

function Item({ item, picks, toggle }: { item: ContextItem; picks: Picks; toggle: (list: "pins" | "excludes", key: string) => void }) {
  const excluded = picks.excludes.includes(item.key);
  return (
    <details className={item.included ? "item" : "item off"}>
      <summary>
        <span className="name">{item.title}</span>
        <span className="tokens">{item.included ? compact(item.tokens) : REASON[item.reason ?? "unmatched"]}</span>
        {item.optional && (
          <span className="tools" onClick={(e) => e.preventDefault()}>
            <IconButton icon="pin" label={`钉住${item.title}，一定带上`} pressed={item.pinned} onClick={() => toggle("pins", item.key)} />
            <IconButton icon={excluded ? "plus" : "close"} label={excluded ? `重新带上${item.title}` : `这次不带${item.title}`} onClick={() => toggle("excludes", item.key)} />
          </span>
        )}
      </summary>
      <pre>{item.text}</pre>
    </details>
  );
}
