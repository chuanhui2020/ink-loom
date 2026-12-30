import { env } from "cloudflare:workers";
import { describe, test } from "vitest";
import type { AdminAuthor, ContextPreview, Job, ModelOption, Provider } from "../../shared/types";
import { PROVIDER_PRESETS, relayBaseUrl } from "../../shared/presets";
import { checkBaseUrl } from "../../worker/routes/providers";
import { admin, Author } from "./helpers";
import { Kit, price, tools } from "./kit";

const providerOf = async (modelId: string) => (await (await admin()).call<Provider[]>("GET", "/admin/providers")).find((p) => p.models.some((m) => m.id === modelId))!;

describe.concurrent("供应商和模型", () => {
  test("Key 加密保存，接口只回末四位；换域名要重新填 Key", async ({ expect }) => {
    const boss = await admin();
    const { key, model } = tools(await Kit.create());
    const provider = await providerOf(await model("fake-plain"));
    expect(JSON.stringify(provider)).not.toContain(key);
    expect(provider.keyHint).toBe(`…${key.slice(-4)}`);
    const row = await env.DB.prepare("select key_cipher from ai_providers where id = ?").bind(provider.id).first<{ key_cipher: string }>();
    expect(row!.key_cipher).not.toContain(key);
    const moved = await boss.raw("PATCH", `/admin/providers/${provider.id}`, { baseUrl: "https://elsewhere.test/v1" });
    expect(await moved.json()).toMatchObject({ code: "key_required" });
    expect((await boss.raw("PATCH", `/admin/providers/${provider.id}`, { baseUrl: "ftp://x" })).status).toBe(400);
  });

  test("作者只能选：配置接口一个都进不去，列表里没有地址、Key 和真实模型名", async ({ expect }) => {
    const { author, key, model } = tools(await Kit.create());
    const modelId = await model("fake-plain", "openai", { label: "好用的模型" });
    const { id } = await providerOf(modelId);
    const body = { modelName: "x", label: "x", caps: { contextWindow: 9000, maxOutput: 900, thinking: "none", efforts: [], sampling: true }, price };
    const provider = { name: "自己的", protocol: "openai", baseUrl: "https://mine.test/v1", region: "auto", apiKey: "sk-mine-12345", models: [body] };
    for (const [method, path, data] of [
      ["GET", "/providers"], ["POST", "/providers", provider], ["PATCH", `/providers/${id}`, { name: "改" }], ["DELETE", `/providers/${id}`], ["GET", `/providers/${id}/discover`],
      ["POST", `/providers/${id}/models`, body], ["PUT", `/models/${modelId}`, body], ["DELETE", `/models/${modelId}`], ["POST", `/models/${modelId}/test`], ["GET", "/limits"], ["PATCH", "/limits", {}],
    ] as const) {
      expect((await author.raw(method, `/admin${path}`, data)).status, `/admin ${method} ${path}`).toBe(403);
      expect((await author.raw(method, path, data)).status, `${method} ${path}`).toBe(404);
    }
    const mine = (await author.call<ModelOption[]>("GET", "/models")).find((m) => m.id === modelId)!;
    expect(Object.keys(mine).sort()).toEqual(["caps", "id", "label", "price", "providerName"]);
    expect(mine).toMatchObject({ label: "好用的模型", providerName: "假模型" });
    for (const secret of [key.slice(-4), "model.test", "fake-plain"]) expect(JSON.stringify(mine)).not.toContain(secret);
    // 生成记录里也不带
    const job = await (await author.raw("POST", `/chapters/${(await author.novel()).chapterId}/generate`, { action: "outline", instruction: "雨夜赴约", modelId })).text();
    expect(job).toContain("好用的模型");
    for (const secret of [key.slice(-4), "model.test", "fake-plain"]) expect(job).not.toContain(secret);
  });

  test("测试连接、拉取模型列表", async ({ expect }) => {
    const boss = await admin();
    const { model } = tools(await Kit.create());
    const good = await model("fake-plain");
    expect(await boss.call("POST", `/admin/models/${good}/test`)).toMatchObject({ ok: true, origin: { country: "US", colo: "SJC" } });
    const bad = await model("fake-auth");
    expect(await boss.call("POST", `/admin/models/${bad}/test`)).toMatchObject({ ok: false, message: expect.stringContaining("API Key 无效") });
    expect(await boss.call("GET", `/admin/providers/${(await providerOf(good)).id}/discover`)).toContainEqual(expect.objectContaining({ modelName: "fake-novel" }));
  });

  test("sub2api：一个地址一个 Key 接入 GPT-6.3 Astra，写得出，报错看得懂", async ({ expect }) => {
    const boss = await admin();
    const { follow, generate } = tools(await Kit.create());
    const connect = async (address: string, apiKey: string) => {
      const { caps, label, modelName, price: official } = PROVIDER_PRESETS.find((p) => p.id === "sub2api")!.models[0]!;
      const { id } = await boss.call<{ id: string }>("POST", "/admin/providers", {
        name: "sub2api", protocol: "openai", baseUrl: relayBaseUrl(address), region: "auto", apiKey, models: [{ modelName, label, caps, price: official }],
      });
      const provider = (await boss.call<Provider[]>("GET", "/admin/providers")).find((p) => p.id === id)!;
      return { provider, modelId: provider.models[0]!.id };
    };
    const probe = async (address: string, apiKey: string) => boss.call("POST", `/admin/models/${(await connect(address, apiKey)).modelId}/test`);
    const good = await connect("http://model.test/relay", `sk-${crypto.randomUUID()}`);
    expect(good.provider.baseUrl).toBe("http://model.test/relay/v1");
    expect(await boss.call("POST", `/admin/models/${good.modelId}/test`)).toMatchObject({ ok: true });
    const job = await generate({ action: "chapter", modelId: good.modelId });
    expect(await follow(job.id)).toMatchObject({ status: "done", text: expect.stringContaining("檐角还在滴水") });

    expect(await probe("http://model.test/relay", "sk-bad-key-1234")).toMatchObject({ ok: false, message: expect.stringContaining("Invalid API key") });
    expect(await probe("http://model.test/relay", "sk-poor-key-1234")).toMatchObject({ ok: false, message: expect.stringContaining("余额不足") });
    expect(await probe("http://model.test/relay/dashboard", "sk-any-key-1234")).toMatchObject({ ok: false, message: expect.stringContaining("不是模型接口") });
  });

  test("线上只接受带域名的 https 地址", ({ expect }) => {
    const check = (value: string) => checkBaseUrl({ ALLOW_HTTP_PROVIDERS: "false" } as never, value);
    expect(check("https://api.example.com:8443/v1/")).toBe("https://api.example.com:8443/v1");
    expect(() => check("http://api.example.com/v1")).toThrow("证书");
    expect(() => check("https://1.2.3.4:8080/v1")).toThrow("IP 地址");
    expect(() => check("https://[::1]/v1")).toThrow("IP 地址");
  });

  test("预览就是实际发送的内容", async ({ expect }) => {
    const { author, chapterId, novelId, model, generate, seen, follow } = tools(await Kit.create());
    const modelId = await model("fake-plain");
    await author.call("PATCH", `/novels/${novelId}`, { settings: { outline: "旧印案牵出十年前的沉船。" } });
    const preview = await author.call<ContextPreview>("POST", `/chapters/${chapterId}/context`, { action: "chapter", modelId, excludes: ["outline:novel"] });
    expect(preview.items.find((i) => i.key === "outline:novel")).toMatchObject({ included: false, reason: "excluded" });
    const created = await generate({ action: "chapter", modelId, excludes: ["outline:novel"] });
    await follow(created.id);
    const sent = (await seen())[0]!.body.messages;
    for (const item of preview.items.filter((i) => i.included)) expect(sent.map((m) => m.content).join("\n\n")).toContain(item.text);
    expect(JSON.stringify(sent)).not.toContain("沉船");
  });
});

// 下面几条看的是全站有哪些模型，不能和别的测试同时跑
describe("全站共用", () => {
  const clear = async () => {
    const boss = await admin();
    for (const p of await boss.call<Provider[]>("GET", "/admin/providers")) await boss.call("DELETE", `/admin/providers/${p.id}`);
  };

  test("默认模型：没设时辅助动作用便宜的；别人的任务碰不到，各选各的", async ({ expect }) => {
    await clear();
    const { author, chapterId, model, generate, seen, follow } = tools(await Kit.create());
    await model("fake-plain", "openai", { label: "贵", price: { ...price, output: 50 } });
    const cheap = await model("fake-plain", "openai", { label: "便宜", price: { ...price, output: 1 } });
    await author.write(chapterId, "雨停了。");
    expect((await generate({ action: "summarize" })).modelLabel).toBe("便宜");
    expect((await generate({ action: "chapter" })).modelLabel).toBe("贵");
    await author.call("PUT", "/action-defaults/chapter", { modelId: cheap, params: { temperature: 1.2 } });
    const mine = await generate({ action: "chapter" });
    expect(mine.modelLabel).toBe("便宜");
    await follow(mine.id);
    expect((await seen()).at(-1)!.body.temperature).toBe(1.2);

    const other = await Author.create();
    for (const [method, path] of [
      ["GET", `/jobs/${mine.id}`], ["GET", `/jobs/${mine.id}?view=manifest`], ["GET", `/jobs/${mine.id}?view=result`],
      ["GET", `/jobs/${mine.id}/events`], ["POST", `/jobs/${mine.id}/cancel`], ["GET", `/chapters/${chapterId}/jobs`],
      ["GET", `/novels/${mine.novelId}/context-usage`],
    ] as const) {
      expect((await other.raw(method, path)).status).toBe(404);
    }
    // 同一个模型谁都能选，各人的默认互不影响
    expect((await other.call<ModelOption[]>("GET", "/models")).map((m) => m.label)).toEqual(["贵", "便宜"]);
    expect(await other.call("GET", "/action-defaults")).toEqual([]);
    expect((await other.raw("PUT", "/action-defaults/chapter", { modelId: "没有这个" })).status).toBe(404);
  });

  test("管理员撤下模型：作者的默认跟着清掉，再点会提示换一个；一个都没有时请作者找管理员", async ({ expect }) => {
    await clear();
    const { author, chapterId, model, follow, generate } = tools(await Kit.create());
    const [gone, kept] = [await model("fake-plain", "openai", { label: "撤下的" }), await model("fake-plain", "openai", { label: "留下的" })];
    await author.call("PUT", "/action-defaults/chapter", { modelId: gone });
    const before = await generate({ action: "chapter" });
    expect(before.modelLabel).toBe("撤下的");
    await follow(before.id);
    await (await admin()).call("DELETE", `/admin/models/${gone}`);
    expect(await author.call("GET", "/action-defaults")).toEqual([]);
    const denied = await author.raw("POST", `/chapters/${chapterId}/generate`, { action: "chapter", modelId: gone });
    expect(await denied.json()).toMatchObject({ code: "model_gone" });
    // 用撤下的模型写过的稿子还在，重新生成时改用剩下的
    const again = await author.call<Job>("POST", `/jobs/${before.id}/again`, { mode: "regenerate" });
    expect(again).toMatchObject({ modelId: kept, modelLabel: "留下的" });
    await follow(again.id);
    await clear();
    const none = await author.raw("POST", `/chapters/${chapterId}/generate`, { action: "chapter" });
    expect(none.status).toBe(409);
    expect(await none.json()).toMatchObject({ code: "no_model", message: expect.stringContaining("管理员") });
  });

  test("换管理员、删掉原来的管理员账号，模型都还在，能接着用", async ({ expect }) => {
    await clear();
    const first = await admin();
    const { author, model, generate, follow } = tools(await Kit.create());
    const modelId = await model("fake-plain");
    const second = await Author.create("admin");
    const old = (await second.call<AdminAuthor[]>("GET", "/admin/authors")).find((a) => a.email === first.email)!;
    await second.call("DELETE", `/admin/authors/${old.id}`, { email: first.email });
    expect(await second.call<Provider[]>("GET", "/admin/providers")).toHaveLength(1);
    const job = await generate({ action: "chapter", modelId });
    expect((await follow(job.id)).status).toBe("done");
    expect(await author.call<Job>("GET", `/jobs/${job.id}`)).toMatchObject({ status: "done", error: null });
  });
});
