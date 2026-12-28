import { type FormEvent, type ReactNode, useState } from "react";
import { Link, NavLink, useLocation } from "react-router";
import { api, ApiFailure, errorText } from "../api";
import { queryClient, useMe } from "../data";
import { unsyncedChapters } from "../editor/sync";
import { Button, Dialog, Field, IconButton, Menu, toast, toggleTheme } from "../ui";

/** 工作台以外的页面共用的外壳：导航的位置不变，当前在哪一页一眼能看到 */
export function Shell({ children }: { children: ReactNode }) {
  const me = useMe();
  const [changing, setChanging] = useState(false);
  const admin = me.data?.role === "admin";
  const signOut = async () => {
    if (unsyncedChapters() > 0 && !confirm("有内容还没同步到服务器。退出后它们仍留在这台电脑上，确定退出吗？")) return;
    try {
      await api("POST", "/auth/sign-out", {});
      queryClient.clear();
      location.assign("/studio/login");
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    }
  };
  return (
    <div className="site">
      <header className="sitebar">
        <div className="sitebar-in">
          <Link to={admin ? "/studio/admin" : "/studio"} className="brand"><img src="/icon.svg" alt="" width="26" height="26" />InkLoom</Link>
          <nav className="sitenav" aria-label="主导航">
            {admin ? (
              <>
                <NavLink to="/studio/admin" end>作者</NavLink>
                <NavLink to="/studio/admin/models">模型</NavLink>
                <NavLink to="/studio/admin/failures">失败记录</NavLink>
                <NavLink to="/studio/admin/invites">邀请码</NavLink>
              </>
            ) : (
              <>
                <NavLink to="/studio" end>我的作品</NavLink>
                <NavLink to="/studio/settings">设置</NavLink>
              </>
            )}
          </nav>
          <span className="spacer" />
          <IconButton icon="sun" label="切换深色和浅色" onClick={toggleTheme} />
          <Menu
            label={`账号：${me.data?.name ?? ""}`}
            text={me.data?.name || "账号"}
            items={[{ label: "修改密码", onSelect: () => setChanging(true) }, { label: "退出登录", onSelect: () => void signOut() }]}
          />
        </div>
      </header>
      <main className="page">{children}</main>
      {changing && <ChangePassword onClose={() => setChanging(false)} />}
    </div>
  );
}

/** 一页里分几块时用。每块有自己的地址（#名字），刷新、后退和发链接都还在原处 */
export function useSection<K extends string>(sections: Record<K, string>): K {
  const wanted = useLocation().hash.slice(1);
  const keys = Object.keys(sections) as K[];
  return keys.find((k) => k === wanted) ?? keys[0]!;
}
export function Sections<K extends string>({ title, sections, current, children }: { title: string; sections: Record<K, string>; current: K; children: ReactNode }) {
  return (
    <div className="sections">
      <h1 className="sr-only">{title}</h1>
      <nav aria-label={`${title}的分区`}>
        {(Object.keys(sections) as K[]).map((key) => (
          <Link key={key} to={`#${key}`} aria-current={key === current ? "page" : undefined}>{sections[key]}</Link>
        ))}
      </nav>
      <div className="section-body">{children}</div>
    </div>
  );
}

function ChangePassword({ onClose }: { onClose: () => void }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const { currentPassword, newPassword } = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError(null);
    try {
      await api("POST", "/auth/change-password", { currentPassword, newPassword, revokeOtherSessions: true });
      toast("密码已修改，其他设备已退出登录");
      onClose();
    } catch (err) {
      const failure = err instanceof ApiFailure ? err : null;
      setError(failure?.code === "INVALID_PASSWORD" ? "当前密码不对" : failure?.status === 429 ? "尝试太频繁，请过一会儿再试" : errorText(err));
      setBusy(false);
    }
  };
  return (
    <Dialog title="修改密码" onClose={onClose}>
      <form onSubmit={submit}>
        <Field label="当前密码">{(id) => <input id={id} name="currentPassword" type="password" required autoFocus autoComplete="current-password" />}</Field>
        <Field label="新密码" hint="至少 8 位" error={error}>{(id) => <input id={id} name="newPassword" type="password" required minLength={8} maxLength={128} autoComplete="new-password" />}</Field>
        <div className="dialog-actions">
          <Button onClick={onClose}>取消</Button>
          <Button type="submit" kind="primary" busy={busy}>修改</Button>
        </div>
      </form>
    </Dialog>
  );
}
