import type { ChapterBrief } from "../../shared/types";
import { ApiError } from "../lib";

type Materials = { brief?: ChapterBrief; summary?: string; outline?: string };

/**
 * 只核对本次修改的字段。客户端没带原值时沿用旧行为。
 * 重发已写入的内容可以直接成功，避免把自动摘要误标为已确认。
 * 生成单的字段顺序由 BriefSchema 和 EMPTY_BRIEF 统一。
 */
export function materialPatch<T extends Materials>(input: T, base: Materials | undefined, current: Materials) {
  const patch = { ...input };
  for (const field of ["brief", "summary", "outline"] as const) {
    if (input[field] === undefined || base?.[field] === undefined) continue;
    const saved = JSON.stringify(current[field]);
    if (JSON.stringify(input[field]) === saved) delete patch[field];
    else if (JSON.stringify(base[field]) !== saved) {
      throw new ApiError(409, "material_changed", "另一窗口已修改，请对照两份内容后再保存", { field, current: current[field] });
    }
  }
  return patch;
}
