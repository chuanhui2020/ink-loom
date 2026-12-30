import { useEffect, useRef } from "react";
import type { BibleEntry, ChapterBrief } from "../../../shared/types";
import { Button } from "../../ui";

type Props = {
  label: string;
  form: { other?: string | ChapterBrief; resolve: (choice: "local" | "other") => Promise<void> };
  bible?: BibleEntry[];
};

function describe(brief: ChapterBrief, bible: BibleEntry[]) {
  const cast = brief.characters.map((id) => bible.find((e) => e.id === id)?.name ?? "已移除的人物");
  return [
    ...brief.points.map((point, i) => `${i + 1}. ${point}`),
    cast.length && `出场人物　${cast.join("、")}`,
    brief.ending && `章末　${brief.ending}`,
    brief.targetWords && `字数　${brief.targetWords}`,
    brief.extra && `补充要求　${brief.extra}`,
  ].filter(Boolean).join("\n");
}

export function MaterialConflict({ label, form, bible = [] }: Props) {
  const panel = useRef<HTMLElement>(null);
  useEffect(() => { panel.current?.scrollIntoView({ block: "nearest" }); }, []);
  if (form.other === undefined) return null;
  const other = typeof form.other === "string" ? form.other : describe(form.other, bible);
  const choose = (local: boolean) => {
    const question = local ? "要用当前输入覆盖另一窗口保存的内容吗？" : "要放弃当前输入，采用另一窗口保存的内容吗？";
    if (confirm(question)) void form.resolve(local ? "local" : "other");
  };
  return (
    <section ref={panel} tabIndex={-1} className="checks material-conflict" aria-label={`${label}保存冲突`}>
      <p role="alert">{label}在另一窗口改过，自动保存已暂停。可以先在输入框里合并两份内容。</p>
      <strong>另一窗口保存的内容</strong>
      <pre tabIndex={0}>{other.trim() || "（已清空）"}</pre>
      <div className="row">
        <Button onClick={() => choose(true)}>保存当前输入</Button>
        <Button onClick={() => choose(false)}>采用另一份</Button>
      </div>
    </section>
  );
}
