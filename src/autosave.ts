import { createContext, useContext, useEffect, useMemo, useState, useSyncExternalStore } from "react";
import type { ChapterBrief } from "../shared/types";
import { api, ApiFailure, errorText } from "./api";
import { FieldConflict, PendingFields, type SaveField } from "./fields";
import { toast } from "./ui";
import { unsaved } from "./unsaved";

const labels = { brief: "生成单", chapter: "章摘要", volume: "卷摘要", outline: "卷大纲" };
type Target = keyof typeof labels;
const targets = Object.keys(labels) as Target[];
type Conflict = { kind: Target; id: string; label: string };

/** 仅在本标签页中保留有待存内容的作品。切到设置或书架再回来，仍然可以对照两份手改。 */
const pending = new Map<string, BookForms>();

export class BookForms {
  private listeners = new Set<() => void>();
  private conflict?: Conflict;

  constructor(private readonly novelId: string) {}

  private fields<T>(name: Target) {
    return new PendingFields<T>(
      (error) => {
        if (!(error instanceof FieldConflict)) toast(`${labels[name]}没存上：${errorText(error)}`, { tone: "error" });
      },
      () => this.changed(),
    );
  }

  readonly brief = this.fields<ChapterBrief>("brief");
  readonly chapter = this.fields<string>("chapter");
  readonly volume = this.fields<string>("volume");
  readonly outline = this.fields<string>("outline");
  readonly groups = targets.map((key) => this[key]);

  private changed() {
    if (this.groups.some((group) => group.size)) {
      unsaved.add(this);
      pending.set(this.novelId, this);
    } else {
      unsaved.delete(this);
      if (pending.get(this.novelId) === this) pending.delete(this.novelId);
    }
    const kind = targets.find((key) => this[key].conflict !== undefined);
    const id = kind && this[kind].conflict;
    if (kind === this.conflict?.kind && id === this.conflict?.id) return;
    this.conflict = kind && id ? { kind, id, label: labels[kind] } : undefined;
    for (const fn of this.listeners) fn();
  }

  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  firstConflict = () => this.conflict;
}

export function discardBookFields(novelId: string, target?: { chapterId: string } | { volumeId: string }) {
  const forms = pending.get(novelId);
  if (!forms) return;
  if (!target) {
    for (const group of forms.groups) group.discard();
  } else if ("chapterId" in target) {
    forms.brief.discard(target.chapterId);
    forms.chapter.discard(target.chapterId);
  } else {
    forms.volume.discard(target.volumeId);
    forms.outline.discard(target.volumeId);
  }
}

export const Forms = createContext<BookForms | null>(null);
export const useBookForms = () => useContext(Forms)!;

export function useNewBookForms(novelId: string) {
  const [forms] = useState(() => pending.get(novelId) ?? new BookForms(novelId));
  useEffect(() => () => {
    for (const group of forms.groups) if (group.size) void group.flush();
  }, [forms]);
  return forms;
}

/** 保存时只核对当前字段。若有冲突，让缓存跟随服务器，编辑中的文字留在队列里。 */
export async function saveMaterial<T extends string | ChapterBrief>(
  path: string, field: "summary" | "outline" | "brief", value: T, base: T, accept: (value: T) => void,
) {
  try {
    await api("PATCH", path, { [field]: value, base: { [field]: base } });
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "material_changed" && error.data.field === field) {
      const current = error.data.current as T;
      accept(current);
      throw new FieldConflict(current, error.message);
    }
    throw error;
  }
  accept(value);
}

export function useAutosave<T>(group: PendingFields<T>, id: string, initial: T, save: SaveField<T>) {
  // 字段的保存函数只依赖作品和目标编号，切换目标时才换队列。
  const field = useMemo(() => group.open(id, initial, save), [group, id]);
  const state = useSyncExternalStore(field.subscribe, field.state);
  useEffect(() => field.receive(initial), [field, initial]);
  useEffect(() => () => { void field.flush(); }, [field]);
  return { ...state, change: field.change, flush: field.flush, resolve: field.resolve };
}
