import { CAST_MAX, type GenerateInput, PICK_LIMITS } from "../../shared/types";

export type Picks = Required<Pick<GenerateInput, keyof typeof PICK_LIMITS>>;

/** 兼容旧的本机选择。保留超限和暂时不在预览范围内的选择，让作者决定撤销哪几项。 */
export function storedPicks(value: unknown): Picks {
  const saved = value as Partial<Picks> | null;
  const keys = (list?: string[]) => new Set(Array.isArray(list)
    ? list.filter((k) => typeof k === "string" && k).map((k) => k.replace(/^character:/, "bible:"))
    : []);
  const excludes = keys(saved?.excludes);
  const pins = [...keys(saved?.pins)].filter((k) => !excludes.has(k));
  return { pins, excludes: [...excludes] };
}

/** 先抵扣同一章的另一种材料，达到上限时也能切换原文和摘要。 */
export function togglePick(picks: Picks, list: keyof Picks, key: string): Picks | null {
  if (picks[list].includes(key)) return { ...picks, [list]: picks[list].filter((k) => k !== key) };
  const other = list === "pins" ? "excludes" : "pins";
  const alternative = key.startsWith("summary:") ? key.replace(/^summary:/, "previous:") : key.replace(/^previous:/, "summary:");
  const keep = list === "pins" ? picks.pins.filter((k) => k !== alternative) : picks.excludes;
  if (keep.length >= PICK_LIMITS[list]) return null;
  return { ...picks, [list]: [...keep, key], [other]: picks[other].filter((k) => k !== key) };
}

/** 只有作者手选的人物占名额。已删除或改成地点等类型的设定不再占用。 */
export function toggleCast(characters: string[], people: { id: string }[], id: string): string[] | null {
  const available = new Set(people.map((e) => e.id));
  const selected = new Set(characters.filter((key) => available.has(key)));
  if (!selected.delete(id)) {
    if (selected.size >= CAST_MAX) return null;
    selected.add(id);
  }
  return [...selected];
}
