import type { ConstraintKey, ProseAction } from "./types";

/** 默认写作约束。只有这五条，规定得太细反而会让新模型写得更差 */
export const CONSTRAINTS: Record<ConstraintKey, { label: string; text: string }> = {
  onlyProse: { label: "只输出正文", text: "只输出小说正文，不写标题、说明、点评或字数统计。" },
  noSummary: { label: "结尾不总结、不升华", text: "结尾停在具体的动作、画面或对白上，不总结全章，不抒发感悟。" },
  stayInBrief: { label: "不超出要点推进主线", text: "只写作者交代的事。不自行推进主线、揭开悬念，或决定重要人物的生死去留。" },
  noNewCharacters: { label: "不引入重要新人物", text: "不引入设定里没有的重要新人物。路人可以出现，但不要给名字和戏份。" },
  continueFromPrevious: { label: "接着上一章写，不复述前情", text: "从上文结束的地方接着写，不复述读者已经知道的事。" },
};

/**
 * 每个动作发给模型的请求。{{名字}} 会换成对应内容；
 * 一行里的占位符全是空的，这一行就不发送。
 */
export const DEFAULT_TEMPLATES: Record<ProseAction, string> = {
  chapter: `写《{{章名}}》的正文。

本章要点，按顺序写：
{{要点}}

出场人物：{{人物}}
章末停在：{{章末}}
篇幅：全章约 {{字数}} 字。每条要点都写成有动作、对白和细节的场景，不要一笔带过，也不要注水。
补充要求：{{要求}}`,
  continue: `从下面正文的最后一句之后接着写，约 {{字数}} 字。直接从新的一句写起，不要重复已有的文字。

【已写正文】
{{前文}}

【后面已经写好的内容，续写要能接上它】
{{后文}}

本章要点，供参考：
{{要点}}

要求：{{要求}}`,
  rewrite: `改写【要改的文字】：意思和情节不变，换一种更好的写法，长度相近。只输出改写后的这一段。

【前文】
{{前文}}

【要改的文字】
{{选中}}

【后文】
{{后文}}

要求：{{要求}}`,
  polish: `润色【要改的文字】：改掉语病、赘字和不顺的地方，让句子更有节奏，尽量保留作者原来的用词和语气。只输出润色后的这一段。

【前文】
{{前文}}

【要改的文字】
{{选中}}

【后文】
{{后文}}

要求：{{要求}}`,
  expand: `扩写【要改的文字】到约 {{字数}} 字：补充动作、神态、环境和对白，不增加新的情节。只输出扩写后的这一段。

【前文】
{{前文}}

【要改的文字】
{{选中}}

【后文】
{{后文}}

要求：{{要求}}`,
  condense: `把【要改的文字】压缩到约 {{字数}} 字：保留情节和关键细节，去掉重复和拖沓。只输出压缩后的这一段。

【前文】
{{前文}}

【要改的文字】
{{选中}}

【后文】
{{后文}}

要求：{{要求}}`,
};

export const PLACEHOLDERS = ["章名", "要点", "人物", "章末", "字数", "要求", "前文", "选中", "后文"] as const;
export type Placeholder = (typeof PLACEHOLDERS)[number];

/** 填模板。占位符为空的行连同它上面紧挨着的小标题一起去掉 */
export function fillTemplate(template: string, values: Partial<Record<Placeholder, string>>): string {
  const out: string[] = [];
  for (const line of template.replace(/\r\n?/g, "\n").split("\n")) {
    const names = [...line.matchAll(/\{\{\s*([^{}\s]+)\s*\}\}/g)].map((m) => m[1]!);
    if (names.length && names.every((n) => !values[n as Placeholder]?.trim())) {
      const alone = line.trim() === `{{${names[0]}}}`;
      while (alone && out.length && out[out.length - 1]!.trim() !== "" ) out.pop();
      continue;
    }
    out.push(line.replace(/\{\{\s*([^{}\s]+)\s*\}\}/g, (_, n: string) => values[n as Placeholder]?.trim() ?? ""));
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}
