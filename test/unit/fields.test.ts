import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { FieldConflict, PendingFields } from "../../src/fields";

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

test("切页与生成同时等待同一份输入，保存过程中又改的内容按顺序全部保存", async () => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  const save = vi.fn(async (_text: string) => pending);
  const onError = vi.fn();
  const group = new PendingFields<string>(onError);
  const form = group.open("a", "旧摘要", save);
  form.change("第一稿");
  const first = form.flush();
  const preview = group.flush();
  const reopened = group.open("a", "旧摘要", save);
  expect(reopened).toBe(form);
  reopened.receive("服务端旧值");
  expect(reopened.state().value).toBe("第一稿");
  reopened.change("第二稿");
  const generate = group.flush();
  expect(save).toHaveBeenCalledTimes(1);
  release();
  expect(await Promise.all([first, preview, generate])).toEqual([true, true, true]);
  await vi.runAllTimersAsync();
  expect(save.mock.calls).toEqual([["第一稿", "旧摘要"], ["第二稿", "第一稿"]]);
  expect(form.state()).toEqual({ value: "第二稿", status: "saved" });
  expect(group.size).toBe(0);
  expect(onError).not.toHaveBeenCalled();
  form.receive("外面已更新");
  expect(form.state().value).toBe("外面已更新");
});

test("未保存内容按字段编号隔离。失败时保留手改，切章回来可以重试", async () => {
  const error = new Error("断网");
  const save = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
  const change = vi.fn();
  const onError = vi.fn();
  const group = new PendingFields<string>(onError, change);
  const first = group.open("a", "早", save);
  const later = group.open("b", "晚", save);
  first.change("刚改过的摘要");
  later.change("后面一章的摘要");
  const earlier = (id: string) => id === "a";
  expect(await group.flush(earlier)).toBe(false);
  expect(save.mock.calls).toEqual([["刚改过的摘要", "早"]]);
  expect(onError).toHaveBeenCalledWith(error);
  expect(group.size).toBe(2);
  const reopened = group.open("a", "早", save);
  reopened.receive("早");
  expect(reopened.state()).toEqual({ value: "刚改过的摘要", status: "error" });
  expect(await reopened.flush()).toBe(true);
  expect(group.size).toBe(1);
  expect(change).toHaveBeenLastCalledWith(true);
  await vi.advanceTimersByTimeAsync(801);
  expect(save.mock.calls).toEqual([["刚改过的摘要", "早"], ["刚改过的摘要", "早"], ["后面一章的摘要", "晚"]]);
  expect(group.size).toBe(0);
  expect(change).toHaveBeenLastCalledWith(false);
  expect(group.open("a", "新值", save).state().value).toBe("新值");
});

test("停手前改回原值不发请求，保存途中改回原值则补发一次", async () => {
  const group = new PendingFields<string>(vi.fn());
  const save = vi.fn(async (_text: string) => {});
  const field = group.open("a", "原值", save);
  const notify = vi.fn();
  const stop = field.subscribe(notify);
  field.change("新值");
  field.change("原值");
  await vi.advanceTimersByTimeAsync(801);
  expect(save).not.toHaveBeenCalled();
  expect(group.size).toBe(0);
  expect(notify).toHaveBeenCalledTimes(3);
  stop();
  field.change("新值");
  const running = field.flush();
  field.change("原值");
  expect(await running).toBe(true);
  expect(save.mock.calls).toEqual([["新值", "原值"], ["原值", "新值"]]);
  expect(notify).toHaveBeenCalledTimes(3);
  expect(group.size).toBe(0);
});

test("前情在服务器已保存但响应丢失，撤销后预览会补写原值", async () => {
  let server = "最早的卷大纲";
  const save = vi.fn(async (text: string, base: string) => {
    if (server !== base) throw new FieldConflict(server, "原值有变化");
    server = text;
    if (text === "中间稿") throw new Error("响应中断");
  });
  const group = new PendingFields<string>(vi.fn());
  const field = group.open("a", server, save);
  field.change("中间稿");
  expect(await field.flush()).toBe(false);
  expect(server).toBe("中间稿");
  field.change("最早的卷大纲");
  expect(await group.flush()).toBe(true);
  expect(server).toBe("最早的卷大纲");
  expect(save.mock.calls).toEqual([
    ["中间稿", "最早的卷大纲"], ["最早的卷大纲", "最早的卷大纲"], ["最早的卷大纲", "中间稿"],
  ]);
  expect(group.size).toBe(0);
});

test("发现冲突就暂停保存，切页和 Ctrl+S 不会覆盖手改，合并后再按最新值保存", async () => {
  let server = "别处的修改";
  const save = vi.fn(async (text: string, base: string) => {
    if (server !== base) throw new FieldConflict(server, "原值有变化");
    server = text;
  });
  const group = new PendingFields<string>(vi.fn());
  const field = group.open("a", "原始", save);
  field.change("手改");
  expect(await field.flush()).toBe(false);
  const reopened = group.open("a", server, save);
  reopened.receive(server);
  expect(reopened.state()).toEqual({ value: "手改", other: "别处的修改", status: "conflict" });
  reopened.change("合并的文字");
  await vi.advanceTimersByTimeAsync(1000);
  expect(await group.flush()).toBe(false);
  expect(save).toHaveBeenCalledTimes(1);
  server = "第三份";
  await reopened.resolve("local");
  expect(server).toBe("第三份");
  expect(reopened.state()).toEqual({ value: "合并的文字", other: "第三份", status: "conflict" });
  await reopened.resolve("local");
  expect(save).toHaveBeenLastCalledWith("合并的文字", "第三份");
  expect(server).toBe("合并的文字");
  expect(group.size).toBe(0);
});

test("另一窗口清空了摘要也能采用空值，不会触发额外保存", async () => {
  const save = vi.fn().mockRejectedValue(new FieldConflict("", "原值有变化"));
  const group = new PendingFields<string>(vi.fn());
  const field = group.open("a", "原始", save);
  field.change("手改");
  await field.flush();
  await field.resolve("other");
  expect(field.state()).toEqual({ value: "", status: "saved" });
  expect(await group.flush()).toBe(true);
  expect(save).toHaveBeenCalledTimes(1);
  expect(group.size).toBe(0);
});

test("删除后不再补写，迟到的错误不能恢复已清除的队列或覆盖其他章节的冲突", async () => {
  let reject!: () => void;
  const running = new Promise<void>((_, fail) => { reject = () => fail(new Error("删除了")); });
  const onError = vi.fn();
  const save = vi.fn(async () => running);
  const group = new PendingFields<string>(onError);
  const first = group.open("1", "原摘要", save);
  const second = group.open("2", "原摘要", async () => { throw new FieldConflict("手改", "已更新"); });
  second.change("新摘要");
  expect(await second.flush()).toBe(false);
  first.change("未响应的修改");
  const wait = first.flush();
  first.change("排队的新修改");
  group.discard("1");
  reject();
  await wait;
  await vi.runAllTimersAsync();
  expect(save).toHaveBeenCalledTimes(1);
  expect(onError).toHaveBeenCalledTimes(1);
  expect(group.size).toBe(1);
  expect(group.conflict).toBe("2");
  group.discard();
  expect(group.size).toBe(0);
  expect(group.conflict).toBeUndefined();
});
