(() => {
  const root = document.documentElement;
  const read = (key) => { try { return localStorage.getItem(key); } catch { return null; } };
  const write = (key, value) => { try { localStorage.setItem(key, value); } catch {} };

  const theme = read("theme");
  if (theme) root.dataset.theme = theme;
  const sizes = [16, 18, 20, 22, 25];
  let size = Number(read("reader-size") ?? 1);
  if (!(size in sizes)) size = 1;
  const applySize = () => root.style.setProperty("--reading-size", sizes[size] + "px");
  applySize();

  document.addEventListener("DOMContentLoaded", () => {
    const toggle = document.querySelector("[data-theme-toggle]");
    const dark = () => (root.dataset.theme ? root.dataset.theme === "dark" : matchMedia("(prefers-color-scheme: dark)").matches);
    const label = () => { if (toggle) toggle.textContent = dark() ? "浅色" : "深色"; };
    label();
    toggle?.addEventListener("click", () => {
      root.dataset.theme = dark() ? "light" : "dark";
      write("theme", root.dataset.theme);
      label();
    });
    for (const button of document.querySelectorAll("[data-size]")) {
      button.addEventListener("click", () => {
        size = Math.min(sizes.length - 1, Math.max(0, size + Number(button.dataset.size)));
        applySize();
        write("reader-size", String(size));
      });
    }
    // 记住每部作品读到哪一章
    const chapter = document.querySelector("[data-chapter]");
    if (chapter) write(`read:${chapter.dataset.novel}`, chapter.dataset.chapter);
    const start = document.querySelector("a.start");
    const last = start && read(`read:${start.dataset.novel}`);
    if (last && document.querySelector(`.toc a[href$="/${CSS.escape(last)}"]`)) {
      start.href = start.href.replace(/[^/]+$/, last);
      start.textContent = "继续阅读";
    }
    document.addEventListener("keydown", (e) => {
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      if (e.key === "ArrowLeft") document.querySelector("a[rel=prev]")?.click();
      if (e.key === "ArrowRight") document.querySelector("a[rel=next]")?.click();
    });
  });
})();
