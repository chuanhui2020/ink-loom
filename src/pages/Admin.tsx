import { useQuery } from "@tanstack/react-query";
import { type FormEvent, useEffect, useState } from "react";
import { Link } from "react-router";
import type { AdminAuthor, AdminNovel, Invite } from "../../shared/types";
import { api, errorText } from "../api";
import { queryClient } from "../data";
import { Button, Dialog, formatCost, formatTime, formatWords, Menu, toast } from "../ui";
import { Shell } from "./Shell";

const refresh = () => queryClient.invalidateQueries({ queryKey: ["admin"] });
/** 做一件管理操作。成功后刷新列表，失败时提示 */
async function act(work: () => Promise<unknown>, done: string) {
  try {
    await work();
    toast(done);
  } catch (error) {
    toast(errorText(error), { tone: "error" });
  }
  void refresh();
}
const copy = (text: string, what: string) =>
  navigator.clipboard.writeText(text).then(() => toast(`${what}已复制`), () => toast("没能复制，请手动选中复制", { tone: "error" }));

export function Authors() {
  useEffect(() => {
    document.title = "作者 - InkLoom";
  }, []);
  return <Shell><AuthorList /></Shell>;
}
export function Invites() {
  useEffect(() => {
    document.title = "邀请码 - InkLoom";
  }, []);
  return <Shell><InviteList /></Shell>;
}

function AuthorList() {
  const authors = useQuery({ queryKey: ["admin", "authors"], queryFn: () => api<AdminAuthor[]>("GET", "/admin/authors") });
  const [filter, setFilter] = useState("");
  const [works, setWorks] = useState<AdminAuthor | null>(null);
  const [issued, setIssued] = useState<{ author: AdminAuthor; password: string } | null>(null);
  if (authors.isPending) return <p className="quiet">正在加载……</p>;
  if (authors.error) return <p className="field-error">{errorText(authors.error)} <button type="button" className="link" onClick={() => void authors.refetch()}>重试</button></p>;

  if (authors.data.length === 0) {
    return (
      <>
        <div className="page-head"><h1>作者</h1></div>
        <div className="empty">
          <p>还没有作者。生成一个邀请码发给对方，对方注册后就会出现在这里。</p>
          <Link to="/studio/admin/invites" className="btn primary">去生成邀请码</Link>
        </div>
      </>
    );
  }
  const word = filter.trim().toLowerCase();
  const shown = authors.data.filter((a) => !word || a.name.toLowerCase().includes(word) || a.email.includes(word));
  const disabled = authors.data.filter((a) => a.disabledAt).length;
  const reset = async (author: AdminAuthor) => {
    if (!confirm(`给“${author.name}”换一个随机密码？\n旧密码会失效，已经登录的设备会全部退出。`)) return;
    try {
      setIssued({ author, ...(await api<{ password: string }>("POST", `/admin/authors/${author.id}/password`)) });
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    }
  };
  return (
    <>
      <div className="page-head">
        <h1>作者</h1>
        <p className="quiet">共 {authors.data.length} 位{disabled > 0 && `，${disabled} 位已停用`}</p>
        <span className="spacer" />
        <Link to="/studio/admin/invites" className="btn">邀请作者</Link>
      </div>
      {authors.data.length > 8 && <input type="search" className="people-filter" aria-label="按笔名或邮箱查找" placeholder="按笔名或邮箱查找" value={filter} onChange={(e) => setFilter(e.target.value)} />}
      {shown.length === 0 && <p className="quiet">没有找到。</p>}
      {shown.length > 0 && <table className="authors">
        <thead><tr><th scope="col">作者</th><th scope="col">作品</th><th scope="col">字数</th><th scope="col">已发布</th><th scope="col">30 天花费</th><th scope="col">最近写作</th><th scope="col"><span className="sr-only">操作</span></th></tr></thead>
        <tbody>
        {shown.map((a) => (
          <tr key={a.id} className={a.disabledAt ? "off" : undefined}>
            <th scope="row" title={`${new Date(a.createdAt).toLocaleDateString("zh-CN")} 注册`}>
              <b>{a.name}{a.disabledAt && <span className="tag bad">已停用</span>}</b>
              <span className="quiet">{a.email}</span>
            </th>
            <td data-label="作品">{a.novelCount} 部</td>
            <td data-label="字数">{formatWords(a.wordCount)}</td>
            <td data-label="已发布">{a.publishedCount} 章</td>
            <td data-label="30 天花费">{formatCost(a.costMicros)}</td>
            <td data-label="最近写作">{a.runningJobs > 0 ? `正在写 ${a.runningJobs} 份` : a.lastWroteAt ? formatTime(a.lastWroteAt) : "还没开始"}</td>
            <td className="do"><div className="row">
            <Button onClick={() => setWorks(a)}>已发布作品</Button>
            <Menu
              label={`对${a.name}的操作`}
              items={[
                { label: "重置密码", onSelect: () => void reset(a) },
                a.disabledAt
                  ? { label: "恢复账号", onSelect: () => void act(() => api("PATCH", `/admin/authors/${a.id}`, { disabled: false }), "已恢复，可以重新登录了") }
                  : { label: "停用账号", danger: true, onSelect: () => { if (confirm(`停用“${a.name}”？\n会马上退出登录并停掉正在写的任务，恢复之前不能再登录。\n内容都保留；已发布的作品读者仍能看到，要撤下请到“已发布作品”里操作。`)) void act(() => api("PATCH", `/admin/authors/${a.id}`, { disabled: true }), "已停用"); } },
                {
                  label: "删除账号",
                  danger: true,
                  onSelect: () => {
                    const typed = prompt(`删除后，这个账号的 ${a.novelCount} 部作品、设定、历史版本和模型配置都无法恢复。只是不想让对方登录的话，停用就够了。\n要继续，请输入对方的邮箱：${a.email}`);
                    if (typed !== null) void act(() => api("DELETE", `/admin/authors/${a.id}`, { email: typed }), "账号已删除");
                  },
                },
              ]}
            />
            </div></td>
          </tr>
        ))}
        </tbody>
      </table>}
      {works && <Works author={works} onClose={() => setWorks(null)} />}
      {issued && (
        <Dialog title="新密码" onClose={() => setIssued(null)}>
          <p>“{issued.author.name}”的新密码，只显示这一次：</p>
          <p className="secret"><code>{issued.password}</code><Button onClick={() => void copy(issued.password, "密码")}>复制</Button></p>
          <p className="hint">发给对方，登录后在账号菜单里改成自己的密码。</p>
          <div className="dialog-actions"><Button kind="primary" onClick={() => setIssued(null)}>好了</Button></div>
        </Dialog>
      )}
    </>
  );
}

function Works({ author, onClose }: { author: AdminAuthor; onClose: () => void }) {
  const novels = useQuery({ queryKey: ["admin", "novels", author.id], queryFn: () => api<AdminNovel[]>("GET", `/admin/authors/${author.id}/novels`) });
  const block = (n: AdminNovel, blocked: boolean) => {
    if (blocked && !confirm(`撤下《${n.title}》？\n读者会马上看不到它，作者也不能再发布，直到你恢复。草稿不受影响。`)) return;
    void act(() => api("PATCH", `/admin/novels/${n.id}`, { blocked }), blocked ? "已撤下" : "已恢复，读者又能看到了");
  };
  return (
    <Dialog title={`${author.name}的已发布作品`} onClose={onClose}>
      {novels.isPending && <p className="quiet">正在加载……</p>}
      {novels.error && <p className="field-error">{errorText(novels.error)}</p>}
      {novels.data?.length === 0 && <p className="quiet">还没有发布过作品。没发布的作品不会列在这里。</p>}
      <ul className="people">
        {novels.data?.map((n) => (
          <li key={n.id} className={n.blockedAt ? "off" : undefined}>
            <div className="who">
              <b>{n.title}{n.blockedAt && <span className="tag bad">已撤下</span>}</b>
              <span className="quiet numbers">{n.publishedCount} 章，{formatWords(n.publishedWords)}{n.latestAt !== null && `，${formatTime(n.latestAt)}更新`}</span>
            </div>
            {!n.blockedAt && n.publishedCount > 0 && <a className="btn" href={`/n/${n.slug}`} target="_blank" rel="noopener">查看</a>}
            <Button onClick={() => block(n, !n.blockedAt)}>{n.blockedAt ? "恢复" : "撤下"}</Button>
          </li>
        ))}
      </ul>
    </Dialog>
  );
}

function InviteList() {
  const invites = useQuery({ queryKey: ["admin", "invites"], queryFn: () => api<Invite[]>("GET", "/admin/invites") });
  const [busy, setBusy] = useState(false);
  const create = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = e.currentTarget;
    setBusy(true);
    await act(() => api("POST", "/admin/invites", { note: String(new FormData(form).get("note") ?? "") }), "已生成");
    form.reset();
    setBusy(false);
  };
  return (
    <>
      <div className="page-head"><h1>邀请码</h1></div>
      <form className="invite-form" onSubmit={create}>
        <input name="note" maxLength={60} aria-label="备注" placeholder="备注，比如给谁用的（可以不填）" />
        <Button type="submit" kind="primary" busy={busy}>生成邀请码</Button>
      </form>
      <p className="hint">一个码只能注册一个账号，用掉就失效。</p>
      {invites.isPending && <p className="quiet">正在加载……</p>}
      {invites.error && <p className="field-error">{errorText(invites.error)}</p>}
      {invites.data?.length === 0 && <p className="quiet">还没有邀请码。</p>}
      <ul className="people">
        {invites.data?.map((i) => (
          <li key={i.code} className={i.usedAt ? "off" : undefined}>
            <div className="who">
              <b><code>{i.code}</code>{i.role === "admin" && <span className="tag">{i.usedAt ? "管理员" : "注册后接任管理员"}</span>}</b>
              <span className="quiet">
                {i.note && `${i.note}，`}{i.usedAt ? `${formatTime(i.usedAt)}已使用：${i.usedBy ?? "账号已删除"}` : `${formatTime(i.createdAt)}生成，还没用`}
              </span>
            </div>
            {!i.usedAt && <Button onClick={() => void copy(i.code, "邀请码")}>复制</Button>}
            {!i.usedAt && <Button kind="danger" onClick={() => { if (confirm("作废这个邀请码？")) void act(() => api("DELETE", `/admin/invites/${i.code}`), "已作废"); }}>作废</Button>}
          </li>
        ))}
      </ul>
    </>
  );
}
