// 生成邀请码：npm run invite            （写进本地数据库）
//             npm run invite -- --remote （写进线上数据库）
// 再加 --admin，用这个码注册的人接任管理员。全站只有一个管理员，原来那位会变成普通作者
// （管理员忘了密码，或者要换人，也用这个办法）
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";

const where = process.argv.includes("--remote") ? "--remote" : "--local";
const role = process.argv.includes("--admin") ? "admin" : "author";
const code = Array.from(randomBytes(16), (b) => "23456789abcdefghijkmnpqrstuvwxyz"[b & 31]).join("");
const sql = `insert into invites (code, created_at, role) values ('${code}', ${Date.now()}, '${role}')`;
const res = spawnSync(process.execPath, ["node_modules/wrangler/bin/wrangler.js", "d1", "execute", "ink-loom", where, "--command", sql, "--json"], { encoding: "utf8" });
if (res.status !== 0) {
  console.error(res.stdout, res.stderr);
  process.exit(1);
}
console.log(code);
