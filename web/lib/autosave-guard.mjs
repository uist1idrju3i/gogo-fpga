export function installAutosaveGuard({ window, document, isUnsaved, flush }) {
  window.addEventListener("beforeunload", (event) => {
    if (!isUnsaved()) return;
    flush();
    event.preventDefault();
    event.returnValue = "";
  });
  window.addEventListener("pagehide", () => flush());
  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "hidden") flush();
  });
}
