import { env, exports } from "cloudflare:workers";
import type { ChapterDetail, NovelDetail } from "../../shared/types";

export const ORIGIN = "https://ink.test";
export const request = (path: string, init?: RequestInit) =>
  (exports as unknown as { default: Fetcher }).default.fetch(`${ORIGIN}${path}`, { redirect: "manual", ...init });

let seq = 0;
export async function newInvite(role: "author" | "admin" = "author"): Promise<string> {
  const code = `invite${Date.now()}${seq++}`;
  await env.DB.prepare("insert into invites (code, created_at, role) values (?, ?, ?)").bind(code, Date.now(), role).run();
  return code;
}

/** 全站只有一位管理员，同一个文件里的测试共用。新注册的管理员会接任 */
let boss: Promise<Author> | null = null;
export const admin = () => (boss ??= Author.create("admin"));

export class Author {
  constructor(readonly cookie: string, readonly email: string) {}

  static async create(role: "author" | "admin" = "author"): Promise<Author> {
    const email = `author${Date.now()}-${seq++}@ink.test`;
    const res = await request("/api/register", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ inviteCode: await newInvite(role), name: "测试作者", email, password: "correct horse" }),
    });
    if (!res.ok) throw new Error(`register failed: ${res.status} ${await res.text()}`);
    const cookie = res.headers.getSetCookie().map((v) => v.split(";")[0]).join("; ");
    const author = new Author(cookie, email);
    if (role === "admin") boss = Promise.resolve(author);
    return author;
  }

  raw(method: string, path: string, body?: unknown): Promise<Response> {
    return request(`/api${path}`, {
      method,
      headers: { cookie: this.cookie, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
  }

  async call<T = unknown>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await this.raw(method, path, body);
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${path} -> ${res.status} ${text}`);
    return (text ? JSON.parse(text) : undefined) as T;
  }

  async novel(title = "长夜行") {
    const { id, chapterId } = await this.call<{ id: string; chapterId: string }>("POST", "/novels", { title });
    return { id, chapterId };
  }
  detail = (id: string) => this.call<NovelDetail>("GET", `/novels/${id}`);
  chapter = (id: string) => this.call<ChapterDetail>("GET", `/chapters/${id}`);
  async write(chapterId: string, body: string) {
    const { chapter } = await this.chapter(chapterId);
    return this.call<{ version: number }>("PUT", `/chapters/${chapterId}/body`, { body, baseVersion: chapter.version });
  }
}
