import { env } from "cloudflare:workers";
import { expect } from "vitest";
import type { Job, JobDetail, JobEvent, Provider } from "../../shared/types";
import { admin, Author } from "./helpers";

export const price = { input: 1, output: 10, cacheRead: 0, cacheWrite: 0 };
const caps = { contextWindow: 200_000, maxOutput: 32_000, thinking: "none", efforts: [], sampling: true };
export const stub = (id: string) => env.JOBS.get(env.JOBS.idFromName(id));
export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 一位作者、一部作品、一章写好了生成单 */
export class Kit {
  readonly key = `sk-test-${crypto.randomUUID()}`;
  constructor(readonly author: Author, readonly novelId: string, readonly chapterId: string) {}

  static async create(): Promise<Kit> {
    const author = await Author.create();
    const { id, chapterId } = await author.novel();
    await author.call("PATCH", `/chapters/${chapterId}`, { brief: { points: ["沈砚赴约", "发现旧印"], characters: [], ending: "指尖停在火漆上", targetWords: 800, extra: "" } });
    return new Kit(author, id, chapterId);
  }

  /** 由管理员接入一个模型，作者拿来用 */
  async model(name: string, protocol: "anthropic" | "openai" = "openai", more: Record<string, unknown> = {}): Promise<string> {
    const boss = await admin();
    const { id } = await boss.call<{ id: string }>("POST", "/admin/providers", {
      name: "假模型", protocol, baseUrl: protocol === "openai" ? "http://model.test/v1" : "http://model.test", region: "auto", apiKey: this.key,
      models: [{ modelName: name, label: name, caps, price, ...more }],
    });
    return (await boss.call<Provider[]>("GET", "/admin/providers")).find((p) => p.id === id)!.models[0]!.id;
  }
  generate = (body: Record<string, unknown>) => this.author.call<Job>("POST", `/chapters/${this.chapterId}/generate`, body);
  job = (id: string) => this.author.call<JobDetail>("GET", `/jobs/${id}`);
  /** 假模型收到过的请求 */
  seen = async () => (await (await fetch(`http://model.test/seen?key=${this.key}`)).json()) as { body: { messages: { role: string; content: string }[]; [k: string]: unknown } }[];

  /** 订阅到结束，返回按事件拼出来的全文和最后状态 */
  async follow(id: string, from = 0, already = "") {
    const res = await this.author.raw("GET", `/jobs/${id}/events?from=${from}`);
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    let text = already;
    const events: JobEvent[] = [];
    let buffer = "";
    for await (const part of res.body!.pipeThrough(new TextDecoderStream())) {
      buffer += part;
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop()!;
      for (const block of blocks) {
        const data = block.split("\n").find((l) => l.startsWith("data: "));
        if (!data) continue;
        const event = JSON.parse(data.slice(6)) as JobEvent;
        events.push(event);
        if (event.type === "text") {
          expect(event.offset).toBe(text.length);
          text += event.text;
        } else if (event.type === "reset") text = event.text;
      }
    }
    const end = events[events.length - 1];
    return { text, events, status: end?.type === "end" ? end.job.status : null };
  }
}

export const tools = (kit: Kit) => ({
  author: kit.author, novelId: kit.novelId, chapterId: kit.chapterId, key: kit.key,
  model: kit.model.bind(kit), follow: kit.follow.bind(kit), generate: kit.generate, job: kit.job, seen: kit.seen,
});
