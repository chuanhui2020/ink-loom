/** 还没存上的东西。关页面时让浏览器提醒 */
export const unsaved = new Set<unknown>();
window.addEventListener("beforeunload", (e) => {
  if (unsaved.size) e.preventDefault();
});
