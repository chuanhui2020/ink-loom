import { useEffect, useRef, useState } from "react";
import { Button, toggleTheme, useStored } from "./ui";

/** 写作区的字体和字号，只影响这台设备 */
const FONTS = {
  song: { label: "宋体", css: "var(--serif)" },
  hei: { label: "黑体", css: "var(--sans)" },
  kai: { label: "楷体", css: '"Kaiti SC", STKaiti, KaiTi, "LXGW WenKai", var(--serif)' },
} as const;
type Look = { font: keyof typeof FONTS; size: number };
const DEFAULT: Look = { font: "song", size: 18 };
const KEY = "writing-look";

function apply(look: Look) {
  document.documentElement.style.setProperty("--writing-font", FONTS[look.font]?.css ?? FONTS.song.css);
  document.documentElement.style.setProperty("--writing-size", `${look.size}px`);
}
try {
  apply({ ...DEFAULT, ...(JSON.parse(localStorage.getItem(KEY) ?? "{}") as Partial<Look>) });
} catch { /* 用默认的 */ }

/** 和“看着舒不舒服”有关的都在这里：字体、字号、深浅、专注 */
export function LookButton({ focus, onFocus }: { focus: boolean; onFocus: () => void }) {
  const [look, setLook] = useStored<Look>(KEY, DEFAULT);
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!root.current?.contains(e.target as Node)) setOpen(false);
    };
    document.addEventListener("pointerdown", away);
    return () => document.removeEventListener("pointerdown", away);
  }, [open]);
  const change = (patch: Partial<Look>) => {
    const next = { ...look, ...patch };
    apply(next);
    setLook(next);
  };
  return (
    <div className="popup-root" ref={root} onKeyDown={(e) => e.key === "Escape" && setOpen(false)}>
      <button type="button" className="icon-btn look" aria-expanded={open} aria-label="外观：字体、字号、深浅、专注" title="外观" onClick={() => setOpen(!open)}>文</button>
      {open && (
        <div className="popup look-popup">
          <div className="chips" role="radiogroup" aria-label="字体">
            {(Object.keys(FONTS) as Look["font"][]).map((key) => (
              <button key={key} type="button" role="radio" className="chip" aria-checked={look.font === key} aria-pressed={look.font === key} style={{ fontFamily: FONTS[key].css }} onClick={() => change({ font: key })}>{FONTS[key].label}</button>
            ))}
          </div>
          <label className="row">字号<input type="range" min={15} max={26} step={1} value={look.size} onChange={(e) => change({ size: Number(e.target.value) })} /><span className="numbers">{look.size}</span></label>
          <div className="row look-more">
            <Button onClick={toggleTheme}>切换深浅</Button>
            <Button onClick={() => { setOpen(false); onFocus(); }}>{focus ? "退出专注" : "专注模式"}</Button>
          </div>
        </div>
      )}
    </div>
  );
}
