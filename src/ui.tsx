import {
  type ButtonHTMLAttributes, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState, useSyncExternalStore,
} from "react";
import { unsaved } from "./unsaved";

const PATHS = {
  back: "M15 5l-7 7 7 7",
  plus: "M12 5v14M5 12h14",
  more: "M6 12h.01M12 12h.01M18 12h.01",
  left: "M4 5h16v14H4zM9.5 5v14",
  right: "M4 5h16v14H4zM14.5 5v14",
  close: "M6 6l12 12M18 6L6 18",
  check: "M5 12.5l4.5 4.5L19 7.5",
  stop: "M7 7h10v10H7z",
  retry: "M19 12a7 7 0 1 1-2.1-5M19 4v4h-4",
  pin: "M9 4h6l-1 6 3 3H7l3-3zM12 13v7",
  sun: "M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8zM12 3v2M12 19v2M3 12h2M19 12h2M5.6 5.6L7 7M17 17l1.4 1.4M18.4 5.6L17 7M7 17l-1.4 1.4",
  settings: "M4 7h9M17 7h3M4 17h3M11 17h9M15 5v4M9 15v4",
  up: "M6 15l6-6 6 6",
  down: "M6 9l6 6 6-6",
  tray: "M4 13l3-8h10l3 8v6H4zM4 13h5l1 2h4l1-2h5",
  focus: "M4 9V4h5M15 4h5v5M20 15v5h-5M9 20H4v-5",
  search: "M11 5a6 6 0 1 0 0 12 6 6 0 0 0 0-12zM15.5 15.5L20 20",
  trash: "M5 7h14M10 7V4h4v3M7 7l1 13h8l1-13",
} as const;
export type IconName = keyof typeof PATHS;

export const Icon = ({ name }: { name: IconName }) => (
  <svg className={`icon ${name}`} viewBox="0 0 24 24" aria-hidden="true">
    <path d={PATHS[name]} />
  </svg>
);

type ButtonProps = ButtonHTMLAttributes<HTMLButtonElement> & { kind?: "primary" | "plain" | "danger"; busy?: boolean };
export function Button({ kind = "plain", busy, disabled, children, className = "", ...rest }: ButtonProps) {
  return (
    <button type="button" {...rest} className={`btn ${kind} ${className}`} disabled={disabled || busy} aria-busy={busy || undefined}>
      {children}
    </button>
  );
}

export function IconButton({ icon, label, pressed, ...rest }: ButtonHTMLAttributes<HTMLButtonElement> & { icon: IconName; label: string; pressed?: boolean }) {
  return (
    <button type="button" {...rest} className={`icon-btn ${rest.className ?? ""}`} aria-label={label} title={label} aria-pressed={pressed}>
      <Icon name={icon} />
    </button>
  );
}

/** 标签 + 控件 + 说明。控件通过 id 和标签关联 */
export function Field({ label, hint, error, children }: { label: ReactNode; hint?: ReactNode; error?: string | null; children: (id: string) => ReactNode }) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children(id)}
      {hint && <p className="hint">{hint}</p>}
      {error && <p className="field-error" role="alert">{error}</p>}
    </div>
  );
}

/** 改完离开输入框就保存的数字。超出范围的收回到边界，清空等于没改 */
export function NumberField({ label, hint, value, min, max, step, onSave }: { label: string; hint: string; value: number; min: number; max: number; step: number; onSave: (n: number) => void }) {
  return (
    <Field label={label} hint={hint}>
      {(id) => (
        <input
          id={id} type="number" min={min} max={max} step={step} key={value} defaultValue={value}
          onBlur={(e) => {
            const typed = e.target.value.trim();
            const n = typed === "" || !Number.isFinite(Number(typed)) ? value : Math.min(max, Math.max(min, Number(typed)));
            e.target.value = String(n);
            if (n !== value) onSave(n);
          }}
        />
      )}
    </Field>
  );
}

export function Dialog({ title, onClose, children, wide, dismissable = true, guard }: {
  title: string; onClose: () => void; children: ReactNode; wide?: boolean; dismissable?: boolean;
  /** 里面的表单改过又没保存时，按 Esc、点外面或点关闭先问一句。“取消”按钮直接关 */
  guard?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  // 在节点移除前 close，让浏览器把焦点还给打开对话框的按钮。
  useLayoutEffect(() => {
    const el = ref.current!;
    if (!el.open) el.showModal();
    // 内容先于对话框出现，autoFocus 那时还不起作用，浏览器会去选关闭按钮；改成搜索框或第一个没填的必填项
    const field = el.querySelector<HTMLElement>("[role=combobox]") ?? [...el.querySelectorAll<HTMLInputElement>("input:required")].find((i) => !i.value);
    field?.focus();
    return () => {
      unsaved.delete(ref);
      el.close();
    };
  }, []);
  const dismiss = () => {
    if (unsaved.has(ref) && !confirm("改动还没保存，关掉就没了。确定要关吗？")) return;
    onClose();
  };
  return (
    <dialog
      ref={ref}
      className={wide ? "dialog wide" : "dialog"}
      aria-labelledby={titleId}
      onCancel={(e) => {
        // 事件会从嵌套的对话框冒泡上来
        if (e.target !== ref.current) return;
        e.preventDefault();
        if (dismissable) dismiss();
      }}
      onChange={(e) => {
        if (guard && (e.target as Element).closest("dialog") === ref.current) unsaved.add(ref);
      }}
      onMouseDown={(e) => {
        if (dismissable && e.target === ref.current) dismiss();
      }}
    >
      <div className="dialog-body">
        <header>
          <h2 id={titleId}>{title}</h2>
          {dismissable && <IconButton icon="close" label="关闭" onClick={dismiss} />}
        </header>
        {children}
      </div>
    </dialog>
  );
}

export type MenuItem = { label: string; onSelect: () => void; danger?: boolean; disabled?: boolean };
export function Menu({ label, items, icon = "more", text }: { label: string; items: MenuItem[]; icon?: IconName; /** 用文字按钮代替图标 */ text?: string }) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    list.current?.querySelector<HTMLElement>("button:not(:disabled)")?.focus();
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  return (
    <div
      className="menu"
      ref={root}
      onKeyDown={(e) => {
        if (!open) return;
        const buttons = [...(list.current?.querySelectorAll<HTMLElement>("button:not(:disabled)") ?? [])];
        const at = buttons.indexOf(document.activeElement as HTMLElement);
        if (e.key === "Escape") {
          e.stopPropagation();
          setOpen(false);
          root.current?.querySelector<HTMLElement>("button")?.focus();
        } else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          buttons[(at + (e.key === "ArrowDown" ? 1 : -1) + buttons.length) % buttons.length]?.focus();
        }
      }}
    >
      {text ? (
        <Button aria-label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>{text}</Button>
      ) : (
        <IconButton icon={icon} label={label} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)} />
      )}
      {open && (
        <div className="menu-list" role="menu" ref={list}>
          {items.map((item) => (
            <button
              type="button"
              role="menuitem"
              key={item.label}
              disabled={item.disabled}
              className={item.danger ? "danger" : ""}
              onClick={() => {
                setOpen(false);
                item.onSelect();
              }}
            >
              {item.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}

// ---------- 提示 ----------

type Toast = { id: number; text: string; tone: "info" | "error"; action?: { label: string; run: () => void } };
let toasts: Toast[] = [];
let toastSeq = 0;
const toastListeners = new Set<() => void>();
const setToasts = (next: Toast[]) => {
  toasts = next;
  for (const fn of toastListeners) fn();
};
export function toast(text: string, options: { tone?: Toast["tone"]; action?: Toast["action"] } = {}) {
  const item: Toast = { id: ++toastSeq, text, tone: options.tone ?? "info", action: options.action };
  setToasts([...toasts.slice(-2), item]);
  setTimeout(() => setToasts(toasts.filter((t) => t.id !== item.id)), item.tone === "error" || item.action ? 7000 : 3500);
}
export function Toasts() {
  const list = useSyncExternalStore((fn) => (toastListeners.add(fn), () => void toastListeners.delete(fn)), () => toasts);
  return (
    <div className="toasts" role="status" aria-live="polite">
      {list.map((t) => (
        <div key={t.id} className={`toast ${t.tone}`}>
          <span>{t.text}</span>
          {t.action && (
            <button type="button" onClick={() => { t.action!.run(); setToasts(toasts.filter((x) => x.id !== t.id)); }}>
              {t.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}

// ---------- 小工具 ----------

export function useStored<T>(key: string, initial: T): [T, (value: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  return [value, (next) => {
    setValue(next);
    try {
      localStorage.setItem(key, JSON.stringify(next));
    } catch { /* 存不了就只在本次生效 */ }
  }];
}

export function toggleTheme() {
  const root = document.documentElement;
  const dark = root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
  root.dataset.theme = dark ? "light" : "dark";
  try {
    localStorage.setItem("theme", root.dataset.theme);
  } catch { /* 同上 */ }
}

export const formatWords = (n: number) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万字` : `${n.toLocaleString("zh-CN")} 字`);
export function formatTime(time: number): string {
  const diff = Date.now() - time;
  if (diff < 60_000) return "刚刚";
  if (diff < 3_600_000) return `${Math.floor(diff / 60_000)} 分钟前`;
  if (diff < 86_400_000) return `${Math.floor(diff / 3_600_000)} 小时前`;
  return new Date(time).toLocaleString("zh-CN", { month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit" });
}
export const formatCost = (micros: number) => {
  const usd = micros / 1_000_000;
  return usd === 0 ? "$0" : usd < 0.001 ? "<$0.001" : `$${usd < 0.1 ? usd.toFixed(3) : usd.toFixed(2)}`;
};
