/* The sticky offsets must follow real heights, not desktop-only assumptions. */
(() => {
  "use strict";
  const header = document.querySelector(".site-head");
  if (!header) return;
  const toolbar = document.querySelector(".dashboard-sticky, .nwf-sticky, .nw-inspection-bar");
  const root = document.documentElement;
  let lastHeader = -1;
  let lastToolbar = -1;

  function measure() {
    const headerHeight = Math.ceil(header.getBoundingClientRect().height);
    const toolbarHeight = toolbar ? Math.ceil(toolbar.getBoundingClientRect().height) : 0;
    const toolbarSpace = toolbarHeight > 0 ? toolbarHeight + 8 : 0;
    if (headerHeight > 0 && headerHeight !== lastHeader) {
      root.style.setProperty("--site-nav-height", `${headerHeight}px`);
      lastHeader = headerHeight;
    }
    if (toolbarSpace !== lastToolbar) {
      root.style.setProperty("--site-toolbar-space", `${toolbarSpace}px`);
      lastToolbar = toolbarSpace;
    }
  }

  measure();
  if (typeof ResizeObserver === "function") {
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    if (toolbar) observer.observe(toolbar);
  }
  window.addEventListener("resize", measure, {passive: true});
  window.addEventListener("load", measure, {once: true});
})();
