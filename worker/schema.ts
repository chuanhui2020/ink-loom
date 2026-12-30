import { sql } from "drizzle-orm";
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type {
  Action, ActionDefault, BibleKind, ChapterBrief, Disposition, FailureKind, FailureOutcome, FailureSource, JobAnchor, JobStatus, ModelCaps, ModelParams,
  ModelPrice, NovelSettings, Protocol, Region, Role, SnapshotReason, AuthorSettings, JobUsage, StoryChange, SummaryResult,
} from "../shared/types";
import type { ContextManifest, ModelSnapshot } from "./ai/types";

const stamp = (name: string) => integer(name, { mode: "timestamp_ms" });
const now = sql`(unixepoch('subsec') * 1000)`;

// ---------- 鉴权（字段由 Better Auth 决定） ----------

export const user = sqliteTable("user", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  email: text("email").notNull().unique(),
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull().default(false),
  image: text("image"),
  createdAt: stamp("created_at").notNull().default(now),
  updatedAt: stamp("updated_at").notNull().default(now),
  /** 下面两项只由管理接口改，注册和修改资料的接口碰不到 */
  role: text("role").$type<Role>().notNull().default("author"),
  disabledAt: integer("disabled_at"),
});

export const session = sqliteTable(
  "session",
  {
    id: text("id").primaryKey(),
    expiresAt: stamp("expires_at").notNull(),
    token: text("token").notNull().unique(),
    createdAt: stamp("created_at").notNull().default(now),
    updatedAt: stamp("updated_at").notNull().default(now),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
  },
  (t) => [index("session_user").on(t.userId)],
);

export const account = sqliteTable(
  "account",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: stamp("access_token_expires_at"),
    refreshTokenExpiresAt: stamp("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: stamp("created_at").notNull().default(now),
    updatedAt: stamp("updated_at").notNull().default(now),
  },
  (t) => [index("account_user").on(t.userId)],
);

export const verification = sqliteTable(
  "verification",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: stamp("expires_at").notNull(),
    createdAt: stamp("created_at").notNull().default(now),
    updatedAt: stamp("updated_at").notNull().default(now),
  },
  (t) => [index("verification_identifier").on(t.identifier)],
);

export const rateLimit = sqliteTable("rate_limit", {
  id: text("id").primaryKey(),
  key: text("key").notNull().unique(),
  count: integer("count").notNull(),
  lastRequest: integer("last_request").notNull(),
});

export const invites = sqliteTable("invites", {
  code: text("code").primaryKey(),
  note: text("note").notNull().default(""),
  createdAt: integer("created_at").notNull(),
  usedAt: integer("used_at"),
  usedBy: text("used_by"),
  /** 用这个码注册的人是什么身份 */
  role: text("role").$type<Role>().notNull().default("author"),
});

export const authorSettings = sqliteTable("author_settings", {
  authorId: text("author_id").primaryKey().references(() => user.id, { onDelete: "cascade" }),
  settings: text("settings", { mode: "json" }).$type<Partial<AuthorSettings>>().notNull(),
});

/** 全站设置，由管理员管。目前只有一条：limits */
export const siteSettings = sqliteTable("site_settings", {
  key: text("key").primaryKey(),
  value: text("value", { mode: "json" }).$type<unknown>().notNull(),
});

// ---------- 作品 ----------

export const novels = sqliteTable(
  "novels",
  {
    id: text("id").primaryKey(),
    authorId: text("author_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    slug: text("slug").notNull().unique(),
    intro: text("intro").notNull().default(""),
    settings: text("settings", { mode: "json" }).$type<Partial<NovelSettings>>().notNull().default({}),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
    /** 被管理员撤下的时间。撤下期间读者看不到，作者也不能发布 */
    blockedAt: integer("blocked_at"),
  },
  (t) => [index("novels_author").on(t.authorId, t.updatedAt)],
);

export const volumes = sqliteTable(
  "volumes",
  {
    id: text("id").primaryKey(),
    novelId: text("novel_id").notNull().references(() => novels.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    position: integer("position").notNull(),
    outline: text("outline").notNull().default(""),
    summary: text("summary").notNull().default(""),
    summaryEdited: integer("summary_edited", { mode: "boolean" }).notNull().default(false),
    summaryAt: integer("summary_at"),
    /** 卷内的章节、顺序变动或章摘要被移除时递增。旧卷摘要保留给作者核对，版本一致才可用于后文。 */
    orderVersion: integer("order_version").notNull().default(0),
    summaryOrderVersion: integer("summary_order_version").notNull().default(0),
  },
  (t) => [index("volumes_novel").on(t.novelId, t.position)],
);

export const chapters = sqliteTable(
  "chapters",
  {
    id: text("id").primaryKey(),
    novelId: text("novel_id").notNull().references(() => novels.id, { onDelete: "cascade" }),
    volumeId: text("volume_id").notNull().references(() => volumes.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    position: integer("position").notNull(),
    version: integer("version").notNull().default(1),
    wordCount: integer("word_count").notNull().default(0),
    summary: text("summary").notNull().default(""),
    summaryVersion: integer("summary_version"),
    summaryEdited: integer("summary_edited", { mode: "boolean" }).notNull().default(false),
    summaryAt: integer("summary_at"),
    brief: text("brief", { mode: "json" }).$type<Partial<ChapterBrief>>().notNull().default({}),
    publishedAt: integer("published_at"),
    publishedVersion: integer("published_version"),
    publishedTitle: text("published_title"),
    publishedWordCount: integer("published_word_count"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("chapters_novel").on(t.novelId), index("chapters_volume").on(t.volumeId, t.position)],
);

/** 一章一行。按目录顺序回放；revision 防止并发生成盖掉手改的记录。 */
export const chapterStory = sqliteTable("chapter_story", {
  chapterId: text("chapter_id").primaryKey().references(() => chapters.id, { onDelete: "cascade" }),
  revision: integer("revision").notNull(),
  changes: text("changes", { mode: "json" }).$type<StoryChange[]>().notNull(),
});

/** 正文和章节信息分开放，列目录时不用读正文 */
export const chapterBodies = sqliteTable("chapter_bodies", {
  chapterId: text("chapter_id").primaryKey().references(() => chapters.id, { onDelete: "cascade" }),
  draft: text("draft").notNull().default(""),
  published: text("published"),
});

export const chapterSnapshots = sqliteTable(
  "chapter_snapshots",
  {
    id: text("id").primaryKey(),
    chapterId: text("chapter_id").notNull().references(() => chapters.id, { onDelete: "cascade" }),
    reason: text("reason").$type<SnapshotReason>().notNull(),
    body: text("body").notNull(),
    wordCount: integer("word_count").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("snapshots_chapter").on(t.chapterId, t.createdAt)],
);

export const bibleEntries = sqliteTable(
  "bible_entries",
  {
    id: text("id").primaryKey(),
    novelId: text("novel_id").notNull().references(() => novels.id, { onDelete: "cascade" }),
    kind: text("kind").$type<BibleKind>().notNull(),
    name: text("name").notNull(),
    aliases: text("aliases", { mode: "json" }).$type<string[]>().notNull().default([]),
    content: text("content").notNull().default(""),
    pinned: integer("pinned", { mode: "boolean" }).notNull().default(false),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (t) => [index("bible_novel").on(t.novelId, t.kind)],
);

// ---------- 模型与任务 ----------

/** 全站共用，由管理员配置。不记在哪个账号名下，换管理员或删账号都不影响 */
export const aiProviders = sqliteTable("ai_providers", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  protocol: text("protocol").$type<Protocol>().notNull(),
  baseUrl: text("base_url").notNull(),
  region: text("region").$type<Region>().notNull(),
  keyCipher: text("key_cipher").notNull(),
  keyHint: text("key_hint").notNull(),
  createdAt: integer("created_at").notNull(),
});

export const aiModels = sqliteTable(
  "ai_models",
  {
    id: text("id").primaryKey(),
    providerId: text("provider_id").notNull().references(() => aiProviders.id, { onDelete: "cascade" }),
    modelName: text("model_name").notNull(),
    label: text("label").notNull(),
    caps: text("caps", { mode: "json" }).$type<ModelCaps>().notNull(),
    price: text("price", { mode: "json" }).$type<ModelPrice>().notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (t) => [index("models_provider").on(t.providerId)],
);

export const actionDefaults = sqliteTable(
  "action_defaults",
  {
    authorId: text("author_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    action: text("action").$type<ActionDefault["action"]>().notNull(),
    modelId: text("model_id").notNull().references(() => aiModels.id, { onDelete: "cascade" }),
    params: text("params", { mode: "json" }).$type<ModelParams>().notNull().default({}),
  },
  (t) => [primaryKey({ columns: [t.authorId, t.action] })],
);

export const generationJobs = sqliteTable(
  "generation_jobs",
  {
    id: text("id").primaryKey(),
    authorId: text("author_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    novelId: text("novel_id").notNull().references(() => novels.id, { onDelete: "cascade" }),
    chapterId: text("chapter_id").references(() => chapters.id, { onDelete: "cascade" }),
    volumeId: text("volume_id").references(() => volumes.id, { onDelete: "cascade" }),
    groupId: text("group_id").notNull(),
    action: text("action").$type<Action>().notNull(),
    modelId: text("model_id"),
    model: text("model", { mode: "json" }).$type<ModelSnapshot>().notNull(),
    /** 发起时的请求，换模型重新生成和断点续写时照用 */
    request: text("request", { mode: "json" }).$type<unknown>().notNull(),
    manifest: text("manifest", { mode: "json" }).$type<ContextManifest>().notNull(),
    anchor: text("anchor", { mode: "json" }).$type<JobAnchor>(),
    status: text("status").$type<JobStatus>().notNull(),
    summaryResult: text("summary_result").$type<SummaryResult>(),
    disposition: text("disposition").$type<Disposition>().notNull(),
    text: text("text").notNull().default(""),
    wordCount: integer("word_count").notNull().default(0),
    targetWords: integer("target_words"),
    usage: text("usage", { mode: "json" }).$type<JobUsage>().notNull(),
    usageEstimated: integer("usage_estimated", { mode: "boolean" }).notNull().default(false),
    costMicros: integer("cost_micros").notNull().default(0),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
    finishedAt: integer("finished_at"),
  },
  (t) => [
    index("jobs_novel").on(t.novelId, t.createdAt),
    index("jobs_chapter").on(t.chapterId, t.disposition),
    index("jobs_author_status").on(t.authorId, t.status),
  ],
);

/** 每次失败的模型调用，给管理员查。自己带着模型和供应商的名字，那边删了改了也看得懂 */
export const failures = sqliteTable(
  "failures",
  {
    id: text("id").primaryKey(),
    createdAt: integer("created_at").notNull(),
    source: text("source").$type<FailureSource>().notNull(),
    kind: text("kind").$type<FailureKind>().notNull(),
    message: text("message").notNull(),
    detail: text("detail").notNull().default(""),
    httpStatus: integer("http_status"),
    requestId: text("request_id"),
    outcome: text("outcome").$type<FailureOutcome>().notNull(),
    authorId: text("author_id").references(() => user.id, { onDelete: "set null" }),
    /** 不设外键：作品删了，失败记录还在 */
    jobId: text("job_id"),
    action: text("action").$type<Action>(),
    providerName: text("provider_name").notNull(),
    modelLabel: text("model_label"),
  },
  (t) => [index("failures_time").on(t.createdAt)],
);

export const usageDaily = sqliteTable(
  "usage_daily",
  {
    authorId: text("author_id").notNull().references(() => user.id, { onDelete: "cascade" }),
    /** UTC 日期，YYYY-MM-DD */
    date: text("date").notNull(),
    modelLabel: text("model_label").notNull(),
    jobs: integer("jobs").notNull().default(0),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    costMicros: integer("cost_micros").notNull().default(0),
  },
  (t) => [primaryKey({ columns: [t.authorId, t.date, t.modelLabel] })],
);
