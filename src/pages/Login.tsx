import { type FormEvent, useState } from "react";
import { Navigate, useNavigate, useSearchParams } from "react-router";
import { api, ApiFailure, errorText } from "../api";
import { queryClient, useMe } from "../data";
import { Button, Field } from "../ui";

const loginError = (error: unknown) => {
  if (error instanceof ApiFailure && error.status === 401) return "邮箱或密码不对";
  if (error instanceof ApiFailure && error.status === 429) return "尝试太频繁，请过一分钟再试";
  return errorText(error);
};

export function Login() {
  const [mode, setMode] = useState<"login" | "register">("login");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const me = useMe();
  const wanted = params.get("next") ?? "";
  const next = /^\/studio(\/|$)/.test(wanted) && !wanted.startsWith("/studio/login") ? wanted : "/studio";

  if (me.data) return <Navigate to={next} replace />;

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const form = Object.fromEntries(new FormData(e.currentTarget)) as Record<string, string>;
    setBusy(true);
    setError(null);
    try {
      if (mode === "login") await api("POST", "/auth/sign-in/email", { email: form.email, password: form.password });
      else await api("POST", "/register", form);
      await queryClient.resetQueries({ queryKey: ["me"] });
      void navigate(next, { replace: true });
    } catch (err) {
      setError(mode === "login" ? loginError(err) : errorText(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <main className="login">
      <h1><img src="/icon.svg" alt="" width="40" height="40" />InkLoom</h1>
      <p className="lede">写小说的地方。你定故事，AI 帮你把它写出来。</p>
      <form onSubmit={submit} key={mode}>
        {mode === "register" && (
          <>
            <Field label="邀请码">{(id) => <input id={id} name="inviteCode" required autoFocus autoComplete="off" />}</Field>
            <Field label="笔名" hint="读者会看到这个名字">{(id) => <input id={id} name="name" required maxLength={40} autoComplete="nickname" />}</Field>
          </>
        )}
        <Field label="邮箱">{(id) => <input id={id} name="email" type="email" required autoFocus={mode === "login"} autoComplete="email" />}</Field>
        <Field label="密码" hint={mode === "register" ? "至少 8 位" : undefined}>
          {(id) => <input id={id} name="password" type="password" required minLength={mode === "register" ? 8 : undefined} autoComplete={mode === "login" ? "current-password" : "new-password"} />}
        </Field>
        {error && <p className="field-error" role="alert">{error}</p>}
        <Button type="submit" kind="primary" busy={busy}>{mode === "login" ? "登录" : "注册"}</Button>
      </form>
      <button type="button" className="link" onClick={() => { setError(null); setMode(mode === "login" ? "register" : "login"); }}>
        {mode === "login" ? "有邀请码？去注册" : "已有账号？去登录"}
      </button>
    </main>
  );
}
