import { useQuery } from "@tanstack/react-query";
import { useMemo } from "react";
import {
  type Action, type ActionDefault, type AuthorSettings, type BibleEntry, type GenerateInput, HELPER_ACTIONS, type Job, type ModelOption, type ModelParams, type TrayJob,
} from "../../shared/types";
import { api, ApiFailure, errorText } from "../api";
import { queryClient } from "../data";
import { toast } from "../ui";
import { refreshJobs, waitForJob } from "./feed";

/** 管理员提供的模型，作者只能从里面选 */
export const useModelList = () => useQuery({ queryKey: ["models"], queryFn: () => api<ModelOption[]>("GET", "/models"), staleTime: 60_000 });
export const useActionDefaults = () => useQuery({ queryKey: ["action-defaults"], queryFn: () => api<ActionDefault[]>("GET", "/action-defaults"), staleTime: 60_000 });
export const useAuthorSettings = () => useQuery({ queryKey: ["author-settings"], queryFn: () => api<AuthorSettings>("GET", "/author-settings"), staleTime: 60_000 });
export const useBible = (novelId: string) => useQuery({ queryKey: ["bible", novelId], queryFn: () => api<BibleEntry[]>("GET", `/novels/${novelId}/bible`), staleTime: 60_000 });

/** 这一章还没处理的 AI 稿 */
export const usePending = (chapterId: string) =>
  useQuery({
    queryKey: ["pending", chapterId],
    queryFn: () => api<Job[]>("GET", `/chapters/${chapterId}/jobs`),
    staleTime: 10_000,
  });

/** 全书最近的任务。有任务在跑时定时刷新，别的章节写好了也能知道 */
export const useNovelJobs = (novelId: string) =>
  useQuery({
    queryKey: ["jobs", novelId],
    queryFn: () => api<TrayJob[]>("GET", `/novels/${novelId}/jobs?view=tray`),
    staleTime: 5000,
    refetchInterval: (query) => (query.state.data?.some((j) => j.status === "running") ? 5000 : false),
  });

const NONE: ModelOption[] = [];
export function useModels(): { models: ModelOption[]; ready: boolean } {
  const { data, isPending } = useModelList();
  return { models: data ?? NONE, ready: !isPending };
}

const isHelper = (action: Action) => (HELPER_ACTIONS as readonly string[]).includes(action);

/** 和服务端的挑选规则一致：先看这个动作的默认模型；没设的话正文用第一个，辅助动作用最便宜的 */
export function pickModel(models: ModelOption[], defaults: ActionDefault[], action: Action): { model: ModelOption | null; params: ModelParams } {
  const preset = defaults.find((d) => d.action === action);
  const chosen = preset && models.find((m) => m.id === preset.modelId);
  if (chosen) return { model: chosen, params: preset.params };
  if (!isHelper(action)) return { model: models[0] ?? null, params: {} };
  const byPrice = [...models].sort((a, b) => Number(a.price.output === 0) - Number(b.price.output === 0) || a.price.output - b.price.output);
  return { model: byPrice[0] ?? null, params: {} };
}

export function useActionModel(action: Action) {
  const { models, ready } = useModels();
  const defaults = useActionDefaults();
  const picked = useMemo(() => pickModel(models, defaults.data ?? [], action), [models, defaults.data, action]);
  /** 换了就记住，下次还是它 */
  const choose = (modelId: string, params: ModelParams = {}) => {
    queryClient.setQueryData<ActionDefault[]>(["action-defaults"], (old) => [...(old ?? []).filter((d) => d.action !== action), { action, modelId, params }]);
    api("PUT", `/action-defaults/${action}`, { modelId, params }).catch((error) => {
      toast(errorText(error), { tone: "error" });
      void queryClient.invalidateQueries({ queryKey: ["action-defaults"] });
    });
  };
  return { ...picked, models, ready: ready && !defaults.isPending, choose };
}

/** 要用到模型的请求。选中的模型刚被管理员撤下时，把手里的列表也更新掉，下一次就能选对 */
export async function askModel<T = Job>(path: string, input: unknown, signal?: AbortSignal): Promise<T> {
  try {
    return await api<T>("POST", path, input, { signal });
  } catch (error) {
    if (error instanceof ApiFailure && error.code === "model_gone") {
      void queryClient.invalidateQueries({ queryKey: ["models"] });
      void queryClient.invalidateQueries({ queryKey: ["action-defaults"] });
    }
    throw error;
  }
}

export async function startJob(chapterId: string, input: GenerateInput): Promise<Job> {
  const job = await askModel(`/chapters/${chapterId}/generate`, input);
  addPending(chapterId, job);
  return job;
}
export function addPending(chapterId: string, job: Job) {
  queryClient.setQueryData<Job[]>(["pending", chapterId], (old) => (old?.some((j) => j.id === job.id) ? old : [...(old ?? []), job]));
  void queryClient.invalidateQueries({ queryKey: ["jobs"] });
}

/** 等辅助动作完成，保留任务编号以便从结果查看当时的清单。 */
export async function runHelper(path: string, input: Partial<GenerateInput>) {
  const job = await askModel(path, input);
  void queryClient.invalidateQueries({ queryKey: ["jobs"] });
  const done = job.status === "running" ? await waitForJob(job.id) : job;
  if (done.status !== "done" || !done.text?.trim()) throw new Error(done.error ?? "没有写出内容，请再试一次");
  return { id: done.id, text: done.text, summaryResult: done.summaryResult };
}

export async function settleJob(jobId: string, disposition: "accepted" | "discarded" | "pending") {
  await api("POST", `/jobs/${jobId}/settle`, { disposition });
  refreshJobs();
}
