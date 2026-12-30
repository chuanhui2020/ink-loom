import { DurableObject } from "cloudflare:workers";
import { and, eq, sql } from "drizzle-orm";
import { cleanModelProse, countProse } from "../../shared/prose";
import { addUsage, costMicros, estimateTokens, ZERO_USAGE } from "../../shared/tokens";
import type { Action, JobEvent, JobPhase, JobStatus, JobUsage, ManifestItem, ProbeOrigin, ProbeResult, StoryChange, Usage } from "../../shared/types";
import { type DiscoveredModel, listModels, noReply, streamModel } from "../ai/adapters";
import { fitMessages } from "../ai/budget";
import { manifestOf } from "../ai/context";
import { classifyError, ModelError } from "../ai/errors";
import { openKey } from "../ai/secrets";
import type { Recall } from "../ai/recall";
import { parseSummary, type StoryInput } from "../ai/story";
import type { ChatMessage, ModelRequest, ModelSnapshot } from "../ai/types";
import { callUsage } from "../ai/usage";
import { describeFailure, dropOldFailures, type FailureText, insertFailure, recordFailure } from "../failures";
import { getDb, newId, utcDate } from "../lib";
import { aiProviders, generationJobs, usageDaily } from "../schema";
import { findPassages } from "./recall";
import { saveSummary, type SummarySink } from "./summary";
import { DONE_MARK, joinText, RESUME_ASK, segmentAsk, trimToSeam } from "./text";

/** 任务要做什么。创建时定好，之后不变 */
export type JobPlan = {
  jobId: string;
  authorId: string;
  action: Action;
  model: ModelSnapshot;
  system: string[];
  user: string;
  mode: "oneshot" | "segmented";
  points: string[];
  targetWords: number | null;
  maxOutput: number;
  /** 老任务可能没有存输入预算 */
  budgetTokens?: number;
  recall?: Recall & { manifest: ManifestItem[] };
  /** 模型调用次数上限，防止花费失控 */
  maxCalls: number;
  /** 断点续写时已有的正文 */
  prior: string;
  /** 首轮只发送能放进预算的结尾，落盘时仍保留全部已写内容。 */
  priorLength?: number;
  sink: SummarySink<StoryInput> | null;
};

// 重启后只会保存已有结果，不会重新请求模型。不要把整本前情、选区和已写正文再存进一行。
type RecoveryPlan = Pick<JobPlan, "jobId" | "authorId" | "action"> & {
  model: Pick<ModelSnapshot, "label" | "modelName" | "providerName">;
  sink: SummarySink | null;
};

function recoveryPlan({ jobId, authorId, action, model, sink }: JobPlan): RecoveryPlan {
  const { label, modelName, providerName } = model;
  let target: SummarySink | null = sink;
  if (sink?.kind === "chapterSummary" && sink.story) {
    const { chapterId, revision } = sink.story.previous;
    target = { ...sink, story: { previous: { chapterId, revision } } };
  }
  return { jobId, authorId, action, model: { label, modelName, providerName }, sink: target };
}

type State = {
  status: JobStatus;
  phase: JobPhase;
  phaseSince: number;
  note: string;
  usage: JobUsage;
  estimated: boolean;
  costMicros: number;
  error: string | null;
  finishedAt: number | null;
  /** 结果是否已经写回 D1 */
  synced: boolean;
  changes?: StoryChange[];
  recalled?: ManifestItem[];
};

const HEARTBEAT = 30_000;
const CLEANUP_AFTER = 24 * 60 * 60 * 1000;
const PERSIST_EVERY = 1000;
const BROADCAST_EVERY = 80;
const CALL_TIMEOUT = 10 * 60 * 1000;
const JOB_TIMEOUT = 40 * 60 * 1000;
/** 写出来的不到目标的六成，才算明显不够 */
const SHORT_RATIO = 0.6;
const RESTARTED = "生成过程中服务重启，已写出的部分都保留着";
const encoder = new TextEncoder();
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/**
 * 一个生成任务。它有自己的生命周期：浏览器只是订阅者，关不关页面都照常跑。
 *
 * 平台可能随时重启它，也没有关闭前的通知，所以文字每秒落盘一次；
 * 每 30 秒一次的闹钟发现“状态是运行中，但内存里没有在跑”，就把任务标为中断。
 */
/**
 * 厂商看到的请求来源。厂商自己也用 Cloudflare 时（OpenAI、Anthropic 都是），可以直接问它的域名。
 * 线上实测：colo 跟着任务的运行地区走，country 却是发起操作的作者所在的国家。查不到不影响测试
 */
async function originSeenBy(baseUrl: string): Promise<ProbeOrigin | null> {
  try {
    const res = await fetch(new URL("/cdn-cgi/trace", baseUrl), { signal: AbortSignal.timeout(5000), redirect: "manual" });
    const text = await res.text();
    const pick = (key: string) => text.match(new RegExp(`^${key}=([A-Z0-9]{2,3})$`, "m"))?.[1];
    const [country, colo] = [pick("loc"), pick("colo")];
    return country && colo ? { country, colo } : null;
  } catch {
    return null;
  }
}

export class GenerationJob extends DurableObject<Env> {
  private sql: SqlStorage;
  private active: AbortController | null = null;
  private subscribers = new Set<ReadableStreamDefaultController<Uint8Array>>();
  private text = "";
  private persisted = 0;
  private sent = 0;
  private persistTimer: ReturnType<typeof setTimeout> | undefined;
  private sendTimer: ReturnType<typeof setTimeout> | undefined;
  private state: State | null = null;
  /** 正在把结果写回 D1 */
  private finishing: Promise<void> | null = null;
  private plan: RecoveryPlan | null = null;
  /** 最近记下的那次失败，免得同一次记两遍 */
  private noted: unknown = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec(`
      create table if not exists meta (key text primary key, value text not null);
      create table if not exists chunks (seq integer primary key autoincrement, text text not null);
      create table if not exists calls (n integer primary key autoincrement, started_at integer, ended_at integer, reason text, usage text, error text);
      create table if not exists failures (n integer primary key autoincrement, at integer not null, record text not null);
    `);
    const read = <T>(key: string) => {
      const row = this.sql.exec<{ value: string }>("select value from meta where key = ?", key).toArray()[0];
      return row ? (JSON.parse(row.value) as T) : null;
    };
    this.plan = read<RecoveryPlan>("plan");
    this.state = read<State>("state");
    if (this.state) {
      this.text = this.sql.exec<{ text: string }>("select text from chunks order by seq").toArray().map((r) => r.text).join("");
      this.persisted = this.sent = this.text.length;
    }
  }

  // ---------- 对外接口 ----------

  async start(plan: JobPlan): Promise<void> {
    if (this.plan) return;
    this.plan = recoveryPlan(plan);
    this.write("plan", this.plan);
    this.setState({
      status: "running", phase: "connecting", phaseSince: Date.now(), note: "", usage: ZERO_USAGE,
      estimated: false, costMicros: 0, error: null, finishedAt: null, synced: false,
    });
    if (plan.prior) this.replaceText(joinText(trimToSeam(plan.prior)));
    this.active = new AbortController();
    await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT);
    this.ctx.waitUntil(this.run(plan, this.active));
  }

  /** 返回 null 表示这个对象不认识这个任务 */
  async status(): Promise<JobStatus | null> {
    return this.state?.status ?? null;
  }

  async cancel(): Promise<void> {
    if (this.state?.status !== "running") return;
    if (this.active) this.active.abort("cancelled");
    else await this.finish("cancelled", null);
  }

  /** 从断点订阅。offset 是已经收到的字符数 */
  override async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    const from = Number(request.headers.get("last-event-id") ?? url.searchParams.get("from") ?? 0) || 0;
    // 收尾时来的订阅者等结果落库再答复，否则它看到“结束”却读不到正文
    await this.finishing;
    if (!this.state) return new Response("unknown job", { status: 404 });
    if (this.state.status === "running" && !this.active) await this.restarted();
    const state = this.state;
    let self: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
      start: (controller) => {
        self = controller;
        // 落后的部分一次补齐；比服务端还多，说明对象重启过、丢了不到一秒的文字，整段重发
        if (from > this.sent) this.send(controller, { type: "reset", text: this.text.slice(0, this.sent) });
        else if (from < this.sent) this.send(controller, { type: "text", offset: from, text: this.text.slice(from, this.sent) });
        this.send(controller, { type: "phase", phase: state.phase, since: state.phaseSince, note: state.note || undefined });
        if (state.status !== "running") {
          this.send(controller, { type: "end", job: { status: state.status, error: state.error } });
          controller.close();
          return;
        }
        this.subscribers.add(controller);
      },
      cancel: () => void this.subscribers.delete(self),
    });
    return new Response(body, { headers: { "content-type": "text/event-stream", "cache-control": "no-store" } });
  }

  /** 在指定地区执行一次很短的调用，验证 Key、模型名和地区限制 */
  async probe(model: ModelSnapshot, apiKey: string): Promise<ProbeResult> {
    const origin = originSeenBy(model.baseUrl);
    const started = Date.now();
    const reply = noReply();
    try {
      const request: ModelRequest = { system: ["你是连接测试。"], messages: [{ role: "user", content: "只回复一个字：好" }], maxOutput: Math.min(4000, model.caps.maxOutput) };
      for await (const event of streamModel(model, apiKey, request, AbortSignal.timeout(90_000), reply)) {
        if (event.type === "text" || event.type === "end") break;
      }
      return { ok: true, ms: Date.now() - started, origin: await origin };
    } catch (error) {
      const failure = classifyError(error);
      await recordFailure(getDb(this.env), {
        id: newId(), createdAt: Date.now(), source: "test", outcome: "failed", providerName: model.providerName, modelLabel: model.label, ...describeFailure(failure, error, reply, apiKey),
      });
      return { ok: false, message: failure.message, origin: await origin };
    }
  }

  async discover(model: Pick<ModelSnapshot, "protocol" | "baseUrl" | "providerName">, apiKey: string): Promise<{ ok: true; models: DiscoveredModel[] } | { ok: false; message: string }> {
    const reply = noReply();
    try {
      return { ok: true, models: await listModels(model, apiKey, reply) };
    } catch (error) {
      const failure = classifyError(error);
      await recordFailure(getDb(this.env), {
        id: newId(), createdAt: Date.now(), source: "discover", outcome: "failed", providerName: model.providerName, ...describeFailure(failure, error, reply, apiKey),
      });
      return { ok: false, message: failure.message };
    }
  }

  override async alarm(): Promise<void> {
    if (!this.state) return;
    if (this.state.status === "running") {
      if (this.active) {
        await this.ctx.storage.setAlarm(Date.now() + HEARTBEAT);
        return;
      }
      await this.restarted();
      return;
    }
    if (!this.state.synced) {
      await this.syncResult();
      return;
    }
    if (this.state.finishedAt && Date.now() - this.state.finishedAt >= CLEANUP_AFTER) await this.ctx.storage.deleteAll();
    else await this.ctx.storage.setAlarm((this.state.finishedAt ?? Date.now()) + CLEANUP_AFTER);
  }

  // ---------- 生成过程 ----------

  private async run(plan: JobPlan, control: AbortController): Promise<void> {
    const overall = setTimeout(() => control.abort("timeout"), JOB_TIMEOUT);
    const ping = setInterval(() => this.raw(": ping\n\n"), 15_000);
    try {
      const provider = await getDb(this.env).query.aiProviders.findFirst({
        where: eq(aiProviders.id, plan.model.providerId),
        columns: { keyCipher: true },
      });
      if (!provider) throw new ModelError("not_found", "这个模型已经被管理员撤下，请换一个模型");
      const apiKey = await openKey(this.env, plan.model.providerId, provider.keyCipher).catch(() => {
        throw new ModelError("auth", "存着的 API Key 解不开，多半是 MASTER_KEY 换过了。请在“模型”页重新填一次 Key", "这个模型的接入信息失效了。请告诉管理员，或先换一个模型");
      });

      if (plan.sink?.kind === "chapterSummary") {
        // 内部提取格式不进入订阅流和摘要正文，用量仍按完整输出计。
        const result = await this.call(plan, apiKey, [{ role: "user", content: plan.user }], control, false, true);
        const { summary, changes } = parseSummary(result.captured, plan.sink.story);
        if (!summary) throw new ModelError("bad_request", "模型没有写出摘要，请重试。");
        this.setState({ ...this.state!, changes });
        this.replaceText(summary);
      } else if (plan.action === "check" && plan.recall) {
        await this.checkWithRecall(plan, plan.recall, apiKey, control);
      } else if (plan.mode === "segmented") await this.writeSegments(plan, apiKey, control);
      else await this.writeWhole(plan, apiKey, control);
      await this.finish("done", null);
    } catch (error) {
      if (control.signal.aborted && control.signal.reason === "cancelled") {
        await this.finish("cancelled", null);
        return;
      }
      const failure = control.signal.aborted ? new ModelError("timeout", "生成时间太长，已停止") : classifyError(error);
      // 作者看到的是简化过的说法，厂商的原话在失败记录里给管理员查
      if (failure !== this.noted) this.note(failure);
      if (failure.kind === "refused") await this.finish("refused", failure.forAuthor);
      else await this.finish(this.text.trim() ? "interrupted" : "failed", failure.forAuthor);
    } finally {
      clearTimeout(overall);
      clearInterval(ping);
      this.active = null;
    }
  }

  /** 记下一次失败，收尾时和结果一起写进 D1。后来重试成功的也记，管理员才看得出哪家不稳 */
  private note(error: ModelError, original: unknown = null, reply = noReply(), apiKey = "") {
    const record = describeFailure(error, original, reply, apiKey);
    this.sql.exec("insert into failures (at, record) values (?, ?)", Date.now(), JSON.stringify(record));
    this.noted = error;
    console.warn("model call failed", this.plan!.jobId, this.plan!.model.modelName, record.kind, record.message);
  }

  private async restarted(): Promise<void> {
    this.note(new ModelError("interrupted", RESTARTED));
    await this.finish("interrupted", RESTARTED);
  }

  /** 关键词只用于服务端检索。两次请求共用一个任务、取消信号和账本。 */
  private async checkWithRecall(plan: JobPlan, recall: NonNullable<JobPlan["recall"]>, apiKey: string, control: AbortController) {
    const first = { ...plan, system: [recall.system], maxOutput: recall.maxOutput };
    const { captured } = await this.call(first, apiKey, [{ role: "user", content: recall.user }], control, false, true);
    const items = await findPassages(getDb(this.env), recall, captured, control.signal);
    control.signal.throwIfAborted();
    const excerpts = items.filter((i) => i.included).map((i) => i.text).join("\n\n");
    this.setState({ ...this.state!, recalled: [...recall.manifest, ...manifestOf(items)] });
    const system = excerpts ? [...plan.system, excerpts] : plan.system;
    await this.call({ ...plan, system }, apiKey, [{ role: "user", content: plan.user }], control, false);
  }

  /** 一次写完。输出被截断或字数明显不够时才补调用 */
  private async writeWhole(plan: JobPlan, apiKey: string, control: AbortController): Promise<void> {
    let messages: ChatMessage[] = plan.prior ? this.resumeMessages(plan, plan.priorLength) : [{ role: "user", content: plan.user }];
    let toppedUp = false;
    for (let call = 1; ; call++) {
      const { reason, wroteNothing } = await this.call(plan, apiKey, messages, control, toppedUp);
      if (call >= plan.maxCalls) return;
      if (reason === "length") {
        // 思考用光了输出上限，一个字都没写出来，再试也一样
        if (wroteNothing) throw new ModelError("bad_request", "模型把输出上限都用在思考上了，没有写出正文。请降低思考强度再试");
        this.replaceText(joinText(trimToSeam(this.text)));
        messages = this.resumeMessages(plan);
        continue;
      }
      const words = countProse(cleanModelProse(this.text));
      if (plan.action === "chapter" && plan.targetWords && !toppedUp && words < plan.targetWords * SHORT_RATIO) {
        toppedUp = true;
        const written = this.text.trim();
        this.replaceText(joinText(this.text));
        messages = [
          { role: "user", content: plan.user },
          { role: "assistant", content: written },
          { role: "user", content: `目前约 ${words} 字，离 ${plan.targetWords} 字还差不少。看看哪些要点还没写到或写得太赶，从最后一句之后接着写，把它们写足。只输出新写的部分。如果情节已经完整收在该停的地方，没有合适的内容可以接，就只输出 ${DONE_MARK}` },
        ];
        continue;
      }
      return;
    }
  }

  /** 按要点逐段写，每段都带上前面已写的内容 */
  private async writeSegments(plan: JobPlan, apiKey: string, control: AbortController): Promise<void> {
    const total = plan.points.length;
    for (let i = 0; i < total; i++) {
      const ask = segmentAsk(plan.points, plan.targetWords, i);
      const written = this.text.trim();
      const messages: ChatMessage[] = written
        ? [{ role: "user", content: plan.user }, { role: "assistant", content: written }, { role: "user", content: ask }]
        : [{ role: "user", content: `${plan.user}\n\n${ask}` }];
      this.replaceText(joinText(this.text));
      const { reason } = await this.call(plan, apiKey, messages, control, false);
      if (reason === "length") this.replaceText(joinText(trimToSeam(this.text)));
    }
  }

  private resumeMessages(plan: JobPlan, length?: number): ChatMessage[] {
    const written = this.text.trim();
    return [
      { role: "user", content: plan.user },
      { role: "assistant", content: length ? written.slice(-length) : written },
      { role: "user", content: RESUME_ASK },
    ];
  }

  /** 一次模型调用。写出第一个字之前的临时故障自动重试；写出字以后失败就停下，不重跑 */
  private async call(plan: JobPlan, apiKey: string, messages: ChatMessage[], control: AbortController, mayDecline: boolean, capture = false) {
    const inputTokens = fitMessages(plan.system, messages, plan.budgetTokens ?? Infinity);
    const delays = plan.action === "check" ? [] : [2000, 6000, 15_000, 30_000];
    for (let attempt = 0; ; attempt++) {
      const start = this.text.length;
      const n = this.sql.exec<{ n: number }>("insert into calls (started_at) values (?) returning n", Date.now()).one().n;
      this.setPhase("connecting");
      let usage: Usage | null = null;
      let reason: "stop" | "length" | null = null;
      let failure: unknown = null;
      // 模型可能回答“没什么可写的了”，确认不是这个记号之前先不显示
      let captured = "";
      let held = mayDecline ? "" : null;
      const reply = noReply();
      const signal = AbortSignal.any([control.signal, AbortSignal.timeout(CALL_TIMEOUT)]);
      try {
        const request: ModelRequest = { system: plan.system, messages, maxOutput: plan.maxOutput };
        for await (const event of streamModel(plan.model, apiKey, request, signal, reply)) {
          if (event.type === "text") {
            if (capture) {
              captured += event.text;
              continue;
            }
            this.setPhase("writing");
            if (held !== null) {
              held += event.text;
              if (DONE_MARK.startsWith(held.trim().slice(0, DONE_MARK.length))) continue;
              this.append(held);
              held = null;
            } else {
              this.append(event.text);
            }
          } else if (event.type === "thinking") {
            if (this.state!.phase === "connecting" || this.state!.phase === "retrying") this.setPhase("thinking");
          } else if (event.type === "usage") {
            usage = event.usage;
          } else if (event.type === "end") {
            if (event.reason === "refusal") failure = new ModelError("refused", event.detail ? `模型拒绝写这段内容：${event.detail}` : "模型拒绝写这段内容");
            else if (event.reason === "other") failure = new ModelError("bad_request", `模型异常结束：${event.detail ?? "未知原因"}`);
            else reason = event.reason;
          }
        }
        if (!failure && !reason) failure = signal.aborted ? signal.reason : new ModelError("transient", "连接在写完之前断开了");
      } catch (error) {
        failure = error;
      }
      this.persist();
      const output = capture ? captured : this.text.slice(start);
      const written = output.length > 0;
      const history = messages.find((m) => m.role === "assistant")?.content;
      const cost = this.account(plan, inputTokens, usage, output, history);
      this.sql.exec("update calls set ended_at = ?, reason = ?, usage = ?, error = ? where n = ?", Date.now(), reason, JSON.stringify(cost), failure ? String((failure as Error).message ?? failure) : null, n);

      if (!failure) return { reason: reason!, wroteNothing: !written, captured };
      if (control.signal.aborted) throw failure;
      const error = signal.aborted ? new ModelError("timeout", "模型超过 10 分钟没有写完，已停止等待") : classifyError(failure);
      this.note(error, failure, reply, apiKey);
      if (written || !error.retryable || attempt >= delays.length) throw error;
      const wait = Math.min(Math.max(delays[attempt]!, error.retryAfter ?? 0), 60_000);
      this.setPhase("retrying", `${error.message.split("：")[0]}，${Math.round(wait / 1000)} 秒后重试`);
      await Promise.race([sleep(wait), new Promise((resolve) => control.signal.addEventListener("abort", resolve, { once: true }))]);
      if (control.signal.aborted) throw error;
    }
  }

  /** 记这次调用的用量。中断时拿不到完整用量，按文字长度估 */
  private account(plan: JobPlan, inputTokens: number, usage: Usage | null, output: string, history?: string): Usage {
    if (!output && !usage) return ZERO_USAGE;
    const state = this.state!;
    const { used, actual, estimated } = callUsage(usage, inputTokens, output);
    const totals: JobUsage = {
      ...addUsage(state.usage, used),
      calls: (state.usage.calls ?? 0) + 1,
      estimatedInput: (state.usage.estimatedInput ?? 0) + inputTokens,
      inputEstimated: !!state.usage.inputEstimated || actual === undefined,
      rounds: [...(state.usage.rounds ?? []), {
        estimatedInput: inputTokens, input: actual, history: history ? estimateTokens(history) : undefined,
      }],
    };
    this.setState({ ...state, usage: totals, costMicros: state.costMicros + costMicros(used, plan.model.price), estimated: state.estimated || estimated });
    return used;
  }

  // ---------- 文字的落盘和推送 ----------

  private append(text: string) {
    this.text += text;
    this.persistTimer ??= setTimeout(() => this.persist(), PERSIST_EVERY);
    this.sendTimer ??= setTimeout(() => this.broadcastText(), BROADCAST_EVERY);
  }

  private persist() {
    clearTimeout(this.persistTimer);
    this.persistTimer = undefined;
    if (this.text.length > this.persisted) {
      this.sql.exec("insert into chunks (text) values (?)", this.text.slice(this.persisted));
      this.persisted = this.text.length;
    }
  }

  private broadcastText() {
    clearTimeout(this.sendTimer);
    this.sendTimer = undefined;
    if (this.text.length > this.sent) {
      const offset = this.sent;
      this.sent = this.text.length;
      this.broadcast({ type: "text", offset, text: this.text.slice(offset) });
    }
  }

  private replaceText(text: string) {
    if (text === this.text) return;
    const extends_ = text.startsWith(this.text);
    this.text = text;
    if (extends_) {
      this.persist();
      this.broadcastText();
      return;
    }
    this.ctx.storage.transactionSync(() => {
      this.sql.exec("delete from chunks");
      this.sql.exec("insert into chunks (text) values (?)", text);
    });
    this.persisted = this.sent = text.length;
    this.broadcast({ type: "reset", text });
  }

  private setPhase(phase: JobPhase, note = "") {
    const state = this.state!;
    if (state.phase === phase && state.note === note) return;
    this.setState({ ...state, phase, note, phaseSince: Date.now() });
    this.broadcast({ type: "phase", phase, since: this.state!.phaseSince, note: note || undefined });
  }

  private broadcast(event: JobEvent) {
    for (const controller of this.subscribers) this.send(controller, event);
  }

  private send(controller: ReadableStreamDefaultController<Uint8Array>, event: JobEvent) {
    // 事件编号是收到这条之后的字符总数，浏览器自动重连时会带回来
    const id = event.type === "text" ? `id: ${event.offset + event.text.length}\n` : event.type === "reset" ? `id: ${event.text.length}\n` : "";
    this.raw(`${id}data: ${JSON.stringify(event)}\n\n`, controller);
  }

  private raw(text: string, only?: ReadableStreamDefaultController<Uint8Array>) {
    const bytes = encoder.encode(text);
    for (const controller of only ? [only] : this.subscribers) {
      try {
        controller.enqueue(bytes);
      } catch {
        this.subscribers.delete(controller);
      }
    }
  }

  private write(key: string, value: unknown) {
    this.sql.exec("insert into meta (key, value) values (?, ?) on conflict (key) do update set value = excluded.value", key, JSON.stringify(value));
  }

  private setState(state: State) {
    this.state = state;
    this.write("state", state);
  }

  // ---------- 收尾 ----------

  private async finish(status: JobStatus, error: string | null) {
    this.persist();
    this.broadcastText();
    this.setState({ ...this.state!, status, error, finishedAt: Date.now() });
    this.finishing = this.syncResult();
    await this.finishing;
    this.finishing = null;
    this.broadcast({ type: "end", job: { status, error } });
    for (const controller of this.subscribers) {
      try {
        controller.close();
      } catch { /* 对方已经断开 */ }
    }
    this.subscribers.clear();
  }

  /** 把结果和用量写回 D1。失败就由闹钟再试；条件里带 status = running，重复执行也只生效一次 */
  private async syncResult(): Promise<void> {
    const { plan, state } = this;
    if (!plan || !state) return;
    const prose = plan.sink === null && plan.action !== "outline" && plan.action !== "check";
    const text = prose ? cleanModelProse(this.text).trimEnd() : this.text.trim();
    const db = getDb(this.env);
    const running = and(eq(generationJobs.id, plan.jobId), eq(generationJobs.status, "running"));
    const { input, cacheRead, cacheWrite, output } = state.usage;
    const inputTokens = input + cacheRead + cacheWrite;
    const outcome = state.status === "done" ? "recovered" : state.status === "cancelled" ? "cancelled" : text ? "partial" : "failed";
    const failed = this.sql.exec<{ n: number; at: number; record: string }>("select n, at, record from failures order by n limit 50").toArray();
    const once = sql`exists (select 1 from ${generationJobs} where ${running})`;
    try {
      const summary = plan.sink && state.status === "done" && text ? saveSummary(db, plan.sink, text, state.changes, once) : null;
      await db.batch([
        // 列的顺序跟表定义一致
        db
          .insert(usageDaily)
          .select(sql`select ${plan.authorId}, ${utcDate(state.finishedAt ?? Date.now())}, ${plan.model.label}, 1, ${inputTokens}, ${output}, ${state.costMicros} where ${once}`)
          .onConflictDoUpdate({
            target: [usageDaily.authorId, usageDaily.date, usageDaily.modelLabel],
            set: {
              jobs: sql`${usageDaily.jobs} + 1`,
              inputTokens: sql`${usageDaily.inputTokens} + excluded.input_tokens`,
              outputTokens: sql`${usageDaily.outputTokens} + excluded.output_tokens`,
              costMicros: sql`${usageDaily.costMicros} + excluded.cost_micros`,
            },
          }),
        ...(summary?.statements ?? []),
        db
          .update(generationJobs)
          .set({
            summaryResult: summary?.result,
            ...(state.recalled ? { manifest: state.recalled } : {}),
            status: state.status, text, wordCount: countProse(text),
            usage: { ...state.usage, rounds: (state.usage.calls ?? 0) > 1 && state.usage.rounds?.length === state.usage.calls ? state.usage.rounds : undefined },
            usageEstimated: state.estimated,
            costMicros: state.costMicros, error: state.error, finishedAt: state.finishedAt,
            // 作者自己停掉、又什么都没写出来，就没有要处理的东西。失败和被拒绝的留着，好让作者重试或换模型
            ...(text === "" && state.status === "cancelled" ? { disposition: "auto" as const } : {}),
          })
          .where(running),
        ...failed.map(({ n, at, record }) =>
          insertFailure(db, {
            id: `${plan.jobId}-${n}`, createdAt: at, source: "job", outcome, authorId: plan.authorId, jobId: plan.jobId, action: plan.action,
            providerName: plan.model.providerName, modelLabel: plan.model.label, ...(JSON.parse(record) as FailureText),
          }),
        ),
        ...(failed.length ? [dropOldFailures(db)] : []),
      ]);
      this.setState({ ...state, synced: true });
      await this.ctx.storage.setAlarm(Date.now() + CLEANUP_AFTER);
    } catch (error) {
      console.error("sync job result failed", plan.jobId, error);
      await this.ctx.storage.setAlarm(Date.now() + 10_000);
    }
  }
}
