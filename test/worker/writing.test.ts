import { env, exports } from "cloudflare:workers";
import { describe, expect, it, test } from "vitest";
import type { SnapshotMeta } from "../../shared/types";
import { Author, newInvite, request } from "./helpers";

const register = (body: unknown) =>
  request("/api/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });

describe("注册与登录", () => {
  it("邀请码只能用一次，直接调注册接口也绕不过去", async () => {
    const inviteCode = await newInvite();
    const person = (n: number) => ({ inviteCode, name: "甲", email: `once${n}-${inviteCode}@ink.test`, password: "12345678" });
    const both = await Promise.all([register(person(1)), register(person(2))]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 403]);

    const direct = await request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "乙", email: "direct@ink.test", password: "12345678" }),
    });
    expect(direct.status).toBe(403);
  });

  it("注册失败会退还邀请码", async () => {
    const existing = await Author.create();
    const inviteCode = await newInvite();
    const dup = await register({ inviteCode, name: "丙", email: existing.email, password: "12345678" });
    expect(dup.status).toBe(409);
    const ok = await register({ inviteCode, name: "丙", email: `fresh-${inviteCode}@ink.test`, password: "12345678" });
    expect(ok.status).toBe(200);
  });

  it("能登录，没登录时接口返回 401", async () => {
    const author = await Author.create();
    const login = (password: string) =>
      request("/api/auth/sign-in/email", {
        method: "POST",
        headers: { "content-type": "application/json", origin: "https://ink.test" },
        body: JSON.stringify({ email: author.email, password }),
      });
    expect((await login("correct horse")).status).toBe(200);
    expect((await login("wrong horse")).status).toBe(401);
    expect((await request("/api/novels")).status).toBe(401);
  });

  it("挡住跨站写请求", async () => {
    const author = await Author.create();
    const res = await request("/api/novels", {
      method: "POST",
      headers: { cookie: author.cookie, origin: "https://evil.test", "content-type": "application/json" },
      body: JSON.stringify({ title: "x" }),
    });
    expect(res.status).toBe(403);
  });
});

test("自己的域名上，http 一律转到 https", async () => {
  const { default: app } = exports as unknown as { default: Fetcher };
  for (const path of ["/n", "/studio", "/studio/login?next=/studio", "/"]) {
    const res = await app.fetch(`http://ink.test${path}`, { redirect: "manual" });
    expect([res.status, res.headers.get("location")]).toEqual([301, `https://ink.test${path}`]);
  }
  const post = await app.fetch("http://ink.test/api/auth/sign-in/email", { method: "POST", redirect: "manual", body: "{}" });
  expect(post.status).toBe(308);
  expect((await app.fetch("http://localhost/n", { redirect: "manual" })).status).toBe(200);
});

describe("保存", () => {
  it("版本落后时拒绝，并带回服务器上的内容", async () => {
    const author = await Author.create();
    const { chapterId } = await author.novel();
    await author.call("PUT", `/chapters/${chapterId}/body`, { body: "甲写的。", baseVersion: 1 });
    const res = await author.raw("PUT", `/chapters/${chapterId}/body`, { body: "乙写的。", baseVersion: 1 });
    expect(res.status).toBe(409);
    expect(await res.json()).toMatchObject({ code: "version_conflict", version: 2, draft: "甲写的。" });
    expect((await author.chapter(chapterId)).draft).toBe("甲写的。");
  });

  it("同时保存只有一个成功，正文和版本号对得上", async () => {
    const author = await Author.create();
    const { chapterId } = await author.novel();
    const results = await Promise.all(
      Array.from({ length: 6 }, (_, i) => author.raw("PUT", `/chapters/${chapterId}/body`, { body: `第${i}份`, baseVersion: 1 })),
    );
    const winners = results.map((r, i) => (r.status === 200 ? i : -1)).filter((i) => i >= 0);
    expect(winners).toHaveLength(1);
    const { chapter, draft } = await author.chapter(chapterId);
    expect(chapter.version).toBe(2);
    expect(draft).toBe(`第${winners[0]}份`);
  });

  it("两处同时存同一份内容不算冲突", async () => {
    const author = await Author.create();
    const { chapterId } = await author.novel();
    const results = await Promise.all(
      Array.from({ length: 5 }, () => author.call("PUT", `/chapters/${chapterId}/body`, { body: "一样的内容。", baseVersion: 1 })),
    );
    expect(results).toEqual(Array(5).fill({ version: 2, wordCount: 6 }));
  });

  it("重试同样的内容不算冲突", async () => {
    const author = await Author.create();
    const { chapterId } = await author.novel();
    const save = () => author.call("PUT", `/chapters/${chapterId}/body`, { body: "一样的内容。", baseVersion: 1 });
    expect(await save()).toEqual({ version: 2, wordCount: 6 });
    expect(await save()).toEqual({ version: 2, wordCount: 6 });
  });

  it("大段删除前自动留快照", async () => {
    const author = await Author.create();
    const { chapterId } = await author.novel();
    await author.write(chapterId, "一".repeat(1000));
    await author.write(chapterId, "二".repeat(1100));
    await author.write(chapterId, "没了");
    const list = await author.call<SnapshotMeta[]>("GET", `/chapters/${chapterId}/snapshots`);
    expect(list.map((s) => s.wordCount)).toEqual([1100, 1000]);
    const body = await author.call<{ body: string }>("GET", `/chapters/${chapterId}/snapshots/${list[0]!.id}`);
    expect(body.body).toBe("二".repeat(1100));
  });
});

describe("目录", () => {
  it("能跨卷排序，过时的目录会被拒绝", async () => {
    const author = await Author.create();
    const { id, chapterId } = await author.novel();
    const { id: vol2 } = await author.call<{ id: string }>("POST", `/novels/${id}/volumes`, { title: "第二卷" });
    const { id: ch2 } = await author.call<{ id: string }>("POST", `/volumes/${vol2}/chapters`, { title: "第二章" });
    const vol1 = (await author.detail(id)).volumes[0]!.id;
    await author.call("PUT", `/novels/${id}/order`, { volumes: [{ id: vol2, chapters: [ch2, chapterId] }, { id: vol1, chapters: [] }] });
    const after = await author.detail(id);
    expect(after.volumes.map((v) => v.id)).toEqual([vol2, vol1]);
    expect(after.chapters.map((ch) => [ch.id, ch.volumeId, ch.position])).toEqual([[ch2, vol2, 0], [chapterId, vol2, 1]]);

    const stale = await author.raw("PUT", `/novels/${id}/order`, { volumes: [{ id: vol2, chapters: [ch2] }, { id: vol1, chapters: [] }] });
    expect(stale.status).toBe(409);
    expect((await author.raw("DELETE", `/volumes/${vol2}`)).status).toBe(409);
    expect((await author.raw("DELETE", `/volumes/${vol1}`)).status).toBe(204);
  });

  it("别人的作品一律当作不存在", async () => {
    const [owner, other] = await Promise.all([Author.create(), Author.create()]);
    const { id, chapterId } = await owner.novel();
    const volumeId = (await owner.detail(id)).volumes[0]!.id;
    const attempts = await Promise.all([
      other.raw("GET", `/novels/${id}`),
      other.raw("PATCH", `/novels/${id}`, { title: "抢" }),
      other.raw("DELETE", `/novels/${id}`),
      other.raw("POST", `/volumes/${volumeId}/chapters`, { title: "抢" }),
      other.raw("GET", `/chapters/${chapterId}`),
      other.raw("PUT", `/chapters/${chapterId}/body`, { body: "抢", baseVersion: 1 }),
      other.raw("POST", `/chapters/${chapterId}/publish`, { version: 1 }),
      other.raw("GET", `/chapters/${chapterId}/snapshots`),
      other.raw("DELETE", `/chapters/${chapterId}`),
    ]);
    expect(attempts.map((r) => r.status)).toEqual(Array(9).fill(404));
  });
});

describe("删除作品", () => {
  it("缺少确认、书名不对或弹窗打开后目录和发布状态有变化时保留原书", async () => {
    const author = await Author.create();
    const { id, chapterId } = await author.novel("春潮");
    const path = `/novels/${id}`;
    const confirmed = { title: "春潮", chapterCount: 1, publishedCount: 0 };
    expect((await author.raw("DELETE", path)).status).toBe(400);
    expect((await author.raw("DELETE", path, { ...confirmed, title: "秋水" })).status).toBe(409);
    const other = await Author.create();
    expect((await other.raw("GET", `${path}?view=delete`)).status).toBe(404);
    expect((await other.raw("DELETE", path, confirmed)).status).toBe(404);
    const { version } = await author.write(chapterId, "潮生。");
    await author.call("POST", `/chapters/${chapterId}/publish`, { version });
    expect(await author.call("GET", `${path}?view=delete`)).toEqual({
      title: "春潮", slug: expect.any(String), chapterIds: [chapterId], publishedCount: 1,
    });
    expect((await author.raw("DELETE", path, confirmed)).status).toBe(409);
    const volume = (await author.detail(id)).volumes[0]!;
    await author.call("POST", `/volumes/${volume.id}/chapters`, { title: "第二章" });
    expect((await author.raw("DELETE", path, { ...confirmed, publishedCount: 1 })).status).toBe(409);
    expect((await author.detail(id)).chapters).toHaveLength(2);
    expect((await author.chapter(chapterId)).draft).toBe("潮生。");
  });

  it("仅删除指定作品及其章节、设定和历史版本，读者旧地址失效，同名作品不受影响", async () => {
    const author = await Author.create();
    const title = "同名作品";
    const { id, chapterId } = await author.novel(title);
    const keep = await author.novel(title);
    await author.write(keep.chapterId, "留下。");
    const { slug } = (await author.detail(id)).novel;
    const { version } = await author.write(chapterId, "旧稿。");
    await author.call("POST", `/chapters/${chapterId}/publish`, { version });
    await author.call("POST", `/novels/${id}/bible`, { kind: "character", name: "阿南", aliases: [], content: "主角", pinned: false });
    expect((await request(`/n/${slug}/${chapterId}`)).status).toBe(200);
    const remove = () => author.raw("DELETE", `/novels/${id}`, { title, chapterCount: 1, publishedCount: 1 });
    expect((await remove()).status).toBe(204);
    expect((await remove()).status).toBe(404);
    expect((await request(`/n/${slug}`)).status).toBe(404);
    expect((await request(`/n/${slug}/${chapterId}`)).status).toBe(404);
    expect(await (await request("/n")).text()).not.toContain(`/n/${slug}`);
    for (const table of ["volumes", "chapters", "bible_entries"]) {
      expect(await env.DB.prepare(`select 1 from ${table} where novel_id = ?`).bind(id).first()).toBeNull();
    }
    for (const table of ["chapter_bodies", "chapter_snapshots"]) {
      expect(await env.DB.prepare(`select 1 from ${table} where chapter_id = ?`).bind(chapterId).first()).toBeNull();
    }
    expect(await author.call("GET", "/novels")).toMatchObject([{ id: keep.id }]);
    expect((await author.chapter(keep.chapterId)).draft).toBe("留下。");
  });

  it("可以删除没有章节的空作品", async () => {
    const author = await Author.create();
    const { id } = await author.call<{ id: string }>("POST", "/novels", { title: "空书", empty: true });
    await author.call("DELETE", `/novels/${id}`, { title: "空书", chapterCount: 0, publishedCount: 0 });
    expect(await author.call("GET", "/novels")).toEqual([]);
  });
});

describe("发布与阅读", () => {
  it("读者只看得到发布版，重新发布后才变", async () => {
    const author = await Author.create();
    const { id, chapterId } = await author.novel("长夜<b>行</b>");
    const { slug } = (await author.detail(id)).novel;
    const read = async () => {
      const res = await request(`/n/${slug}/${chapterId}`);
      return { status: res.status, text: await res.text() };
    };
    const { version } = await author.write(chapterId, "雨停了。\n\n<script>alert(1)</script>\n\n他**没有**回头。");
    expect((await read()).status).toBe(404);
    expect((await request(`/n/${slug}`)).status).toBe(404);

    await author.call("POST", `/chapters/${chapterId}/publish`, { version });
    const first = await read();
    expect(first.status).toBe(200);
    expect(first.text).toContain("<p>他<strong>没有</strong>回头。</p>");
    expect(first.text).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
    expect(first.text).not.toContain("<b>行</b>");

    const edited = await author.write(chapterId, "改过的开头。");
    await author.call("PATCH", `/chapters/${chapterId}`, { title: "新标题" });
    const second = await read();
    expect(second.text).toContain("雨停了。");
    expect(second.text).not.toContain("改过的开头");
    expect(second.text).not.toContain("新标题");

    await author.call("POST", `/chapters/${chapterId}/publish`, { version: edited.version });
    const third = await read();
    expect(third.text).toContain("改过的开头。");
    expect(third.text).toContain("新标题");
    expect(await (await request("/n")).text()).toContain(`/n/${slug}`);

    await author.call("DELETE", `/chapters/${chapterId}/publish`);
    expect((await read()).status).toBe(404);
  });

  it("拒绝发布过时的版本和空章节", async () => {
    const author = await Author.create();
    const { chapterId } = await author.novel();
    expect((await author.raw("POST", `/chapters/${chapterId}/publish`, { version: 1 })).status).toBe(400);
    await author.write(chapterId, "有内容了。");
    expect((await author.raw("POST", `/chapters/${chapterId}/publish`, { version: 1 })).status).toBe(409);
  });
});

describe("设定集、导入和导出", () => {
  test("设定的增删改查，别人的碰不到", async () => {
    const author = await Author.create();
    const { id } = await author.novel();
    const entry = await author.call<{ id: string }>("POST", `/novels/${id}/bible`, { kind: "character", name: " 沈砚 ", aliases: ["老沈"], content: "左手已废", pinned: false });
    await author.call("PATCH", `/bible/${entry.id}`, { pinned: true });
    expect(await author.call("GET", `/novels/${id}/bible`)).toMatchObject([{ name: "沈砚", aliases: ["老沈"], pinned: true }]);
    const other = await Author.create();
    expect((await other.raw("GET", `/novels/${id}/bible`)).status).toBe(404);
    expect((await other.raw("PATCH", `/bible/${entry.id}`, { name: "改" })).status).toBe(404);
    expect((await other.raw("DELETE", `/bible/${entry.id}`)).status).toBe(404);
    await author.call("DELETE", `/bible/${entry.id}`);
    expect(await author.call("GET", `/novels/${id}/bible`)).toEqual([]);
  });

  test("分批导入，再导出", async () => {
    const author = await Author.create();
    const { id } = await author.call<{ id: string }>("POST", "/novels", { title: "旧书", empty: true });
    const volume = await author.call<{ id: string }>("POST", `/novels/${id}/volumes`, { title: "第一卷" });
    const chapters = Array.from({ length: 45 }, (_, i) => ({ title: `第${i + 1}章`, body: `第 ${i + 1} 章的**正文**。` }));
    for (let i = 0; i < 45; i += 20) await author.call("POST", `/volumes/${volume.id}/chapters/batch`, { chapters: chapters.slice(i, i + 20) });
    const detail = await author.detail(id);
    expect(detail.chapters.map((c) => c.title)).toEqual(chapters.map((c) => c.title));
    const txt = await author.raw("GET", `/novels/${id}/export?format=txt`);
    expect(txt.headers.get("content-disposition")).toContain(encodeURIComponent("旧书.txt"));
    const text = await txt.text();
    expect(text).toContain("第45章\n\n　　第 45 章的正文。");
    expect(await (await author.raw("GET", `/novels/${id}/export?format=md`)).text()).toContain("## 第1章\n\n第 1 章的**正文**。");
    expect((await (await Author.create()).raw("GET", `/novels/${id}/export`)).status).toBe(404);
  });
});
