import { QueryClientProvider } from "@tanstack/react-query";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { createBrowserRouter, Navigate, Outlet, RouterProvider, useLocation } from "react-router";
import { ApiFailure, errorText } from "./api";
import { queryClient, useMe } from "./data";
import type { Role } from "../shared/types";
import { Authors, Invites } from "./pages/Admin";
import { Failures } from "./pages/Failures";
import { Login } from "./pages/Login";
import { Models } from "./pages/Models";
import { Settings } from "./pages/Settings";
import { Shelf } from "./pages/Shelf";
import { Studio } from "./studio/Studio";
import "./styles.css";
import "./writing";
import { Button, Toasts } from "./ui";

function RequireAuth() {
  const me = useMe();
  const location = useLocation();
  if (me.isPending) return <p className="page-note">正在打开……</p>;
  if (me.error instanceof ApiFailure && me.error.status === 401) {
    return <Navigate to={`/studio/login?next=${encodeURIComponent(location.pathname)}`} replace />;
  }
  if (me.error) {
    return (
      <div className="page-note">
        <p>{errorText(me.error)}</p>
        <Button onClick={() => void me.refetch()}>重试</Button>
      </div>
    );
  }
  return <Outlet />;
}

/** 管理员只管理作者，作者只写作，各有各的页面。走错了就送回自己的首页 */
function Only({ role }: { role: Role }) {
  const mine = useMe().data?.role;
  if (mine === role) return <Outlet />;
  return <Navigate to={mine === "admin" ? "/studio/admin" : "/studio"} replace />;
}

const router = createBrowserRouter([
  { path: "/studio/login", element: <Login /> },
  {
    element: <RequireAuth />,
    children: [
      {
        element: <Only role="admin" />,
        children: [
          { path: "/studio/admin", element: <Authors /> },
          { path: "/studio/admin/models", element: <Models /> },
          { path: "/studio/admin/failures", element: <Failures /> },
          { path: "/studio/admin/invites", element: <Invites /> },
        ],
      },
      {
        element: <Only role="author" />,
        children: [
          { path: "/studio", element: <Shelf /> },
          { path: "/studio/settings", element: <Settings /> },
          { path: "/studio/:novelId/:chapterId?", element: <Studio /> },
        ],
      },
    ],
  },
  { path: "*", element: <Navigate to="/studio" replace /> },
]);

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      <Toasts />
    </QueryClientProvider>
  </StrictMode>,
);
