import { type FormEvent, useState } from "react";
import type { BibleEntry, BibleKind } from "../../../shared/types";
import { api, errorText } from "../../api";
import { queryClient } from "../../data";
import { Button, Field, Icon, toast } from "../../ui";
import { unsaved } from "../../unsaved";

const KINDS: { kind: BibleKind; label: string; hint: string }[] = [
  { kind: "character", label: "人物", hint: "身份、性格、说话的样子、和别人的关系、现在的处境" },
  { kind: "place", label: "地点", hint: "在哪、什么样子、有什么规矩" },
  { kind: "world", label: "世界观", hint: "力量体系、势力、历史、专有名词" },
];

type EntryInput = { kind: BibleKind; name: string; aliases: string; content: string; pinned: boolean };
/** 正在改的那一条，按作品存。换章节、切标签时面板会重建，没保存的字要留着 */
const editingNow = new Map<string, { target: BibleEntry | BibleKind; input?: EntryInput }>();

/** 设定集。写到名字或别名时，条目内容会自动带给模型 */
export function BibleTab({ novelId, entries }: { novelId: string; entries: BibleEntry[] }) {
  const [editing, setEditing] = useState<BibleEntry | BibleKind | null>(editingNow.get(novelId)?.target ?? null);
  const [filter, setFilter] = useState("");
  const open = (target: BibleEntry | BibleKind) => {
    editingNow.set(novelId, { target });
    setEditing(target);
  };
  const close = () => {
    editingNow.delete(novelId);
    unsaved.delete(editingNow);
    setEditing(null);
    void queryClient.invalidateQueries({ queryKey: ["bible", novelId] });
    void queryClient.invalidateQueries({ queryKey: ["story", novelId] });
    void queryClient.invalidateQueries({ queryKey: ["context"] });
  };
  if (editing) return <EntryForm novelId={novelId} entry={typeof editing === "string" ? null : editing} kind={typeof editing === "string" ? editing : editing.kind} onDone={close} />;

  const shown = entries.filter((e) => !filter.trim() || [e.name, ...e.aliases, e.content].some((t) => t.includes(filter.trim())));
  return (
    <div className="tab-body">
      <p className="hint">写到条目的名字或别名时，会自动匹配设定。钉住的条目会优先带上。</p>
      {entries.length > 8 && <input type="search" aria-label="搜索设定" placeholder="搜索设定" value={filter} onChange={(e) => setFilter(e.target.value)} />}
      {KINDS.map(({ kind, label }) => (
        <section key={kind} className="entries">
          <header>
            <h3>{label}</h3>
            <button type="button" className="link" onClick={() => open(kind)}>添加{label}</button>
          </header>
          <ul>
            {shown.filter((e) => e.kind === kind).map((e) => (
              <li key={e.id}>
                <button type="button" onClick={() => open(e)}>
                  <b>{e.name}{e.pinned && <span className="pinned" title="优先带上"><Icon name="pin" /></span>}</b>
                  <span>{e.content.trim() || "还没有内容"}</span>
                </button>
              </li>
            ))}
          </ul>
        </section>
      ))}
    </div>
  );
}

function EntryForm({ novelId, entry, kind, onDone }: { novelId: string; entry: BibleEntry | null; kind: BibleKind; onDone: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [kept] = useState(() => editingNow.get(novelId)?.input);
  const [type, setType] = useState(kept?.kind ?? kind);
  const info = KINDS.find((k) => k.kind === type)!;
  const run = async (work: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await work();
      onDone();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  };
  const read = (el: HTMLFormElement): EntryInput => {
    const form = new FormData(el);
    const text = (name: string) => String(form.get(name) ?? "");
    return { kind: text("kind") as BibleKind, name: text("name"), aliases: text("aliases"), content: text("content"), pinned: form.get("pinned") === "on" };
  };
  const keep = (e: FormEvent<HTMLFormElement>) => {
    editingNow.set(novelId, { target: entry ?? kind, input: read(e.currentTarget) });
    unsaved.add(editingNow);
  };
  const submit = (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const values = read(e.currentTarget);
    const input = { ...values, aliases: [...new Set(values.aliases.split(/[、，,\s]+/).filter(Boolean))] };
    void run(() => (entry ? api("PATCH", `/bible/${entry.id}`, input) : api("POST", `/novels/${novelId}/bible`, input)));
  };
  return (
    <form className="tab-body" onSubmit={submit} onChange={keep}>
      <Field label="类型">
        {(id) => (
          <select id={id} name="kind" value={type} onChange={(e) => setType(e.target.value as BibleKind)}>
            {KINDS.map((k) => <option key={k.kind} value={k.kind}>{k.label}</option>)}
          </select>
        )}
      </Field>
      <Field label="名称">{(id) => <input id={id} name="name" required maxLength={60} autoFocus={!kept} defaultValue={kept?.name ?? entry?.name} />}</Field>
      <Field label="别名" hint="正文里会用到的其他叫法，用顿号隔开">{(id) => <input id={id} name="aliases" placeholder="例：老陆、陆掌柜" defaultValue={kept?.aliases ?? entry?.aliases.join("、")} />}</Field>
      <Field label="内容" hint={info.hint}>{(id) => <textarea id={id} name="content" rows={12} maxLength={8000} defaultValue={kept?.content ?? entry?.content} />}</Field>
      <label className="check"><input type="checkbox" name="pinned" defaultChecked={kept?.pinned ?? entry?.pinned} />钉住，每次生成优先带上</label>
      {error && <p className="field-error" role="alert">{error}</p>}
      <div className="dialog-actions">
        {entry && (
          <Button
            kind="danger"
            disabled={busy}
            onClick={() => {
              if (confirm(`删除“${entry.name}”这条设定？`)) void run(() => api("DELETE", `/bible/${entry.id}`)).then(() => toast("已删除"));
            }}
          >
            删除
          </Button>
        )}
        <span className="spacer" />
        <Button onClick={onDone}>取消</Button>
        <Button type="submit" kind="primary" busy={busy}>保存</Button>
      </div>
    </form>
  );
}
