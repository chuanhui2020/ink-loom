/** 本地试用：npm run fake-model，然后在设置里添加一家自定义供应商，地址 http://localhost:8799/v1 */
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
