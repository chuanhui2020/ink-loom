import { and, asc, desc, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { Hono } from "hono";
import { html, raw } from "hono/html";
import { proseToHtml } from "../shared/prose";
import { type AppEnv, type Db, getDb } from "./lib";
import { chapterBodies, chapters, novels, user, volumes } from "./schema";

/** 读者页：服务端直接出 HTML。这里只查发布版字段，绝不碰草稿。 */

type Html = ReturnType<typeof html>;

const page = (title: string, description: string, body: Html) => html`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<meta name="description" content="${description}">
<meta property="og:title" content="${title}">
<meta property="og:description" content="${description}">
<link rel="icon" href="/icon.svg" type="image/svg+xml">
<link rel="stylesheet" href="/reader.css">
<script src="/reader.js"></script>
</head>
<body>${body}</body>
</html>`;

const words = (n: number) => (n >= 10000 ? `${(n / 10000).toFixed(1)} 万字` : `${n.toLocaleString("en-US")} 字`);
/** 每页顶上同一条栏，往下读时跟着走：左边回上一层，右边是看着舒服的几个开关 */
const bar = (left: Html, sizes = false) => html`<header class="bar"><div class="bar-in">${left}
<div class="tools">${sizes ? html`<button type="button" data-size="-1" aria-label="缩小字号">字小</button><button type="button" data-size="1" aria-label="放大字号">字大</button>` : ""}<button type="button" data-theme-toggle>深色</button></div></div></header>`;
const back = (href: string, text: string) =>
  html`<a class="back" href="${href}"><svg viewBox="0 0 24 24" width="18" height="18" aria-hidden="true"><path d="M15 5l-7 7 7 7" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></svg><span>${text}</span></a>`;
const date = (t: number) =>
  new Date(t).toLocaleDateString("zh-CN", { timeZone: "Asia/Shanghai", year: "numeric", month: "long", day: "numeric" });
const brief = (text: string) => text.replace(/\s+/g, " ").trim().slice(0, 120);

const missing = () =>
  page("没有找到", "页面不存在", html`${bar(back("/n", "全部作品"))}<main class="paper"><h1>没有找到这一页</h1><p>它可能还没发布，或者已经撤下。</p><p><a href="/n">回到作品列表</a></p></main>`);

const publishedNovel = async (db: Db, slug: string) => {
  const [row] = await db
    .select({ id: novels.id, title: novels.title, slug: novels.slug, intro: novels.intro, author: user.name })
    .from(novels)
    .innerJoin(user, eq(user.id, novels.authorId))
    .where(and(eq(novels.slug, slug), isNull(novels.blockedAt)));
  return row;
};

const publishedChapters = (db: Db, novelId: string) =>
  db
    .select({
      id: chapters.id,
      title: sql<string>`coalesce(${chapters.publishedTitle}, ${chapters.title})`,
      words: sql<number>`coalesce(${chapters.publishedWordCount}, 0)`,
      publishedAt: sql<number>`${chapters.publishedAt}`,
      volumeId: volumes.id,
      volume: volumes.title,
    })
    .from(chapters)
    .innerJoin(volumes, eq(volumes.id, chapters.volumeId))
    .where(and(eq(chapters.novelId, novelId), isNotNull(chapters.publishedAt)))
    .orderBy(asc(volumes.position), asc(chapters.position));

export const readerRoutes = new Hono<AppEnv>()
  .use(async (c, next) => {
    await next();
    c.header(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'self'; script-src 'self'; img-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
    );
    c.header("X-Content-Type-Options", "nosniff");
    c.header("Referrer-Policy", "strict-origin-when-cross-origin");
    // 重新发布后读者刷新就能看到，不让浏览器留旧页面
    c.header("Cache-Control", "no-cache");
  })
  .get("/", async (c) => {
    const rows = await getDb(c.env)
      .select({
        title: novels.title,
        slug: novels.slug,
        intro: novels.intro,
        author: user.name,
        count: sql<number>`count(*)`,
        words: sql<number>`coalesce(sum(${chapters.publishedWordCount}), 0)`,
        latest: sql<number>`max(${chapters.publishedAt})`,
      })
      .from(chapters)
      .innerJoin(novels, eq(novels.id, chapters.novelId))
      .innerJoin(user, eq(user.id, novels.authorId))
      .where(and(isNotNull(chapters.publishedAt), isNull(novels.blockedAt)))
      .groupBy(novels.id)
      .orderBy(desc(sql`max(${chapters.publishedAt})`))
      .limit(200);
    return c.html(
      page(
        "InkLoom 作品",
        "在 InkLoom 上连载的小说",
        html`${bar(html`<span class="brand">InkLoom</span><a class="entry" href="/studio">作者入口</a>`)}
<main class="catalog">
<h1>正在连载</h1>
${rows.length === 0 ? html`<p class="quiet">还没有作品发布。</p>` : ""}
<ul class="books">${rows.map(
          (n) => html`<li><h2><a href="/n/${n.slug}">${n.title}</a></h2>
<p class="meta">${n.author}，${n.count} 章，${words(n.words)}</p>
${n.intro ? html`<p class="intro">${brief(n.intro)}</p>` : ""}
<p class="meta when">${date(n.latest)}更新</p></li>`,
        )}</ul>
</main>`,
      ),
    );
  })
  .get("/:slug", async (c) => {
    const db = getDb(c.env);
    const novel = await publishedNovel(db, c.req.param("slug"));
    const list = novel ? await publishedChapters(db, novel.id) : [];
    if (!novel || list.length === 0) return c.html(missing(), 404);
    const groups: { id: string; title: string; items: typeof list }[] = [];
    for (const ch of list) {
      const last = groups[groups.length - 1];
      if (last?.id === ch.volumeId) last.items.push(ch);
      else groups.push({ id: ch.volumeId, title: ch.volume, items: [ch] });
    }
    const total = list.reduce((sum, ch) => sum + ch.words, 0);
    return c.html(
      page(
        `${novel.title} - ${novel.author}`,
        brief(novel.intro) || novel.title,
        html`${bar(back("/n", "全部作品"))}
<main class="paper book">
<div class="about">
<h1>${novel.title}</h1>
<p class="meta">${novel.author}，${list.length} 章，${words(total)}</p>
${novel.intro.split(/\n+/).filter((p) => p.trim()).map((p) => html`<p class="intro">${p}</p>`)}
<p><a class="start" href="/n/${novel.slug}/${list[0]!.id}" data-novel="${novel.slug}">开始阅读</a></p>
</div>
<div class="contents">
<h2 class="contents-title">目录</h2>
${groups.map(
          (g) => html`<section class="toc">${groups.length > 1 ? html`<h3>${g.title}</h3>` : ""}
<ol>${g.items.map((ch) => html`<li><a href="/n/${novel.slug}/${ch.id}">${ch.title}</a><span>${date(ch.publishedAt)}</span></li>`)}</ol></section>`,
        )}
</div>
</main>`,
      ),
    );
  })
  .get("/:slug/:chapterId", async (c) => {
    const db = getDb(c.env);
    const novel = await publishedNovel(db, c.req.param("slug"));
    const list = novel ? await publishedChapters(db, novel.id) : [];
    const at = list.findIndex((ch) => ch.id === c.req.param("chapterId"));
    if (!novel || at < 0) return c.html(missing(), 404);
    const chapter = list[at]!;
    const body = await db.query.chapterBodies.findFirst({
      where: eq(chapterBodies.chapterId, chapter.id),
      columns: { published: true },
    });
    const prev = list[at - 1];
    const next = list[at + 1];
    const link = (id: string) => `/n/${novel.slug}/${id}`;
    const nav = html`<nav class="turn">
${prev ? html`<a href="${link(prev.id)}" rel="prev"><small>上一章</small><b>${prev.title}</b></a>` : html`<span><small>已是第一章</small></span>`}
${next ? html`<a href="${link(next.id)}" rel="next"><small>下一章</small><b>${next.title}</b></a>` : html`<span><small>已是最新章</small></span>`}
<a class="up" href="/n/${novel.slug}">回到目录</a>
</nav>`;
    return c.html(
      page(
        `${chapter.title} - ${novel.title}`,
        `${novel.title}，${novel.author}著`,
        html`${bar(back(`/n/${novel.slug}`, novel.title), true)}
<main class="paper chapter" data-novel="${novel.slug}" data-chapter="${chapter.id}">
<h1>${chapter.title}</h1>
<p class="meta">${chapter.volume}，${words(chapter.words)}</p>
<article>${raw(proseToHtml(body?.published ?? ""))}</article>
${nav}
</main>`,
      ),
    );
  });
