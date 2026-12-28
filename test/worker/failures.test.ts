import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vitest";
import type { AdminAuthor, AdminFailure, AdminFailures, Provider } from "../../shared/types";
import { admin } from "./helpers";
import { Kit, price, sleep, stub, tools } from "./kit";

const read = async (query = "") => (await admin()).call<AdminFailures>("GET", `/admin/failures${query}`);
const of = async (jobId: string) => (await read()).rows.filter((r) => r.jobId === jobId);
const caps = { contextWindow: 200_000, maxOutput: 32_000, thinking: "none", efforts: [], sampling: true };
/** 按 sub2api 的方式接入，Key 决定它回什么 */
const relay = async (apiKey: string, path = "/relay/v1") => {
  const boss = await admin();
  const { id } = await boss.call<{ id: string }>("POST", "/admin/providers", { name: "sub2api", protocol: "openai", baseUrl: `http://model.test${path}`, region: "auto", apiKey, models: [{ modelName: "gpt-6.3-astra", label: "GPT-6.3 Astra", caps, price }] });
  return { id, modelId: (await boss.call<Provider[]>("GET", "/admin/providers")).find((p) => p.id === id)!.models[0]!.id };
};

describe("失败记录", () => {
  test("自动重试后写成的也记，标明写成了；作者那边没有报错", async () => {
    const { generate, model, follow, job } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-flaky") });
    await follow(created.id);
    expect(await job(created.id)).toMatchObject({ status: "done", error: null });
    const rows = await of(created.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ source: "job", kind: "transient", outcome: "recovered", httpStatus: 503, action: "chapter", authorName: "测试作者", providerName: "假模型", modelLabel: "fake-flaky" });
    expect(rows[0]!.message).toContain("temporarily unavailable");
    expect(rows[0]!.createdAt).toBeGreaterThan(Date.now() - 60_000);
  });

  test("sub2api 的报错：原文、状态码、请求编号都在，Key 抹掉；作者看不到，也进不来", async () => {
    const { author, generate, follow, job } = tools(await Kit.create());
    const key = `sk-echo-${crypto.randomUUID()}`;
    const created = await generate({ action: "chapter", modelId: (await relay(key)).modelId });
    await follow(created.id);
    const [row] = await of(created.id);
    expect(row).toMatchObject({ kind: "auth", outcome: "failed", httpStatus: 401, requestId: "req-relay-1", providerName: "sub2api", modelLabel: "GPT-6.3 Astra" });
    expect(row!.detail).toContain("API_KEY_DISABLED");
    expect(row!.detail).toContain(key.slice(-4));
    expect(await env.DB.prepare("select count(*) as n from failures where message like ?1 or detail like ?1").bind(`%${key}%`).first("n")).toBe(0);
    const seen = (await job(created.id)).error!;
    expect(seen).toContain("请告诉管理员");
    expect(seen).not.toContain("disabled");
    expect((await author.raw("GET", "/admin/failures")).status).toBe(403);
  });

  test("写到一半报错、状态码 200 的报错也认得", async () => {
    const { generate, model, follow, job } = tools(await Kit.create());
    const late = await generate({ action: "chapter", modelId: await model("fake-late-error") });
    await follow(late.id);
    expect((await job(late.id)).status).toBe("interrupted");
    const [row] = await of(late.id);
    expect(row).toMatchObject({ kind: "transient", outcome: "partial", httpStatus: 200 });
    expect(row!.message).toContain("厂商写到一半报错");
    expect(row!.detail).toContain("upstream stream error");

    const fake = await generate({ action: "chapter", modelId: await model("fake-json-error") });
    await follow(fake.id);
    expect((await job(fake.id)).error).toBe("厂商没有接受这次请求。请告诉管理员，或先换一个模型");
    expect((await of(fake.id))[0]).toMatchObject({ kind: "bad_request", outcome: "failed", httpStatus: 200, detail: expect.stringContaining("not available in this group") });
  });

  test("管理员的测试和拉取模型列表失败也记；网页只留文字", async () => {
    const boss = await admin();
    const bad = await relay("sk-poor-key-1234");
    await boss.call("POST", `/admin/models/${bad.modelId}/test`);
    expect((await boss.raw("GET", `/admin/providers/${bad.id}/discover`)).status).toBe(502);
    const rows = (await read()).rows.filter((r) => r.source !== "job");
    expect(rows.map((r) => [r.source, r.kind, r.httpStatus, r.authorName])).toEqual([["discover", "not_found", 200, null], ["test", "quota", 403, null]]);
    expect(rows[0]!.detail).toBe("Console");
  });

  test("服务重启算一次；作者自己停掉不算", async () => {
    const { author, generate, model, follow } = tools(await Kit.create());
    const modelId = await model("fake-hang");
    const killed = await generate({ action: "chapter", modelId });
    await sleep(1500);
    await runInDurableObject(stub(killed.id), (_, state) => state.abort("模拟崩溃")).catch(() => {});
    await runDurableObjectAlarm(stub(killed.id));
    expect(await of(killed.id)).toMatchObject([{ kind: "interrupted", outcome: "partial", httpStatus: null }]);

    const stopped = await generate({ action: "chapter", modelId });
    await sleep(500);
    await author.call("POST", `/jobs/${stopped.id}/cancel`);
    await follow(stopped.id);
    expect(await of(stopped.id)).toEqual([]);
  });

  test("登记了却一直没有动静的任务也记，看几次都只算一条", async () => {
    const { author, novelId, generate, model, follow } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-plain") });
    await follow(created.id);
    const ghost = `ghost-${created.id}`;
    await env.DB.prepare("update generation_jobs set id = ?, status = 'running', created_at = ? where id = ?").bind(ghost, Date.now() - 46 * 60_000, created.id).run();
    await Promise.all([author.call("GET", `/novels/${novelId}/jobs`), author.call("GET", `/novels/${novelId}/jobs`)]);
    expect(await of(ghost)).toMatchObject([{ kind: "interrupted", outcome: "failed", authorName: "测试作者" }]);
  });

  test("删掉作者，记录还在，只是不写是谁", async () => {
    const boss = await admin();
    const { author, generate, model, follow } = tools(await Kit.create());
    const created = await generate({ action: "chapter", modelId: await model("fake-auth") });
    await follow(created.id);
    const { id } = (await boss.call<AdminAuthor[]>("GET", "/admin/authors")).find((a) => a.email === author.email)!;
    await boss.call("DELETE", `/admin/authors/${id}`, { email: author.email });
    expect(await of(created.id)).toMatchObject([{ kind: "auth", authorName: null }]);
  });

  test("翻页、按原因筛选、只看没写成的、最近 24 小时；超过 90 天的自动清掉", async () => {
    await env.DB.prepare("delete from failures").run();
    const now = Date.now();
    const add = env.DB.prepare("insert into failures (id, created_at, source, kind, message, outcome, provider_name) values (?, ?, 'job', ?, '', ?, 'x')");
    // 有几条时间完全相同，翻页不能漏也不能重
    await env.DB.batch(Array.from({ length: 60 }, (_, i) => add.bind(`f${String(i).padStart(2, "0")}`, now - Math.floor(i / 7) * 1000, i % 2 ? "quota" : "transient", i % 3 ? "recovered" : "failed")));
    await env.DB.batch([add.bind("yesterday", now - 25 * 3_600_000, "auth", "failed"), add.bind("ancient", now - 91 * 86_400_000, "auth", "failed")]);
    const first = await read();
    expect(first.rows).toHaveLength(50);
    expect(first.recent).toEqual({ total: 60, lost: 20 });
    const second = await read(`?before=${first.next}`);
    expect(second.next).toBeNull();
    const ids = [...first.rows, ...second.rows].map((r: AdminFailure) => r.id);
    expect(new Set(ids).size).toBe(62);
    expect((await read("?kind=auth")).rows.map((r) => r.id)).toEqual(["yesterday", "ancient"]);
    const lost = (await read("?lost=1&kind=quota")).rows;
    expect(lost).toHaveLength(10);
    expect(lost.every((r) => r.kind === "quota" && r.outcome === "failed")).toBe(true);
    expect((await read("?kind=乱写&before=乱写")).rows).toHaveLength(50);

    const { modelId } = await relay("sk-bad-key-1234");
    await (await admin()).call("POST", `/admin/models/${modelId}/test`);
    expect((await read("?kind=auth")).rows.map((r) => r.id)).toEqual([expect.any(String), "yesterday"]);
    expect((await read()).rows.some((r) => r.id === "ancient")).toBe(false);
  });
});
