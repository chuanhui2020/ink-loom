import { readFileSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { expect, test } from "vitest";

const run = (db: DatabaseSync, name: string) => {
  for (const sql of readFileSync(`migrations/${name}.sql`, "utf8").split("--> statement-breakpoint")) db.exec(sql);
};

test("供应商改为全站共用：管理员的连同模型都保留，作者自己填的不带过去", () => {
  // D1 上外键一直开着，这里也开着
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: true });
  run(db, "0000_init");
  run(db, "0001_admin");
  for (const [id, role] of [["boss", "admin"], ["wang", "author"]] as const) {
    db.prepare("insert into user (id, name, email, email_verified, role) values (?, ?, ?, 0, ?)").run(id, id, `${id}@ink.test`, role);
    db.prepare("insert into ai_providers values (?, ?, ?, 'openai', 'https://x.test/v1', 'auto', ?, '…1234', 1)").run(`p-${id}`, id, id, `cipher-${id}`);
    db.prepare("insert into ai_models values (?, ?, 'm', ?, '{}', '{}', 1)").run(`m-${id}`, `p-${id}`, id);
    db.prepare("insert into action_defaults values (?, 'chapter', ?, '{}')").run(id, `m-${id}`);
  }
  db.prepare("insert into action_defaults values ('wang', 'polish', 'm-boss', '{\"effort\":\"low\"}')").run();
  run(db, "0002_shared_models");

  const all = (sql: string) => db.prepare(sql).all().map((r) => ({ ...r }));
  expect(all("select id, name, key_cipher from ai_providers")).toEqual([{ id: "p-boss", name: "boss", key_cipher: "cipher-boss" }]);
  expect(all("select id, provider_id, label from ai_models")).toEqual([{ id: "m-boss", provider_id: "p-boss", label: "boss" }]);
  expect(all("select author_id, action, model_id, params from action_defaults order by author_id")).toEqual([
    { author_id: "boss", action: "chapter", model_id: "m-boss", params: "{}" },
    { author_id: "wang", action: "polish", model_id: "m-boss", params: '{"effort":"low"}' },
  ]);
  expect(all("pragma foreign_key_check")).toEqual([]);
  expect(all("select count(*) as n from user")).toEqual([{ n: 2 }]);

  // 删管理员账号不影响模型；删供应商仍会带走它的模型和默认设置
  db.exec("delete from user where id = 'boss'");
  expect(all("select id from ai_models")).toHaveLength(1);
  db.exec("delete from ai_providers");
  expect(all("select * from ai_models")).toEqual([]);
  expect(all("select * from action_defaults")).toEqual([]);
});

test("旧摘要：和生成结果一致的算模型写的，其余当作者改过", () => {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  for (const name of ["0000_init", "0001_admin", "0002_shared_models", "0003_failures"]) run(db, name);
  const summaries = { model: "模型写的。", edited: "模型写的，作者改了。", hand: "作者自己写的。", none: "" };
  for (const [id, summary] of Object.entries(summaries)) {
    db.prepare("insert into volumes (id, novel_id, title, position, summary) values (?, 'n', ?, 0, ?)").run(id, id, summary);
    db.prepare("insert into chapters (id, novel_id, volume_id, title, position, summary, created_at, updated_at) values (?, 'n', 'model', ?, 0, ?, 1, 1)").run(id, id, summary);
  }
  const job = db.prepare("insert into generation_jobs (id, author_id, novel_id, chapter_id, volume_id, group_id, action, model, request, manifest, status, disposition, text, usage, created_at) values (?, 'u', 'n', ?, ?, 'g', ?, '{}', '{}', '[]', 'done', 'auto', '模型写的。', '{}', 1)");
  for (const id of ["model", "edited"]) {
    job.run(`c-${id}`, id, null, "summarize");
    job.run(`v-${id}`, null, id, "summarizeVolume");
  }
  run(db, "0004_summary_edits");
  for (const table of ["chapters", "volumes"]) {
    expect(db.prepare(`select id, summary_edited as edited, summary_at as at from ${table} order by id`).all().map((r) => ({ ...r }))).toEqual([
      { id: "edited", edited: 1, at: null }, { id: "hand", edited: 1, at: null }, { id: "model", edited: 0, at: null }, { id: "none", edited: 0, at: null },
    ]);
  }
});
