import type { Editor } from "@tiptap/core";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router";
import { type ChapterMeta, type NovelDetail } from "../../shared/types";
import { type Continuation, ContinueButton, SelectionBar, useContinuation } from "../ai/actions";
import { ChapterBriefProvider, useBrief, useFlushMaterials } from "../ai/brief";
import { useBible } from "../ai/data";
import { DraftLayer } from "../ai/Drafts";
import { type Picks, storedPicks } from "../ai/picks";
import { summarizePublished } from "../ai/summaries";
import { api, ApiFailure, errorText } from "../api";
import { Forms, useBookForms, useNewBookForms } from "../autosave";
import { type Command, Palette, useCommands, useShortcut } from "../commands";
import { chapterKey, loadChapter, orderedChapters, patchChapterMeta, queryClient, refreshNovel, useNovel } from "../data";
import { type Counts, countEditor, ProseEditor } from "../editor/ProseEditor";
import { type ChapterSync, openChapter, type SaveState } from "../editor/sync";
import { Button, Icon, IconButton, Menu, toast, toggleTheme, useStored } from "../ui";
import { LookButton } from "../writing";
import { ConflictDialog, HistoryDialog, NovelDialog } from "./dialogs";
import { Outline } from "./Outline";
import { BibleTab } from "./panel/Bible";
import { BriefTab } from "./panel/Brief";
import { ContextTab } from "./panel/Context";
import { StoryTab } from "./panel/Story";
import { Tray } from "./Tray";

export function Studio() {
  const { novelId = "", chapterId } = useParams();
  const novel = useNovel(novelId);
  if (novel.isPending) return <p className="page-note">正在打开作品……</p>;
  if (novel.error && !novel.data) {
    return (
      <div className="page-note">
        <p>{errorText(novel.error)}</p>
        <p><Link to="/studio">回到我的作品</Link></p>
      </div>
    );
  }
  const detail = novel.data;
  const ordered = orderedChapters(detail);
  const chapter = ordered.find((c) => c.id === chapterId);
  if (!chapter) {
    const last = localStorage.getItem(`last:${novelId}`);
    const target = ordered.find((c) => c.id === last) ?? ordered[0];
    if (target) return <Navigate to={`/studio/${novelId}/${target.id}`} replace />;
  }
  return <Workspace key={novelId} detail={detail} chapter={chapter ?? null} />;
}

function Workspace({ detail, chapter }: { detail: NovelDetail; chapter: ChapterMeta | null }) {
  const { novel } = detail;
  const forms = useNewBookForms(novel.id);
  const conflict = useSyncExternalStore(forms.subscribe, forms.firstConflict);
  const [showOutline, setShowOutline] = useStored("panel:outline", matchMedia("(min-width: 901px)").matches);
  const [focus, setFocus] = useState(false);
  const [dialog, setDialog] = useState<"info" | "writing" | null>(null);
  const [showPanel, setShowPanel] = useStored("panel:right", matchMedia("(min-width: 1100px)").matches);
  // 窄屏上两侧都是盖在稿子上的抽屉，一次只开一个
  const narrow = () => matchMedia("(max-width: 900px)").matches;
  // 窄屏上选好一章就把目录收起来，露出稿子
  const opened = useRef(chapter?.id);
  useEffect(() => {
    if (opened.current !== chapter?.id && narrow()) setShowOutline(false);
    opened.current = chapter?.id;
  }, [chapter?.id]);

  const navigate = useNavigate();
  const [palette, setPalette] = useState(false);
  const toggleOutline = () => { setShowOutline(focus || !showOutline); setFocus(false); if (narrow()) setShowPanel(false); };
  const togglePanel = () => { setShowPanel(!showPanel); if (narrow()) setShowOutline(false); };
  const openTab = (tab: Tab) => {
    localStorage.setItem("panel:tab", JSON.stringify(tab));
    window.dispatchEvent(new CustomEvent("panel:tab", { detail: tab }));
    setFocus(false);
    setShowPanel(true);
    if (narrow()) setShowOutline(false);
  };
  useShortcut("k", () => setPalette(true));
  useShortcut("\\", toggleOutline);
  const ordered = orderedChapters(detail);
  const at = ordered.findIndex((c) => c.id === chapter?.id);
  const go = (c: ChapterMeta | undefined) => c && void navigate(`/studio/${novel.id}/${c.id}`);
  const inVolume = conflict?.kind === "volume" || conflict?.kind === "outline";
  const target = conflict && (inVolume
    ? chapter?.volumeId === conflict.id ? chapter : ordered.find((c) => c.volumeId === conflict.id)
    : ordered.find((c) => c.id === conflict.id));
  const reviewConflict = () => {
    if (!conflict) return;
    if (target && target.id !== chapter?.id) go(target);
    openTab(conflict.kind === "brief" ? "brief" : "story");
    requestAnimationFrame(() => document.querySelector<HTMLElement>(`.material-conflict[aria-label="${conflict.label}保存冲突"]`)?.focus());
  };
  useCommands([
    ...ordered.filter((c) => c.id !== chapter?.id).map((c): Command => ({ id: `go:${c.id}`, label: c.title, group: detail.volumes.find((v) => v.id === c.volumeId)?.title ?? "", run: () => go(c) })),
    ...(at > 0 ? [{ id: "prev", label: "打开上一章", group: "章节", run: () => go(ordered[at - 1]) }] : []),
    ...(at >= 0 && at < ordered.length - 1 ? [{ id: "next", label: "打开下一章", group: "章节", run: () => go(ordered[at + 1]) }] : []),
    ...(Object.keys(TABS) as Tab[]).map((key): Command => ({ id: `tab:${key}`, label: `打开${TABS[key]}`, group: "面板", run: () => openTab(key) })),
    { id: "outline", label: showOutline ? "收起目录" : "展开目录", group: "界面", keys: "Mod+\\", run: toggleOutline },
    { id: "focus", label: focus ? "退出专注模式" : "专注模式", group: "界面", run: () => setFocus(!focus) },
    { id: "theme", label: "切换深色和浅色", group: "界面", run: toggleTheme },
    { id: "writing", label: "全书写作设置", group: "作品", run: () => setDialog("writing") },
    { id: "info", label: "作品信息、导入和导出", group: "作品", run: () => setDialog("info") },
    { id: "settings", label: "设置：选模型、用量、提示词模板", group: "作品", run: () => void navigate("/studio/settings") },
    { id: "shelf", label: "我的作品", group: "作品", run: () => void navigate("/studio") },
  ]);

  useEffect(() => {
    if (chapter) localStorage.setItem(`last:${novel.id}`, chapter.id);
    document.title = chapter ? `${chapter.title} - ${novel.title}` : novel.title;
  }, [chapter, novel.id, novel.title]);

  return (
    <div className={`studio ${focus ? "focus" : ""}`}>
      <header className="topbar">
        <Link to="/studio" className="icon-btn" aria-label="回到我的作品" title="回到我的作品"><Icon name="back" /></Link>
        {!focus && <IconButton icon="left" label="目录" pressed={showOutline} onClick={toggleOutline} />}
        <button type="button" className="novel-title" onClick={() => setDialog("info")} title="作品信息">{novel.title}</button>
        {chapter && <span className="crumb">{chapter.title}</span>}
        <span className="spacer" />
        {focus && <Button onClick={() => setFocus(false)}>退出专注</Button>}
        <Tray novelId={novel.id} chapterId={chapter?.id ?? null} />
        <Link to="/studio/settings" className="icon-btn roomy" aria-label="设置" title="设置：选模型、用量、提示词模板"><Icon name="settings" /></Link>
        <IconButton icon="search" label="跳转或操作（Ctrl+K）" onClick={() => setPalette(true)} />
        <LookButton focus={focus} onFocus={() => setFocus(!focus)} />
        {!focus && <button type="button" className="panel-btn" aria-pressed={showPanel} aria-label="AI 面板" title={showPanel ? "收起 AI 面板" : "打开 AI 面板"} onClick={togglePanel}><Icon name="right" /><span>AI 面板</span></button>}
      </header>
      {conflict && target && (
        <button type="button" className="material-alert" onClick={reviewConflict}>
          <span>《{inVolume ? detail.volumes.find((v) => v.id === conflict.id)?.title : target.title}》的{conflict.label}有两份修改</span>
          <strong>去核对</strong>
        </button>
      )}
      <div className="panes">
        {showOutline && !focus && (
          <aside className="pane-left"><Outline detail={detail} chapterId={chapter?.id ?? ""} /></aside>
        )}
        {(showOutline || showPanel) && !focus && <button type="button" className="scrim" tabIndex={-1} aria-label="收起面板" onClick={() => { setShowOutline(false); setShowPanel(false); }} />}
        {chapter ? (
          <Forms.Provider value={forms}>
            <ChapterPane key={chapter.id} detail={detail} chapter={chapter} showPanel={showPanel && !focus} onNovelSettings={() => setDialog("writing")} />
          </Forms.Provider>
        ) : (
          <main className="sheet-scroll"><p className="page-note">这部作品还没有章节，在目录里点“新建章节”。</p></main>
        )}
      </div>
      {palette && <Palette onClose={() => setPalette(false)} />}
      {dialog && <NovelDialog novel={novel} tab={dialog} onClose={() => setDialog(null)} />}
    </div>
  );
}

function useChapterSync(novelId: string, chapterId: string) {
  const [sync, setSync] = useState<ChapterSync | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    let stale = false;
    setError(null);
    openChapter(
      chapterId,
      async () => {
        try {
          return await queryClient.fetchQuery({ queryKey: chapterKey(chapterId), queryFn: () => loadChapter(chapterId), staleTime: 0, retry: 1 });
        } catch (err) {
          // 断网时用这次会话里看过的内容，保存时会核对版本
          const cached = queryClient.getQueryData<Awaited<ReturnType<typeof loadChapter>>>(chapterKey(chapterId));
          if (cached && err instanceof ApiFailure && err.status === 0) return cached;
          throw err;
        }
      },
      (id, body, version, wordCount) => {
        patchChapterMeta(novelId, id, { version, wordCount, updatedAt: Date.now() });
        queryClient.setQueryData<Awaited<ReturnType<typeof loadChapter>>>(chapterKey(id), (d) => d && { ...d, draft: body });
        // 切章后才同步完的前文也会改变当前章的上下文、人物状态和未收伏笔。
        void queryClient.invalidateQueries({ queryKey: ["context"], predicate: (q) => q.queryKey[1] !== id });
        void queryClient.invalidateQueries({ queryKey: ["story", novelId], predicate: (q) => q.queryKey[2] !== id });
      },
    ).then(
      (s) => !stale && setSync(s),
      (err) => !stale && setError(err),
    );
    return () => {
      stale = true;
    };
  }, [novelId, chapterId, attempt]);
  // 离开这一章时马上同步，不等计时器
  useEffect(() => () => void sync?.flush(), [sync]);
  return { sync, error, retry: () => setAttempt((n) => n + 1) };
}

type PaneProps = { detail: NovelDetail; chapter: ChapterMeta; showPanel: boolean; onNovelSettings: () => void };
function ChapterPane(props: PaneProps) {
  const { detail, chapter } = props;
  const { sync, error, retry } = useChapterSync(detail.novel.id, chapter.id);
  if (error) {
    return (
      <main className="sheet-scroll">
        <div className="page-note"><p>{errorText(error)}</p><Button onClick={retry}>重试</Button></div>
      </main>
    );
  }
  if (!sync) return <main className="sheet-scroll"><p className="page-note">正在打开这一章……</p></main>;
  return <ChapterBriefProvider novelId={detail.novel.id} chapterId={chapter.id}><ChapterEditor {...props} sync={sync} /></ChapterBriefProvider>;
}

function ChapterEditor({ detail, chapter, sync, showPanel, onNovelSettings }: PaneProps & { sync: ChapterSync }) {
  const novelId = detail.novel.id;
  const state = useSyncExternalStore(sync.subscribe, sync.getState);
  const [editor, setEditor] = useState<Editor | null>(null);
  const [revision, setRevision] = useState(0);
  const [history, setHistory] = useState(false);
  const scroller = useRef<HTMLElement>(null);
  const onEditor = useCallback((e: Editor | null) => setEditor(e), []);
  const [savedPicks, setPicks] = useStored<Picks>(`picks:${chapter.id}`, { pins: [], excludes: [] });
  const picks = useMemo(() => storedPicks(savedPicks), [savedPicks]);
  const [continuing, setContinuing] = useState(false);
  const continuation = useContinuation();
  const [selectionInstruction, setSelectionInstruction] = useState("");
  const forms = useBookForms();
  useShortcut("j", () => setContinuing(true));
  // 习惯按 Ctrl+S 的人会得到一个确认，而不是浏览器的另存为
  const saveNow = async () => {
    const [written, ...saved] = await Promise.all([sync.flush(), ...forms.groups.map((group) => group.flush())]);
    if (saved.every(Boolean)) toast(written ? "已保存" : "还没同步到服务器，内容已存在本机", { tone: "info" });
  };
  useShortcut("s", () => void saveNow());
  useCommands([
    { id: "continue", label: "从光标处续写", group: "AI", keys: "Mod+J", run: () => setContinuing(true) },
    { id: "save", label: "现在保存", group: "章节", keys: "Mod+S", run: () => void saveNow() },
    { id: "history", label: "历史版本", group: "章节", run: () => setHistory(true) },
  ]);

  return (
    <>
      <main className="sheet-scroll" ref={scroller}>
        <article className="sheet">
          <TitleInput novelId={novelId} chapter={chapter} onEnter={() => editor?.commands.focus("start")} />
          <ProseEditor key={revision} sync={sync} scroller={scroller} onEditor={onEditor} />
          {editor && <DraftLayer editor={editor} chapterId={chapter.id} sync={sync} picks={picks} />}
        </article>
        {editor && <SelectionBar editor={editor} chapterId={chapter.id} sync={sync} picks={picks} instruction={selectionInstruction} setInstruction={setSelectionInstruction} />}
      </main>
      <footer className="statusbar">
        {editor && <ContinueButton editor={editor} chapterId={chapter.id} sync={sync} picks={picks} open={continuing} setOpen={setContinuing} continuation={continuation} />}
        <WordCount editor={editor} />
        <SaveBadge state={state} onRetry={() => sync.retryNow()} />
        <span className="spacer" />
        <Menu
          label="这一章的更多操作"
          items={[
            { label: "历史版本", onSelect: () => setHistory(true) },
            { label: "在读者页查看", disabled: chapter.publishedAt === null, onSelect: () => window.open(`/n/${detail.novel.slug}/${chapter.id}`, "_blank", "noopener") },
            {
              label: "撤下这一章",
              danger: true,
              disabled: chapter.publishedAt === null,
              onSelect: () => {
                api("DELETE", `/chapters/${chapter.id}/publish`).then(
                  () => {
                    patchChapterMeta(novelId, chapter.id, { publishedAt: null, publishedVersion: null, publishedTitle: null });
                    toast("已撤下，读者看不到这一章了");
                  },
                  (err) => toast(errorText(err), { tone: "error" }),
                );
              },
            },
          ]}
        />
        <PublishButton novelId={novelId} chapter={chapter} sync={sync} dirty={state.kind !== "saved"} slug={detail.novel.slug} />
      </footer>
      {showPanel && editor && <SidePanel detail={detail} chapter={chapter} editor={editor} sync={sync} picks={picks} setPicks={setPicks} continuation={continuation} selectionInstruction={selectionInstruction} onNovelSettings={onNovelSettings} />}
      {state.kind === "conflict" && (
        <ConflictDialog sync={sync} theirs={state.theirs} onResolved={(kept) => kept === "theirs" && setRevision((n) => n + 1)} />
      )}
      {history && editor && <HistoryDialog chapterId={chapter.id} editor={editor} onClose={() => setHistory(false)} />}
    </>
  );
}

const TABS = { brief: "生成单", bible: "设定", story: "前情", context: "发送内容" } as const;
type Tab = keyof typeof TABS;

function SidePanel({ detail, chapter, editor, sync, picks, setPicks, continuation, selectionInstruction, onNovelSettings }: {
  detail: NovelDetail; chapter: ChapterMeta; editor: Editor; sync: ChapterSync; picks: Picks; setPicks: (picks: Picks) => void; onNovelSettings: () => void;
  continuation: Continuation;
  selectionInstruction: string;
}) {
  const [tab, setTab] = useStored<Tab>("panel:tab", "brief");
  const [idea, setIdea] = useState("");
  useEffect(() => {
    const open = (e: Event) => setTab((e as CustomEvent<Tab>).detail);
    window.addEventListener("panel:tab", open);
    return () => window.removeEventListener("panel:tab", open);
  }, []);
  const form = useBrief();
  const flushMaterials = useFlushMaterials();
  const bible = useBible(detail.novel.id);
  const { flush } = form;
  useEffect(() => () => { void flush(); }, [flush]);
  return (
    <aside className="pane-right" aria-label="AI 面板">
      <div className="tabbar" role="tablist">
        {(Object.keys(TABS) as Tab[]).map((key) => (
          <button key={key} type="button" role="tab" aria-selected={tab === key} onClick={() => setTab(key)}>{TABS[key]}</button>
        ))}
      </div>
      {tab === "brief" && (
        <BriefTab detail={detail} chapter={chapter} bible={bible.data ?? []} form={form} picks={picks} idea={idea} setIdea={setIdea} onOpen={setTab} />
      )}
      {tab === "bible" && <BibleTab novelId={detail.novel.id} entries={bible.data ?? []} />}
      {tab === "story" && <StoryTab detail={detail} chapter={chapter} sync={sync} onNovelSettings={onNovelSettings} />}
      {tab === "context" && (
        <ContextTab editor={editor} chapterId={chapter.id} detail={detail} bible={bible.data ?? []} stamp={JSON.stringify(form.value)} picks={picks} setPicks={setPicks} flush={flushMaterials} continuation={continuation} idea={idea} selectionInstruction={selectionInstruction} />
      )}
    </aside>
  );
}

function TitleInput({ novelId, chapter, onEnter }: { novelId: string; chapter: ChapterMeta; onEnter: () => void }) {
  const [value, setValue] = useState(chapter.title);
  const [known, setKnown] = useState(chapter.title);
  // 在目录里改了名，这里跟着变
  if (known !== chapter.title) {
    setKnown(chapter.title);
    setValue(chapter.title);
  }
  const save = async () => {
    const title = value.trim();
    if (!title) return setValue(chapter.title);
    if (title === chapter.title) return;
    patchChapterMeta(novelId, chapter.id, { title });
    try {
      await api("PATCH", `/chapters/${chapter.id}`, { title });
      void queryClient.invalidateQueries({ queryKey: ["context", chapter.id] });
      void queryClient.invalidateQueries({ queryKey: ["story", novelId] });
    } catch (error) {
      toast(`标题没存上：${errorText(error)}`, { tone: "error" });
      void refreshNovel(novelId);
    }
  };
  return (
    <input
      className="chapter-title"
      value={value}
      maxLength={100}
      aria-label="章节标题"
      onChange={(e) => setValue(e.target.value)}
      onBlur={() => void save()}
      onKeyDown={(e) => {
        if (e.key === "Enter" && !e.nativeEvent.isComposing) {
          e.preventDefault();
          onEnter();
        }
      }}
    />
  );
}

function WordCount({ editor }: { editor: Editor | null }) {
  const [counts, setCounts] = useState<Counts>({ total: 0, selected: 0 });
  useEffect(() => {
    if (!editor) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const update = () => {
      timer ??= setTimeout(() => {
        timer = undefined;
        if (!editor.isDestroyed) setCounts(countEditor(editor));
      }, 200);
    };
    setCounts(countEditor(editor));
    editor.on("transaction", update);
    return () => {
      clearTimeout(timer);
      editor.off("transaction", update);
    };
  }, [editor]);
  return (
    <span className="count">
      {counts.selected ? `选中 ${counts.selected.toLocaleString("zh-CN")} / ` : ""}
      {counts.total.toLocaleString("zh-CN")} 字
    </span>
  );
}

function SaveBadge({ state, onRetry }: { state: SaveState; onRetry: () => void }) {
  const text = {
    saved: "已保存",
    dirty: "已存在本机",
    saving: "正在同步",
    offline: "连不上服务器，内容已存在本机，恢复后自动同步",
    unauthorized: "登录已过期，内容已存在本机",
    error: state.kind === "error" ? `没同步上：${state.message}` : "",
    conflict: "有两份不同的内容",
  }[state.kind];
  const trouble = state.kind === "offline" || state.kind === "unauthorized" || state.kind === "error";
  return (
    <span className={`save ${trouble ? "trouble" : ""}`} role="status">
      {text}
      {state.kind === "unauthorized" && <a href={`/studio/login?next=${encodeURIComponent(location.pathname)}`}>重新登录</a>}
      {(state.kind === "offline" || state.kind === "error") && <button type="button" className="link" onClick={onRetry}>现在重试</button>}
    </span>
  );
}

function PublishButton({ novelId, chapter, sync, dirty, slug }: { novelId: string; chapter: ChapterMeta; sync: ChapterSync; dirty: boolean; slug: string }) {
  const [busy, setBusy] = useState(false);
  const forms = useBookForms();
  const upToDate = !dirty && chapter.publishedAt !== null && chapter.publishedVersion === chapter.version && chapter.publishedTitle === chapter.title;
  const publish = async () => {
    setBusy(true);
    try {
      if (!(await sync.flush())) {
        toast("内容还没同步到服务器，暂时不能发布", { tone: "error" });
        return;
      }
      const res = await api<{ publishedAt: number; publishedVersion: number }>("POST", `/chapters/${chapter.id}/publish`, { version: sync.version });
      patchChapterMeta(novelId, chapter.id, { ...res, publishedTitle: chapter.title });
      toast(chapter.publishedAt === null ? "已发布，读者可以看到了" : "已更新，读者会看到新内容", {
        action: { label: "去看看", run: () => window.open(`/n/${slug}/${chapter.id}`, "_blank", "noopener") },
      });
      // 发布正文不依赖生成单。之后的自动提取需要最新的出场人物，也要先保护作者刚改过的摘要。
      const current = (id: string) => id === chapter.id;
      void Promise.all([forms.brief.flush(current), forms.chapter.flush(current)]).then((saved) => {
        if (saved.every(Boolean)) return summarizePublished(novelId, chapter.id);
      });
    } catch (error) {
      toast(errorText(error), { tone: "error" });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button busy={busy} disabled={upToDate} onClick={() => void publish()}>
      {upToDate ? "已发布" : chapter.publishedAt === null ? "发布" : "更新发布"}
    </Button>
  );
}
