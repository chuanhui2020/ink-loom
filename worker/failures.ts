import { lt, sql } from "drizzle-orm";
import { type ModelError, scrub } from "./ai/errors";
import type { Reply } from "./ai/adapters";
import type { Db } from "./lib";
import { failures, user } from "./schema";

const KEEP = 90 * 24 * 60 * 60 * 1000;
const DETAIL_MAX = 2000;

/** 流写到一半才来的报错、连不上时的底层原因，都不在 HTTP 响应里，在错误对象上 */
function hidden(error: unknown): string {
  const e = (error ?? {}) as { error?: unknown; cause?: unknown };
  if (e.error) return typeof e.error === "string" ? e.error : JSON.stringify(e.error);
  return e.cause instanceof Error ? e.cause.message : "";
}

/** 从分好类的错误和对方的响应里，取出要给管理员看的部分 */
export const describeFailure = (error: ModelError, original: unknown, reply: Reply, apiKey: string) => ({
  kind: error.kind,
  message: scrub(error.message, apiKey),
  detail: scrub((reply.body || hidden(original)).trim(), apiKey).slice(0, DETAIL_MAX),
  httpStatus: reply.status,
  requestId: reply.requestId,
});
export type FailureText = ReturnType<typeof describeFailure>;

type NewFailure = Omit<typeof failures.$inferInsert, "authorId"> & { authorId?: string };
/** 同一条写两次只算一次。作者可能刚被删掉，那就不记是谁 */
export const insertFailure = (db: Db, { authorId, ...row }: NewFailure) =>
  db.insert(failures).values({ ...row, authorId: authorId ? sql`(select ${user.id} from ${user} where ${user.id} = ${authorId})` : null }).onConflictDoNothing();
export const dropOldFailures = (db: Db) => db.delete(failures).where(lt(failures.createdAt, Date.now() - KEEP));

/** 不跟着任务结果一起写的失败。记不上也不能影响正事 */
export async function recordFailure(db: Db, row: NewFailure): Promise<void> {
  try {
    await db.batch([insertFailure(db, row), dropOldFailures(db)]);
  } catch (error) {
    console.error("record failure failed", row.id, error);
  }
}
