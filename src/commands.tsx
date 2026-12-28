import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Dialog } from "./ui";

export type Command = { id: string; label: string; group: string; keys?: string; run: () => void };

/** 各个界面把自己能做的事登记到这里，命令面板统一列出 */
const sources = new Map<symbol, Command[]>();
let snapshot: Command[] = [];
const listeners = new Set<() => void>();
const publish = () => {
  snapshot = [...sources.values()].flat();
  for (const fn of listeners) fn();
};

export function useCommands(commands: Command[]) {
  const id = useRef(Symbol());
  const latest = useRef(commands);
  latest.current = commands;
  const signature = commands.map((c) => c.id + c.label).join("|");
  useEffect(() => {
    const key = id.current;
    sources.set(key, latest.current.map((c, i) => ({ ...c, run: () => latest.current[i]?.run() })));
    publish();
    return () => {
      sources.delete(key);
      publish();
    };
  }, [signature]);
}

const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";

/** Ctrl+K 打开。输入几个字找章节或操作 */
export function Palette({ onClose }: { onClose: () => void }) {
  const all = useSyncExternalStore((fn) => (listeners.add(fn), () => void listeners.delete(fn)), () => snapshot);
  const [query, setQuery] = useState("");
  const [at, setAt] = useState(0);
  const list = useRef<HTMLUListElement>(null);
  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  const shown = useMemo(() => all.filter((c) => words.every((w) => c.label.toLowerCase().includes(w))).slice(0, 60), [all, query]);
  useEffect(() => {
    list.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: "nearest" });
  }, [at, shown]);
  const run = (command: Command | undefined) => {
    if (!command) return;
    onClose();
    // 等对话框关掉、焦点回到原处再执行
    setTimeout(command.run);
  };
  return (
    <Dialog title="跳转或操作" onClose={onClose}>
      <div className="palette">
        <input
          role="combobox" aria-expanded="true" aria-controls="palette-list" aria-activedescendant={shown[at] ? `cmd-${at}` : undefined}
          aria-label="输入章节名或操作" placeholder="输入章节名或操作" autoFocus value={query}
          onChange={(e) => { setQuery(e.target.value); setAt(0); }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return;
            if (e.key === "ArrowDown" || e.key === "ArrowUp") {
              e.preventDefault();
              if (shown.length) setAt((at + (e.key === "ArrowDown" ? 1 : -1) + shown.length) % shown.length);
            } else if (e.key === "Enter") {
              e.preventDefault();
              run(shown[at]);
            }
          }}
        />
        <ul id="palette-list" role="listbox" ref={list}>
          {shown.map((c, i) => (
            <li key={c.id} id={`cmd-${i}`} role="option" aria-selected={i === at} onPointerMove={() => setAt(i)} onClick={() => run(c)}>
              <span>{c.label}</span>
              {c.keys ? <kbd>{c.keys.replace("Mod", mod)}</kbd> : <small>{c.group}</small>}
            </li>
          ))}
        </ul>
        {shown.length === 0 && <p className="hint">没有找到“{query}”。</p>}
      </div>
    </Dialog>
  );
}

/** 全局快捷键。输入法拼写时不触发 */
export function useShortcut(key: string, run: () => void) {
  const latest = useRef(run);
  latest.current = run;
  useEffect(() => {
    const down = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.isComposing || e.key.toLowerCase() !== key) return;
      e.preventDefault();
      // 对话框开着时不响应
      if (!document.querySelector("dialog[open]")) latest.current();
    };
    document.addEventListener("keydown", down);
    return () => document.removeEventListener("keydown", down);
  }, [key]);
}
