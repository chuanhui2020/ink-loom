/**
 * 假的模型服务，同时讲 Anthropic 和 OpenAI 两种协议。测试和本地试用都用它，不花钱也不出网。
 * 行为由模型名决定，同一个 Key 加模型名算一条线，记着被调用了几次。
 */
type Seen = { path: string; key: string; body: Record<string, any>; protocol: "anthropic" | "openai" };
const seen: Seen[] = [];
const PIECES = [
  "雨是后半夜停的，檐角还在滴水。", "他把灯芯往上挑了挑，火光晃了一下，照见桌上那封没有落款的信。", "“你来晚了。”屋里的人说。",
  "沈砚没有答话，只把湿透的外袍搭在椅背上，水顺着衣角淌了一地。", "远处传来三声更鼓，街上再没有别的动静。",
  "“信里写了什么？”", "她伸手去拿，指尖在火漆上停住了。", "那是一枚旧印，缺了左下角，十年前就该沉在江底。",
];

function prose(chars: number, from = 0): string {
  const out: string[] = [];
  let count = 0;
  for (let i = from; count < chars; i++) {
    out.push(PIECES[i % PIECES.length]!);
    count += PIECES[i % PIECES.length]!.length;
  }
  return out.join("\n\n");
}

type Script = { text: string; reason: "stop" | "length" | "refusal"; cut?: boolean; late?: string; delay?: number; think?: number; status?: number; message?: string };

function script(model: string, call: number, prompt: string, last: string): Script {
  const target = Number((/全章约 (\d+) 字/.exec(last) ?? /约 (\d+) 字/.exec(last))?.[1] ?? 200);
  const ok = (text: string, more: Partial<Script> = {}): Script => ({ text, reason: "stop", ...more });
  if (last.includes("方便逐字查找的短词")) {
    if (model === "fake-keyword-error") return ok("", { status: 503, message: "temporarily unavailable" });
    if (model === "fake-slow-keywords") return ok("铜针", { think: 500 });
    return ok(model === "fake-no-keywords" ? "无" : "铜针\n失物匣\n铜针");
  }
  if (last.includes("【故事变化】")) {
    const summary = "沈砚雨夜赴约，收到一封带旧印的信；印主十年前已死。结尾停在她的指尖碰到火漆。";
    const character = prompt.match(/([\w-]+) \| 沈砚 \|/)?.[1];
    const thread = prompt.match(/([\w-]+) \| [^\n|]+ \| 旧印是谁的？/)?.[1];
    const existing = prompt.match(/本章上次记录的伏笔[^\n]*\n([\w-]+) \| /)?.[1];
    const changes = {
      characters: character ? [{ id: character, text: last.includes("养伤") ? "左手已经痊愈。" : "左手刚被刀划伤。" }] : [],
      planted: last.includes("埋下旧印") ? [{ id: existing ?? "", text: model === "fake-reword" ? "这枚旧印原本属于谁？" : "旧印是谁的？" }] : [],
      resolved: thread && last.includes("解开旧印") ? [thread] : [],
    };
    if (model === "fake-json-summary") return ok(JSON.stringify({ summary, ...changes }));
    if (model === "fake-no-summary") return ok(JSON.stringify(changes));
    const json = model === "fake-bad-story" ? "{broken" : JSON.stringify(changes);
    return ok(`${summary}\n【故事变化】\n${json}`, { delay: model === "fake-slow" ? 120 : 10 });
  }
  if (/只输出摘要|只输出这几行|没有发现问题/.test(last)) {
    if (last.includes("只输出摘要")) return ok("沈砚雨夜赴约，收到一封带旧印的信；印主十年前已死。结尾停在她的指尖碰到火漆。", { delay: model === "fake-slow" ? 400 : 20 });
    if (last.includes("没有发现问题")) {
      const evidence = prompt.match(/【回查原文：《([^》]+)》】\n[^\n]*匣子里只有七枚铜针/);
      if (evidence && last.includes("八枚铜针")) return ok(`- 《${evidence[1]}》里匣子只有七枚铜针，与本章八枚铜针矛盾。`);
      return ok("- 第 2 条要点里沈砚用左手拔刀，但设定写他左手已废。", { delay: 20 });
    }
    return ok("- 沈砚冒雨赶到旧宅，发现约他的人不是写信的人\n- 两人对质，得知旧印重新出现\n- 有人在外窥探，沈砚追出去扑了空\n- 回来时信已经不见了", { delay: 20 });
  }
  switch (model) {
    case "fake-slow": return ok(prose(target), { delay: 120, think: 1500 });
    case "fake-short": return call === 1 ? ok(prose(target * 0.3)) : ok(prose(500, 3));
    case "fake-finished": return call === 1 ? ok(prose(target * 0.3)) : ok("[[完]]");
    case "fake-length": return call === 1 ? { text: `${prose(target * 0.5)}\n\n他忽然听见身后有`, reason: "length" } : ok(prose(target * 0.6, 5));
    case "fake-thinks-only": return { text: "", reason: "length" };
    case "fake-refuse": return { text: "", reason: "refusal" };
    case "fake-flaky": return call === 1 ? ok("", { status: 503, message: "temporarily unavailable" }) : ok(prose(target));
    case "fake-cut": return ok(prose(target), { cut: true });
    case "fake-late-error": return ok(prose(target), { cut: true, late: "upstream stream error" });
    case "fake-auth": return ok("", { status: 401, message: "invalid api key" });
    case "fake-region": return ok("", { status: 403, message: "Country, region, or territory not supported" });
    case "fake-hang": return ok(prose(60), { delay: 100 });
    default: return ok(prose(target), { delay: prompt.length > 0 && model === "fake-novel" ? 25 : 0, think: model === "fake-novel" ? 800 : 0 });
  }
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

export async function fakeModel(request: Request): Promise<Response> {
  const url = new URL(request.url);
  const protocol = request.headers.has("anthropic-version") ? "anthropic" : "openai";
  const key = request.headers.get("x-api-key") ?? request.headers.get("authorization")?.replace("Bearer ", "") ?? "";
  if (url.pathname.endsWith("/seen")) return json(seen.filter((s) => s.key === url.searchParams.get("key")));
  if (url.pathname === "/cdn-cgi/trace") return new Response("ip=203.0.113.7\nloc=US\ncolo=SJC\n");
  // /relay 模仿 sub2api：接口只在 /relay/v1 下，别的路径都是后台网页，鉴权失败回 { code, message }
  if (url.pathname.startsWith("/relay")) {
    if (url.pathname !== "/relay/v1/chat/completions") return new Response("<!doctype html><title>Console</title>", { headers: { "content-type": "text/html" } });
    if (key.startsWith("sk-bad")) return json({ code: "INVALID_API_KEY", message: "Invalid API key" }, 401);
    if (key.startsWith("sk-echo")) return new Response(JSON.stringify({ code: "API_KEY_DISABLED", message: `API key ${key} is disabled` }), { status: 401, headers: { "content-type": "application/json", "x-request-id": "req-relay-1" } });
    if (key.startsWith("sk-poor")) return json({ code: "INSUFFICIENT_BALANCE", message: "Insufficient account balance" }, 403);
  }
  if (url.pathname.endsWith("/models")) {
    const ids = ["fake-novel", "fake-slow"];
    return protocol === "anthropic"
      ? json({ data: ids.map((id) => ({ type: "model", id, display_name: id, max_input_tokens: 200_000, max_tokens: 64_000 })), has_more: false })
      : json({ object: "list", data: ids.map((id) => ({ id, object: "model" })) });
  }

  const body = (await request.json()) as Record<string, any>;
  seen.push({ path: url.pathname, key, body, protocol });
  const call = seen.filter((s) => s.key === key && s.body.model === body.model).length;
  const messages = body.messages as { role: string; content: string }[];
  const system = Array.isArray(body.system) ? body.system.map((s) => s.text).join("\n") : "";
  const plan = script(body.model, call, system + messages.map((m) => m.content).join(""), messages[messages.length - 1]!.content);
  if (plan.status) return json({ type: "error", error: { type: "error", message: plan.message } }, plan.status);

  // 有的中转站状态码写着 200，内容却是报错
  if (body.model === "fake-json-error") return json({ error: { code: 400, message: "model is not available in this group" } });

  const usage = { input: system.length + messages.reduce((n, m) => n + m.content.length, 0), output: plan.text.length };
  const enc = new TextEncoder();
  let stopped = false;
  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (data: any) => controller.enqueue(enc.encode(protocol === "anthropic" ? `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n` : `data: ${JSON.stringify(data)}\n\n`));
      const chunk = (delta: object, finish: string | null = null) =>
        send({ id: "c", object: "chat.completion.chunk", created: 0, model: body.model, choices: [{ index: 0, delta, finish_reason: finish }] });
      try {
        if (protocol === "anthropic") {
          send({ type: "message_start", message: { id: "m", type: "message", role: "assistant", content: [], model: body.model, stop_reason: null, usage: { input_tokens: usage.input, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } });
          if (plan.think) {
            send({ type: "content_block_start", index: 0, content_block: { type: "thinking", thinking: "", signature: "" } });
            await sleep(plan.think);
            send({ type: "content_block_stop", index: 0 });
          }
          send({ type: "content_block_start", index: 1, content_block: { type: "text", text: "" } });
        } else if (plan.think) {
          chunk({ reasoning_content: "想" });
          await sleep(plan.think);
        }
        const size = 12;
        const until = plan.cut ? plan.text.length / 2 : plan.text.length;
        for (let i = 0; i < until && !stopped; i += size) {
          const text = plan.text.slice(i, i + size);
          if (protocol === "anthropic") send({ type: "content_block_delta", index: 1, delta: { type: "text_delta", text } });
          else chunk({ content: text });
          if (plan.delay) await sleep(plan.delay);
        }
        // 挂起测试只写出一小段就保持连接，等待客户端取消或重启，不让定时器在测试结束后继续写。
        if (stopped || body.model === "fake-hang") return;
        if (plan.late) send({ type: "error", error: { type: "upstream_error", message: plan.late } });
        if (plan.cut) return controller.close();
        if (protocol === "anthropic") {
          send({ type: "content_block_stop", index: 1 });
          send({ type: "message_delta", delta: { stop_reason: { stop: "end_turn", length: "max_tokens", refusal: "refusal" }[plan.reason], stop_sequence: null }, usage: { output_tokens: usage.output } });
          send({ type: "message_stop" });
        } else {
          chunk({}, plan.reason === "refusal" ? "content_filter" : plan.reason);
          const partial = body.model === "fake-partial-usage" && call === 1;
          send({ id: "c", object: "chat.completion.chunk", created: 0, model: body.model, choices: [], usage: {
            prompt_tokens: partial ? undefined : usage.input, completion_tokens: usage.output, total_tokens: partial ? undefined : usage.input + usage.output,
          } });
          controller.enqueue(enc.encode("data: [DONE]\n\n"));
        }
        controller.close();
      } catch {
        // 对方断开了
      }
    },
    cancel() {
      stopped = true;
    },
  });
  return new Response(stream, { headers: { "content-type": "text/event-stream" } });
}
