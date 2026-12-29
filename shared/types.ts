/** 前后端共用的数据形状。 */

export type Role = "author" | "admin";
/** 管理员看到的作者。只有账号和统计，没有草稿和 API Key */
export type AdminAuthor = {
  id: string; name: string; email: string; disabledAt: number | null; createdAt: number;
  lastWroteAt: number | null; novelCount: number; wordCount: number; publishedCount: number;
  /** 最近 30 天的模型花费 */
  costMicros: number; runningJobs: number;
};
export type AdminNovel = { id: string; title: string; slug: string; publishedCount: number; publishedWords: number; latestAt: number | null; blockedAt: number | null };
export type Invite = { code: string; note: string; role: Role; createdAt: number; usedAt: number | null; usedBy: string | null };

export type ChapterBrief = {
  /** 本章要点，写发生了什么 */
  points: string[];
  /** 出场人物，设定条目的编号 */
  characters: string[];
  /** 章末停在哪 */
  ending: string;
  /** 目标字数，空表示用全书设置 */
  targetWords: number | null;
  /** 补充要求 */
  extra: string;
};

export const EMPTY_BRIEF: ChapterBrief = { points: [], characters: [], ending: "", targetWords: null, extra: "" };

export const CONSTRAINT_KEYS = ["onlyProse", "noSummary", "stayInBrief", "noNewCharacters", "continueFromPrevious"] as const;
export type ConstraintKey = (typeof CONSTRAINT_KEYS)[number];

export type NovelSettings = {
  /** 文风要求 */
  style: string;
  /** 作者自己写的几段，给模型当样本 */
  styleSample: string;
  pov: "" | "first" | "third";
  /** 雷点：绝对不要出现的东西 */
  taboo: string;
  defaultWords: number;
  /** 全书大纲 */
  outline: string;
  /** 高级：全书级自定义要求 */
  customRequirements: string;
  /** 高级：关掉的默认写作约束 */
  disabledConstraints: ConstraintKey[];
};

export const DEFAULT_SETTINGS: NovelSettings = {
  style: "",
  styleSample: "",
  pov: "",
  taboo: "",
  defaultWords: 3000,
  outline: "",
  customRequirements: "",
  disabledConstraints: [],
};

export const WORDS_MIN = 500;
export const WORDS_MAX = 10000;
export const EXTRA_MAX = 500;

export type NovelListItem = {
  id: string;
  title: string;
  slug: string;
  intro: string;
  chapterCount: number;
  publishedCount: number;
  wordCount: number;
  updatedAt: number;
  /** 被管理员撤下的时间 */
  blockedAt: number | null;
};

export type Novel = {
  id: string;
  title: string;
  slug: string;
  intro: string;
  settings: NovelSettings;
  updatedAt: number;
};

export type Volume = {
  id: string;
  title: string;
  position: number;
  outline: string;
  summary: string;
  /** 摘要被作者改过，自动和批量重写都要跳过 */
  summaryEdited: boolean;
  /** 摘要是根据什么时候的章摘要写的。比它晚的章摘要，卷摘要里没有 */
  summaryAt: number | null;
};

export type ChapterMeta = {
  id: string;
  volumeId: string;
  title: string;
  position: number;
  /** 草稿版本号，每次保存加一 */
  version: number;
  wordCount: number;
  summary: string;
  /** 摘要是根据哪个版本写的；空表示没有摘要 */
  summaryVersion: number | null;
  /** 摘要被作者改过，自动和批量重写都要跳过 */
  summaryEdited: boolean;
  /** 摘要内容最近一次变动的时间 */
  summaryAt: number | null;
  publishedAt: number | null;
  publishedVersion: number | null;
  publishedTitle: string | null;
  updatedAt: number;
};

export type NovelDetail = { novel: Novel; volumes: Volume[]; chapters: ChapterMeta[] };
export type ChapterDetail = { chapter: ChapterMeta; brief: ChapterBrief; draft: string };

export type SnapshotReason = "auto" | "publish" | "before-ai" | "conflict" | "restore";
export type SnapshotMeta = { id: string; reason: SnapshotReason; wordCount: number; createdAt: number };

export type BibleKind = "character" | "place" | "world";
export type BibleEntry = {
  id: string;
  kind: BibleKind;
  name: string;
  aliases: string[];
  content: string;
  pinned: boolean;
  updatedAt: number;
};

// ---------- 模型 ----------

export type Protocol = "anthropic" | "openai";
/** 测试连接时查到的请求来源：厂商看到的国家（两位代码），任务所在的机房（三位代码） */
export type ProbeOrigin = { country: string; colo: string };
export type ProbeResult = ({ ok: true; ms: number } | { ok: false; message: string }) & { origin: ProbeOrigin | null };

/** 任务在哪里运行。us 是硬约束，apac 只是尽力而为，auto 不指定。 */
export type Region = "us" | "eu" | "apac" | "auto";
export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export type ModelCaps = {
  contextWindow: number;
  maxOutput: number;
  /** none 不思考；optional 可以关；always 一直开着 */
  thinking: "none" | "optional" | "always";
  /** 可选的强度档位，空表示不支持调强度 */
  efforts: Effort[];
  /** 是否接受 temperature。不接受的模型传了会直接报错 */
  sampling: boolean;
};

type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
/** 每百万 token 的美元价格。有些模型输入超过一定长度后整单换一档价 */
export type ModelPrice = Rates & { long?: Rates & { above: number } };

export type Provider = {
  id: string;
  name: string;
  protocol: Protocol;
  baseUrl: string;
  region: Region;
  keyHint: string;
  models: Model[];
};
export type Model = { id: string; providerId: string; modelName: string; label: string; caps: ModelCaps; price: ModelPrice };
/** 作者能看到的模型。地址、Key 和真实模型名只有管理员知道 */
export type ModelOption = Pick<Model, "id" | "label" | "caps" | "price"> & { providerName: string };

export type ModelParams = { effort?: Effort; temperature?: number; thinking?: boolean };

/** 写正文类的动作，结果进待定稿 */
export const PROSE_ACTIONS = ["chapter", "continue", "rewrite", "polish", "expand", "condense"] as const;
/** 辅助动作，结果直接落到对应的地方 */
export const HELPER_ACTIONS = ["outline", "summarize", "summarizeVolume", "check"] as const;
export type ProseAction = (typeof PROSE_ACTIONS)[number];
export type HelperAction = (typeof HELPER_ACTIONS)[number];
export type Action = ProseAction | HelperAction;

export const ACTION_LABELS: Record<Action, string> = {
  chapter: "整章生成",
  continue: "续写",
  rewrite: "改写",
  polish: "润色",
  expand: "扩写",
  condense: "缩写",
  outline: "展开要点",
  summarize: "章节摘要",
  summarizeVolume: "卷摘要",
  check: "生成前检查",
};

export type ActionDefault = { action: Action; modelId: string; params: ModelParams };

// ---------- 生成任务 ----------

export type JobStatus = "running" | "done" | "interrupted" | "failed" | "refused" | "cancelled";
/** 待定稿的去向。auto 表示辅助动作，不需要作者处理 */
export type Disposition = "pending" | "accepted" | "discarded" | "auto";

/** 结果要放回稿子的位置。位置数字只在版本没变时可信，两侧文字用来重新定位 */
export type JobAnchor = {
  from: number;
  to: number;
  version: number;
  before: string;
  after: string;
  /** 被改写的原文 */
  original: string;
};

export type Usage = { input: number; output: number; cacheRead: number; cacheWrite: number };

export type Job = {
  id: string;
  novelId: string;
  chapterId: string | null;
  chapterTitle: string;
  groupId: string;
  action: Action;
  modelLabel: string;
  modelId: string | null;
  status: JobStatus;
  disposition: Disposition;
  anchor: JobAnchor | null;
  /** 列表接口不带正文 */
  text?: string;
  wordCount: number;
  targetWords: number | null;
  usage: Usage;
  usageEstimated: boolean;
  /** 百万分之一美元 */
  costMicros: number;
  error: string | null;
  createdAt: number;
  finishedAt: number | null;
};

/** 订阅接口推送的事件 */
export type JobEvent =
  | { type: "text"; offset: number; text: string }
  | { type: "reset"; text: string }
  | { type: "phase"; phase: JobPhase; since: number; note?: string }
  | { type: "end"; job: { status: JobStatus; error: string | null } };
/** 发起一次生成 */
export type GenerateInput = {
  action: Action;
  modelId?: string;
  params?: ModelParams;
  /** 作者对这一次的补充说明 */
  instruction?: string;
  /** 续写的目标字数 */
  words?: number;
  /** 整章生成：一次写完，还是按要点逐段写 */
  mode?: "oneshot" | "segmented";
  /** 光标前、选中、光标后的正文，取自编辑器当前内容 */
  before?: string;
  selection?: string;
  after?: string;
  anchor?: JobAnchor;
  /** 写摘要时：作者改过的就不动 */
  keepEdited?: boolean;
  /** 上下文里手动钉住和排除的条目 */
  pins?: string[];
  excludes?: string[];
};

export type JobPhase = "connecting" | "thinking" | "writing" | "retrying";

export type ContextItemKind = "template" | "bible" | "outline" | "summary" | "previous" | "brief" | "written";
export type ContextItem = {
  /** 稳定的标识，用于钉住和排除 */
  key: string;
  kind: ContextItemKind;
  title: string;
  text: string;
  tokens: number;
  /** 能否被作者排除 */
  optional: boolean;
  included: boolean;
  /** 没带上的原因 */
  reason?: "excluded" | "budget" | "unmatched";
  pinned: boolean;
};
export type ContextPreview = {
  items: ContextItem[];
  inputTokens: number;
  budgetTokens: number;
  estimatedCostMicros: number;
  outputTokens: number;
};

export type AuthorSettings = {
  /** 每次生成最多带多少 token 的上下文。大窗口模型用它控制花费 */
  contextBudget: number;
  /** 高级：按动作改写的提示词模板，空字符串表示用默认的 */
  templates: Partial<Record<ProseAction, string>>;
};
export const DEFAULT_AUTHOR_SETTINGS: AuthorSettings = {
  contextBudget: 60_000,
  templates: {},
};

// ---------- 失败记录 ----------

export const FAILURE_KINDS = ["auth", "region", "quota", "not_found", "bad_request", "refused", "transient", "timeout", "interrupted"] as const;
export type FailureKind = (typeof FAILURE_KINDS)[number];
/** job 是作者的生成任务，test 是管理员点的测试，discover 是拉取模型列表 */
export type FailureSource = "job" | "test" | "discover";
/** recovered 是自动重试后写成了，partial 是断在半路但保留了写出的部分，cancelled 是作者没等重试就停了 */
export type FailureOutcome = "recovered" | "partial" | "failed" | "cancelled";
/** 管理员看到的一条失败。不带作品和章节的名字，没发布的内容管理员不该看到 */
export type AdminFailure = {
  id: string;
  createdAt: number;
  source: FailureSource;
  kind: FailureKind;
  message: string;
  /** 对方返回的原文，Key 已经抹掉 */
  detail: string;
  httpStatus: number | null;
  /** 对方给的请求编号，到对方后台能按它查 */
  requestId: string | null;
  outcome: FailureOutcome;
  jobId: string | null;
  action: Action | null;
  /** 空表示账号已删除，或者不是作者发起的 */
  authorName: string | null;
  providerName: string;
  modelLabel: string | null;
};
export type AdminFailures = {
  rows: AdminFailure[];
  /** 接着往前翻用的位置，空表示没有更早的了 */
  next: string | null;
  /** 最近 24 小时：一共几次，其中几次没有写成 */
  recent: { total: number; lost: number };
};

/** 每位作者的用量上限，由管理员统一定，因为费用记在管理员的 Key 上 */
export type Limits = { dailyCostLimitMicros: number; maxConcurrentJobs: number };
export const DEFAULT_LIMITS: Limits = { dailyCostLimitMicros: 5_000_000, maxConcurrentJobs: 3 };
