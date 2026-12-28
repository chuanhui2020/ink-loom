import { useCallback, useEffect, useRef, useState } from "react";
import { errorText } from "./api";
import { toast } from "./ui";
import { unsaved } from "./unsaved";

/** 边改边存的表单字段：停手一会儿就保存，离开时立刻保存 */
export function useAutosave<T>(initial: T, save: (value: T) => Promise<unknown>, delay = 800) {
  const [value, setValue] = useState(initial);
  const [status, setStatus] = useState<"saved" | "dirty" | "error">("saved");
  const box = useRef({ value: initial, saved: initial, save, timer: undefined as ReturnType<typeof setTimeout> | undefined, running: null as Promise<boolean> | null });
  box.current.save = save;

  const flush = useCallback(async (): Promise<boolean> => {
    const b = box.current;
    clearTimeout(b.timer);
    if (b.running) await b.running;
    if (b.value === b.saved) return true;
    const sending = b.value;
    b.running = b.save(sending).then(
      () => {
        b.saved = sending;
        if (b.value === sending) {
          unsaved.delete(b);
          setStatus("saved");
        }
        return true;
      },
      (error) => {
        setStatus("error");
        toast(`没存上：${errorText(error)}`, { tone: "error" });
        return false;
      },
    ).finally(() => (b.running = null));
    const ok = await b.running;
    return ok && b.value !== b.saved ? flush() : ok;
  }, []);

  const change = useCallback((next: T) => {
    const b = box.current;
    b.value = next;
    setValue(next);
    setStatus("dirty");
    unsaved.add(b);
    clearTimeout(b.timer);
    b.timer = setTimeout(() => void flush(), delay);
  }, [delay, flush]);

  // 外面的值变了（比如模型刚写好摘要），手上又没有没存的改动，就换成新的
  useEffect(() => {
    const b = box.current;
    if (b.value !== b.saved || b.value === initial) return;
    b.value = b.saved = initial;
    setValue(initial);
  }, [initial]);

  useEffect(() => {
    const b = box.current;
    return () => {
      void flush().finally(() => unsaved.delete(b));
    };
  }, [flush]);

  return { value, change, flush, status };
}
