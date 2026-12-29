# InkLoom

AI 小说编辑器。作者按章节写作，挑一个模型在后台写出正文，改好后发布，读者在网页上看连载。

*AI-powered novel editor on Cloudflare Workers.*

**在线地址：** https://inkloom.ch-tools.org （阅读不用登录，写作需要管理员给的邀请码）

![写作台：左边是目录，中间是正文和待处理的 AI 稿，右边是本章生成单](docs/images/studio.png)

<sub>截图里的 AI 稿由本地的假模型写出，只用来演示界面。</sub>

## 能做什么

**写**

- 按“作品 → 卷 → 章”管理，支持导入 TXT 和 Markdown（按标题自动分章），也能导出
- 改动先存在浏览器本地，再同步到服务器，断网或关掉页面都不丢
- 同一章在两处改过会提示冲突，没选的那份存进历史版本

**用 AI 写**

- 不用写提示词，填一张“本章生成单”就行：要点、出场人物、章末停在哪、目标字数
- 整章生成、续写，以及对选中文字改写、润色、扩写、缩写
- 任务在后台跑，关掉页面也会写完；中途断了可以从断点接着写
- AI 写的内容先放在待定区，采用以后才进正文；可以换个模型再写一份，对比着选
- 自动带上人物设定、章节摘要和前文，发送之前能看到具体带了什么、大约花多少钱
- 发布章节时自动写好摘要；摘要可以自己改，改过的不会被自动重写盖掉

**发布和阅读**

- 逐章发布，发布后继续改草稿不影响读者，重新发布才更新
- 读者页由服务端直接输出，可以调字号和深浅色

**管理**

- 模型和 API Key 由管理员统一配置，作者只能选用，看不到 Key 和接口地址
- 管理员可以设定每位作者每天的花费上限和同时进行的任务数
- 每次模型调用失败都有记录，附上供应商返回的原文、状态码和请求编号，自动重试后成功的也算
- 全站只有一位管理员，负责作者、模型和邀请码，看不到作者的草稿

## 支持的模型

内置 Anthropic、OpenAI、DeepSeek、Kimi、通义千问、豆包、OpenRouter 和 sub2api 反向代理的接入选项，也可以填任何兼容 OpenAI 或 Anthropic 协议的 https 地址。

内置的参数和价格查自各家官方文档，会过时，管理员可以在页面上改。提示词模板目前只用假模型测过，还没有用真实模型系统地验收。

## 本地运行

需要 Node.js 22.12 或更高版本。

```bash
npm install
cp .dev.vars.example .dev.vars     # 按文件里的说明填两个密钥
npm run db:migrate:local
npm run invite -- --admin          # 输出管理员的邀请码
npm run dev
```

打开 http://localhost:5173/studio/login ，选“有邀请码？去注册”，用邀请码注册管理员。作者的邀请码在管理员的“邀请码”页生成，或者运行 `npm run invite`。

没有真实的 API Key 也能试：另开一个终端运行 `npm run fake-model`，然后在管理员的“模型”页依次选择“添加供应商 → 其他兼容接口”，地址填 `http://localhost:8799/v1`，Key 随便填，接着添加模型 `fake-novel`。

## 部署到自己的 Cloudflare

需要 Workers 付费版，免费版每次请求的 CPU 时间不够做密码哈希。

1. 登录并建数据库：

   ```bash
   npx wrangler login
   npx wrangler d1 create ink-loom
   ```

2. 修改 `wrangler.jsonc`：把 `database_id` 换成上一步输出的编号，把 `routes` 里的域名换成自己的。没有域名就删掉 `routes` 那一行，用 workers.dev 地址。

3. 设置两个密钥，值用 `openssl rand -base64 32` 分别生成：

   ```bash
   npx wrangler secret put BETTER_AUTH_SECRET
   npx wrangler secret put MASTER_KEY
   ```

   `MASTER_KEY` 用来加密模型的 API Key，请另外保存一份。它丢失或换掉以后，已经填过的 Key 都要重新填。

4. 建表、部署，然后生成管理员的邀请码：

   ```bash
   npm run db:migrate:remote
   npm run deploy
   npm run invite -- --remote --admin
   ```

5. 用邀请码在 `/studio/login` 注册，到“模型”页接入模型，再到“邀请码”页邀请作者。

管理员忘了密码或者要换人时，再运行一次 `npm run invite -- --remote --admin`，用新的邀请码注册即可接任，原来的管理员会变成普通作者。

## 技术结构

整个项目是一个 Cloudflare Worker：

| 部分 | 用什么 |
|---|---|
| 写作台 | React、TipTap、React Query |
| 接口和读者页 | Hono，读者页由服务端输出 HTML |
| 数据库 | D1，用 Drizzle 管理表结构 |
| 生成任务 | Durable Object，每个任务一个，断线后可以接着看进度 |
| 登录 | Better Auth，邮箱加密码，凭邀请码注册 |

```
src/         写作台和管理页面
worker/      接口、读者页、生成任务、模型适配
shared/      前后端共用的类型、正文格式、模型预设、提示词模板
migrations/  数据库迁移
test/        单元测试、接口测试和假模型
docs/        项目计划
```

设计上的取舍见 [docs/PLAN.md](docs/PLAN.md)，上下文的后续优化见 [docs/CONTEXT-PLAN.md](docs/CONTEXT-PLAN.md)。

## 开发命令

| 命令 | 作用 |
|---|---|
| `npm run dev` | 本地开发 |
| `npm test` | 单元测试和接口测试，全部使用假模型，不产生费用 |
| `npm run typecheck` | 类型检查 |
| `npm run db:generate` | 修改 `worker/schema.ts` 后生成迁移 |
| `npm run deploy` | 构建并部署 |

`db:generate` 生成的迁移要先看一遍再用。D1 不能临时关闭外键，重建被引用的表会连带删掉子表里的数据，可以参考 `0002_shared_models.sql` 的写法。

## 许可证

[MIT](LICENSE)
