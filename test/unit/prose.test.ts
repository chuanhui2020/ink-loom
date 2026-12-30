import { describe, expect, it } from "vitest";
import { type Block, cleanModelProse, countWords, parseProse, plainLineAt, proseToHtml, proseToPlain, serializeProse } from "../../shared/prose";

const p = (...runs: (string | [string, "b" | "i" | "bi"])[]): Block => ({
  type: "p",
  runs: runs.map((r) =>
    typeof r === "string"
      ? { text: r }
      : { text: r[0], ...(r[1].includes("b") ? { bold: true } : {}), ...(r[1].includes("i") ? { italic: true } : {}) },
  ),
});
const roundTrip = (blocks: Block[]) => parseProse(serializeProse(blocks));

describe("正文格式往返", () => {
  it.each([
    ["甲**乙**丙", "甲乙丙", [0, 1, 1, 1, 2, 2, 2, 3]],
    ["甲\\*乙", "甲*乙", [0, 1, 1, 2, 3]],
    ["**甲**乙*", "甲乙*", [0, 0, 0, 1, 1, 1, 2, 3]],
    ["---", "", [0, 0, 0, 0]],
  ] as const)("段内每处截点对应的可见文字位置 %s", (line, text, offsets) => {
    expect(proseToPlain(line)).toBe(text);
    for (const [at, boundary] of offsets.entries()) expect(plainLineAt(line, at)).toEqual({ text, boundary });
  });

  it.each<[string, Block[]]>([
    ["普通段落", [p("雨停了。"), p("他没有回头。")]],
    ["分隔线", [p("前"), { type: "hr" }, p("后")]],
    ["作者留的空段落", [p("前"), p(), p(), p("后")]],
    ["粗斜体相邻和嵌套", [p("他", ["说", "b"], ["过", "bi"], ["的", "i"], "话")]],
    ["整段加粗后紧跟斜体", [p(["甲", "b"], ["乙", "i"])]],
    ["正文里的星号和反斜杠", [p("5*3=15，C:\\\\a\\*b"), p("****的"), p("*"), p(["星*号", "b"])]],
    ["看起来像 Markdown 的正文", [p("# 不是标题"), p("1. 不是列表"), p("- 不是列表"), p("> 不是引用"), p("[a](b) <b>x</b> `c`")]],
    ["作者真的打了一行横线", [p("---"), p("___"), p("***"), p("- - -"), p("——")]],
    ["段内的空格", [p("　　缩进"), p("末尾 "), p(["a ", "b"], "b")]],
  ])("%s", (_name, blocks) => {
    expect(roundTrip(blocks)).toEqual(blocks);
    expect(serializeProse(roundTrip(blocks))).toBe(serializeProse(blocks));
  });

  it("随机内容往返不变", () => {
    const pieces = ["雨", "*", "**", "\\", "-", "_", " ", "a", "#", "。", "<", "&", "　", "\\*", "---"];
    let seed = 7;
    const rand = (n: number) => (seed = (seed * 48271) % 2147483647) % n;
    for (let n = 0; n < 5000; n++) {
      const blocks: Block[] = [p("首")];
      for (let i = 0; i < 1 + rand(4); i++) {
        if (rand(8) === 0) blocks.push({ type: "hr" });
        const runs = Array.from({ length: 1 + rand(5) }, () => ({
          text: Array.from({ length: 1 + rand(4) }, () => pieces[rand(pieces.length)]).join(""),
          ...(rand(3) === 0 ? { bold: true } : {}),
          ...(rand(3) === 0 ? { italic: true } : {}),
        }));
        blocks.push({ type: "p", runs });
      }
      blocks.push(p("尾"));
      const once = serializeProse(blocks);
      expect(serializeProse(parseProse(once))).toBe(once);
      const text = (bs: Block[]) => bs.map((b) => (b.type === "hr" ? "|" : b.runs.map((r) => r.text).join(""))).filter((t) => t.trim()).join("\n");
      expect(text(parseProse(once))).toBe(text(blocks));
    }
  });
});

describe("解析模型输出", () => {
  it("单换行也分段，不成对的星号不会吃掉格式", () => {
    expect(parseProse("甲\n乙\n\n丙")).toEqual([p("甲"), p("乙"), p("丙")]);
    expect(parseProse("他*说\n**好**")).toEqual([p("他*说"), p(["好", "b"])]);
  });
  it("去掉标题、代码围栏和行首缩进", () => {
    expect(cleanModelProse("```\n# 第三章 雨夜\n\n　　雨停了。\n## 二\n他走了。\n```")).toBe("雨停了。\n二\n他走了。");
    expect(cleanModelProse("**第十二章：归来**\n\n雨停了。")).toBe("雨停了。");
    expect(cleanModelProse("第三章里写过这件事。\n雨停了。")).toBe("第三章里写过这件事。\n雨停了。");
  });
  it("渲染时转义 HTML", () => {
    expect(proseToHtml('<img src=x onerror="a">**粗&**')).toBe("<p>&lt;img src=x onerror=&quot;a&quot;&gt;<strong>粗&amp;</strong></p>");
  });
});

describe("字数", () => {
  it.each([
    ["雨停了。", 4],
    ["他说：“走吧……”", 9],
    ["用 iPhone 15 拍了 3.5 分钟", 8],
    ["　　 \n", 0],
    ["don't stop", 2],
  ])("%s", (text, n) => expect(countWords(text)).toBe(n));
  it("不把格式符号算进去", () => expect(countWords(proseToPlain("**雨**停\n\n---\n\n了"))).toBe(3));
});
