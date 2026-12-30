import { env } from "cloudflare:workers";
import { expect, test } from "vitest";
import { passageQuery, scanPassages } from "../../worker/jobs/recall";
import { getDb } from "../../worker/lib";
import { Kit } from "./kit";

// npm run test:recall。单独运行，避免其他 Worker 测试争用本地数据库影响计时。
const rare = "铜针、信封、玉佩、印章、枫桥、寒山寺、姜维、吕蒙";
const scenarios = [
  { name: "稀有词", terms: rare, returned: 1 },
  { name: "混合", terms: "铜针、沈砚、印章、匣子", returned: 17 },
  { name: "无命中", terms: "信封、玉佩、印章、枫桥、寒山寺、姜维、吕蒙、陈雪", returned: 0 },
  { name: "高频人名", terms: "沈砚", returned: 16 },
  { name: "每章都有强调格式", terms: rare, returned: 1, formatted: true },
];
const warmups = 2, runs = 20;

test("101 章回查对照，过滤前后证据和顺序相同", async () => {
  const { author, novelId, chapterId } = await Kit.create();
  const { id } = (await author.detail(novelId)).volumes[0]!;
  const body = "沈砚独自来到门口，院中没有人应答。\n\n" + "雪落在青石板上，回廊里静静地亮着一盏灯。\n\n".repeat(160);
  await author.write(chapterId, ("匣子里只有七枚铜针。\n\n" + body).slice(0, 3000));
  for (let i = 0; i < 100; i += 20) {
    await author.call("POST", `/volumes/${id}/chapters/batch`, {
      chapters: Array.from({ length: 20 }, (_, n) => ({ title: `第${i + n + 2}章`, body: body.slice(0, 3000) })),
    });
  }
  const chapters = (await author.detail(novelId)).chapters.reverse();
  expect(chapters).toHaveLength(101);
  const db = getDb(env);
  const plan = { chapters, names: [], maxTokens: 4000 };
  const signal = new AbortController().signal;
  const measure = async (keywords: string, filter: boolean) => {
    let queries = 0, read = 0, returned = 0;
    const start = performance.now();
    const items = await scanPassages(plan, keywords, signal, async (ids, terms) => {
      // 用同一份 Drizzle 查询，直接读取 D1 的 meta。对照组只去掉关键词过滤。
      const { sql, params } = passageQuery(db, ids, filter ? terms : []).toSQL();
      const { results, meta } = await env.DB.prepare(sql).bind(...params).all<{ chapter_id: string; draft: string; version: number }>();
      queries++;
      read += meta.rows_read;
      returned += results.length;
      return results.map((r) => ({ id: r.chapter_id, body: r.draft, version: r.version }));
    });
    return { ms: performance.now() - start, items, queries, read, returned };
  };
  type Sample = Awaited<ReturnType<typeof measure>>;
  const stats = (samples: Sample[]) => {
    const sorted = samples.map((s) => s.ms).sort((a, b) => a - b);
    const median = (sorted[runs / 2 - 1]! + sorted[runs / 2]!) / 2;
    const { queries, read, returned } = samples[0]!;
    return { median, p95: sorted[Math.ceil(0.95 * runs) - 1], queries, rows_read: read, returned };
  };
  for (const { name, terms, returned, formatted } of scenarios) {
    if (formatted) {
      await env.DB.prepare(`update chapter_bodies set draft = replace(replace(draft, '沈砚', '*沈*砚'), '铜针', '**铜**针')
        where chapter_id in (select id from chapters where novel_id = ?)`).bind(novelId).run();
    }
    const baseline: Sample[] = [], filtered: Sample[] = [];
    for (let i = 0; i < warmups + runs; i++) {
      const a = await measure(terms, i % 2 === 1);
      const b = await measure(terms, i % 2 === 0);
      const [before, after] = i % 2 ? [b, a] : [a, b];
      expect(after.items).toEqual(before.items);
      expect(after.items.length > 0).toBe(returned > 0);
      if (terms.includes("铜针")) expect(after.items.some((p) => p.included && p.text.includes("七枚铜针"))).toBe(true);
      expect(after.queries).toBe(before.queries);
      expect(after.returned).toBe(returned);
      if (i < warmups) continue;
      baseline.push(before);
      filtered.push(after);
    }
    console.log(name, JSON.stringify({ before: stats(baseline), after: stats(filtered) }));
  }
}, 120_000);
