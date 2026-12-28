/** 本地试用：npm run fake-model，然后用管理员账号在“模型”页添加“其他兼容接口”，地址 http://localhost:8799/v1，Key 随便填 */
import { createServer } from "node:http";
import { Readable } from "node:stream";
import { fakeModel } from "./fake-model.ts";

const port = Number(process.env.PORT ?? 8799);
createServer(async (req, res) => {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const response = await fakeModel(
    new Request(`http://localhost:${port}${req.url}`, { method: req.method, headers: req.headers as Record<string, string>, body: chunks.length ? Buffer.concat(chunks) : undefined }),
  ).catch((error: unknown) => new Response(String(error), { status: 500 }));
  res.writeHead(response.status, Object.fromEntries(response.headers));
  if (response.body) Readable.fromWeb(response.body as never).on("error", () => res.destroy()).pipe(res);
  else res.end();
}).listen(port, () => console.log(`fake model on http://localhost:${port}/v1`));
