import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import type { AdminAuthor, AdminNovel, Invite, Job } from "../../shared/types";
import { Author, request } from "./helpers";
import { Kit, tools } from "./kit";

type Me = { id: string; role: string };
let ip = 0;
/** 登录按来源限流，每次换一个地址 */
const nextIp = () => `198.51.100.${++ip}`;
const login = (email: string, password: string) =>
  request("/api/auth/sign-in/email", { method: "POST", headers: { "content-type": "application/json", origin: "https://ink.test", "cf-connecting-ip": nextIp() }, body: JSON.stringify({ email, password }) });
const me = (a: Author) => a.call<Me>("GET", "/me");
const row = async (admin: Author, id: string) => (await admin.call<AdminAuthor[]>("GET", "/admin/authors")).find((a) => a.id === id);

describe("管理员", () => {
  test("普通作者进不来，也没法给自己提权", async () => {
    const author = await Author.create();
    const { id } = await me(author);
    for (const [method, path, body] of [
      ["GET", "/admin/authors"], ["GET", "/admin/invites"], ["POST", "/admin/invites", { note: "" }], ["PATCH", `/admin/authors/${id}`, { disabled: false }],
      ["POST", `/admin/authors/${id}/password`], ["DELETE", `/admin/authors/${id}`, { email: author.email }], ["GET", `/admin/authors/${id}/novels`], ["PATCH", "/admin/novels/x", { blocked: true }],
    ] as const) {
      expect((await author.raw(method, path, body)).status, `${method} ${path}`).toBe(403);
    }
    expect((await request("/api/admin/authors")).status).toBe(401);
    for (const body of [{ role: "admin" }, { name: "甲", role: "admin" }, { disabledAt: 1 }]) {
      const res = await request("/api/auth/update-user", { method: "POST", headers: { cookie: author.cookie, origin: "https://ink.test", "content-type": "application/json" }, body: JSON.stringify(body) });
      await res.text();
    }
    expect(await me(author)).toMatchObject({ role: "author" });
  });

  test("管理员邀请码注册的就是管理员；列表有统计，没有 Key", async () => {
    const admin = await Author.create("admin");
    expect(await me(admin)).toMatchObject({ role: "admin" });
    const kit = await Kit.create();
    await kit.model("fake-novel");
    await kit.author.write(kit.chapterId, "雨停了。沈砚推门。");
    const { id } = await me(kit.author);
    const mine = await row(admin, id);
    expect(mine).toMatchObject({ disabledAt: null, novelCount: 1, publishedCount: 0, costMicros: 0, runningJobs: 0 });
    expect(mine!.wordCount).toBeGreaterThan(0);
    expect(mine!.createdAt).toBeGreaterThan(Date.now() - 60_000);
    expect(JSON.stringify(mine)).not.toContain("sk-test");
    // 没发布过的作品不给看
    expect(await admin.call<AdminNovel[]>("GET", `/admin/authors/${id}/novels`)).toEqual([]);
  });

  test("管理员不写作：作者用的接口一个都不开放，也看不到别人的稿子", async () => {
    const author = await Author.create();
    const { id, chapterId } = await author.novel();
    const admin = await Author.create("admin");
    for (const [method, path, body] of [
      ["GET", "/novels"], ["POST", "/novels", { title: "管理员的书" }], ["GET", `/novels/${id}`], ["GET", `/chapters/${chapterId}`], ["PUT", `/chapters/${chapterId}/body`, { body: "改", baseVersion: 1 }],
      ["GET", `/novels/${id}/bible`], ["GET", `/novels/${id}/context-usage`], ["GET", "/models"], ["GET", "/action-defaults"], ["GET", "/author-settings"], ["GET", "/usage"], ["POST", `/chapters/${chapterId}/generate`, {}],
    ] as const) {
      const res = await admin.raw(method, path, body);
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(await res.json()).toMatchObject({ code: "author_only" });
    }
  });

  test("管理员只有一个：网页上不能再设，用管理员邀请码注册的人接任，原来那位变成普通作者", async () => {
    const first = await Author.create("admin");
    const author = await Author.create();
    const { id } = await me(author);
    expect((await first.raw("PATCH", `/admin/authors/${id}`, { role: "admin" })).status).toBe(400);
    expect(await me(author)).toMatchObject({ role: "author" });
    // 管理员不算作者，列表里没有
    const self = await me(first);
    expect(await row(first, self.id)).toBeUndefined();

    const second = await Author.create("admin");
    expect(await me(second)).toMatchObject({ role: "admin" });
    expect(await me(first)).toMatchObject({ role: "author" });
    expect((await first.raw("GET", "/admin/authors")).status).toBe(403);
    expect((await first.raw("GET", "/novels")).status).toBe(200);
    expect(await row(second, self.id)).toBeDefined();
    expect(await env.DB.prepare("select count(*) as n from user where role = 'admin'").first("n")).toBe(1);
  });

  test("每位作者的用量上限由管理员定，作者看得到、改不了", async () => {
    const boss = await Author.create("admin");
    const { author, chapterId, model, generate, follow } = tools(await Kit.create());
    const modelId = await model("fake-hang");
    const again = () => author.raw("POST", `/chapters/${chapterId}/generate`, { action: "chapter", modelId });
    expect(await boss.call("GET", "/admin/limits")).toEqual({ dailyCostLimitMicros: 5_000_000, maxConcurrentJobs: 3 });
    expect((await author.raw("PATCH", "/admin/limits", { maxConcurrentJobs: 10 })).status).toBe(403);

    await boss.call("PATCH", "/admin/limits", { maxConcurrentJobs: 1 });
    const settings = await author.call("PATCH", "/author-settings", { maxConcurrentJobs: 10, dailyCostLimitMicros: 900_000_000, contextBudget: 8000 });
    expect(settings).toEqual({ contextBudget: 8000, recentChapters: 3, templates: {} });
    expect(await author.call("GET", "/usage")).toMatchObject({ limits: { dailyCostLimitMicros: 5_000_000, maxConcurrentJobs: 1 } });
    const first = await generate({ action: "chapter", modelId });
    const second = await again();
    expect(second.status).toBe(429);
    expect(await second.json()).toMatchObject({ code: "too_many_jobs" });
    await author.call("POST", `/jobs/${first.id}/cancel`);
    await follow(first.id);

    await boss.call("PATCH", "/admin/limits", { dailyCostLimitMicros: 0 });
    expect(await (await again()).json()).toMatchObject({ code: "daily_limit" });
    await boss.call("PATCH", "/admin/limits", { dailyCostLimitMicros: 5_000_000, maxConcurrentJobs: 3 });
  });

  test("停用：马上退出、停掉任务、登不上；恢复后照旧", async () => {
    const admin = await Author.create("admin");
    const { author, chapterId, model, generate } = tools(await Kit.create());
    const { id } = await me(author);
    await author.write(chapterId, "已经发布的内容。");
    const job = await generate({ action: "chapter", modelId: await model("fake-slow") });
    await admin.call("PATCH", `/admin/authors/${id}`, { disabled: true });
    expect((await author.raw("GET", "/me")).status).toBe(401);
    const denied = await login(author.email, "correct horse");
    expect(denied.status).toBe(403);
    expect(await denied.json()).toMatchObject({ code: "ACCOUNT_DISABLED", message: expect.stringContaining("停用") });
    // 密码不对时不透露停用状态
    expect((await login(author.email, "wrong horse")).status).toBe(401);
    await expect.poll(async () => (await row(admin, id))!.runningJobs, { timeout: 5000 }).toBe(0);

    await admin.call("PATCH", `/admin/authors/${id}`, { disabled: false });
    const back = await login(author.email, "correct horse");
    expect(back.status).toBe(200);
    const again = new Author(back.headers.getSetCookie().map((v) => v.split(";")[0]).join("; "), author.email);
    expect(await again.call<Job>("GET", `/jobs/${job.id}`)).toMatchObject({ status: "cancelled" });
    expect((await again.chapter(chapterId)).draft).toBe("已经发布的内容。");
  });

  test("重置密码：旧密码和旧登录都失效", async () => {
    const admin = await Author.create("admin");
    const author = await Author.create();
    const { id } = await me(author);
    const { password } = await admin.call<{ password: string }>("POST", `/admin/authors/${id}/password`);
    expect((await author.raw("GET", "/me")).status).toBe(401);
    expect((await login(author.email, "correct horse")).status).toBe(401);
    expect((await login(author.email, password)).status).toBe(200);
  });

  test("撤下作品：读者看不到，作者不能发布，恢复后回来", async () => {
    const admin = await Author.create("admin");
    const author = await Author.create();
    const novel = await author.novel("要撤下的书");
    const { version } = await author.write(novel.chapterId, "第一段。");
    await author.call("POST", `/chapters/${novel.chapterId}/publish`, { version });
    const { id } = await me(author);
    const [listed] = await admin.call<AdminNovel[]>("GET", `/admin/authors/${id}/novels`);
    expect(listed).toMatchObject({ title: "要撤下的书", publishedCount: 1, blockedAt: null });
    const page = `/n/${listed!.slug}/${novel.chapterId}`;
    expect((await request(page)).status).toBe(200);

    await admin.call("PATCH", `/admin/novels/${novel.id}`, { blocked: true });
    expect((await request(page)).status).toBe(404);
    expect((await request(`/n/${listed!.slug}`)).status).toBe(404);
    expect(await (await request("/n")).text()).not.toContain(listed!.slug);
    expect((await author.raw("POST", `/chapters/${novel.chapterId}/publish`, { version })).status).toBe(403);
    // 作者自己把章节撤了，管理员这边仍然找得到，能恢复
    await author.call("DELETE", `/chapters/${novel.chapterId}/publish`);
    expect(await admin.call<AdminNovel[]>("GET", `/admin/authors/${id}/novels`)).toHaveLength(1);

    await admin.call("PATCH", `/admin/novels/${novel.id}`, { blocked: false });
    await author.call("POST", `/chapters/${novel.chapterId}/publish`, { version });
    expect((await request(page)).status).toBe(200);
  });

  test("删除账号：要核对邮箱，连同作品和任务一起删；动不了管理员自己", async () => {
    const admin = await Author.create("admin");
    const { author, model, generate, novelId } = tools(await Kit.create());
    const { id } = await me(author);
    await generate({ action: "chapter", modelId: await model("fake-slow") });
    expect((await admin.raw("DELETE", `/admin/authors/${id}`, { email: "someone@else.test" })).status).toBe(400);
    await admin.call("DELETE", `/admin/authors/${id}`, { email: author.email });
    expect(await row(admin, id)).toBeUndefined();
    expect((await login(author.email, "correct horse")).status).toBe(401);
    expect((await admin.raw("PATCH", `/admin/novels/${novelId}`, { blocked: true })).status).toBe(404);

    const self = await me(admin);
    for (const [method, path, body] of [["PATCH", "", { disabled: true }], ["DELETE", "", { email: admin.email }], ["POST", "/password", undefined]] as const) {
      expect((await admin.raw(method, `/admin/authors/${self.id}${path}`, body)).status).toBe(404);
    }
    expect(await me(admin)).toMatchObject({ role: "admin" });
  });

  test("邀请码：生成、使用、作废", async () => {
    const admin = await Author.create("admin");
    const { code } = await admin.call<Invite>("POST", "/admin/invites", { note: "给老王" });
    const email = `invited-${code}@ink.test`;
    const register = () => request("/api/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ inviteCode: code, name: "老王", email, password: "correct horse" }) });
    const res = await register();
    expect(res.status).toBe(200);
    const wang = new Author(res.headers.getSetCookie().map((v) => v.split(";")[0]).join("; "), email);
    expect((await admin.call<Invite[]>("GET", "/admin/invites")).find((i) => i.code === code)).toMatchObject({ note: "给老王", usedBy: email, role: "author" });
    expect((await admin.raw("DELETE", `/admin/invites/${code}`)).status).toBe(404);

    const spare = await admin.call<Invite>("POST", "/admin/invites", {});
    await admin.call("DELETE", `/admin/invites/${spare.code}`);
    expect((await admin.call<Invite[]>("GET", "/admin/invites")).some((i) => i.code === spare.code)).toBe(false);

    // 网页上生成的码只能注册作者
    expect(await me(wang)).toMatchObject({ role: "author" });
  });
});
