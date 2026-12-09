const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const site = path.join(__dirname, "../site");
const script = fs.readFileSync(path.join(site, "site-navigation.js"), "utf8");
const css = fs.readFileSync(path.join(site, "site-navigation.css"), "utf8");

test("all four pages load the shared sticky navigation with page links intact", () => {
  for (const file of ["index.html", "standouts.html", "networker.html", "timestamp.html"]) {
    const html = fs.readFileSync(path.join(site, file), "utf8");
    assert.match(html, /<header class="site-head">/);
    assert.match(html, /site-navigation\.js\?v=sticky-20261209/);
    assert.match(html, /site-navigation\.css\?v=sticky-20261209/);
    assert.ok(html.lastIndexOf('rel="stylesheet"') === html.lastIndexOf('rel="stylesheet" href="site-navigation.css'));
    const nav = html.match(/<nav class="site-nav"[^>]*>([\s\S]*?)<\/nav>/)[1];
    assert.equal((nav.match(/<a /g) || []).length, 4);
    assert.equal((nav.match(/aria-current="page"/g) || []).length, 1);
  }
  assert.match(css, /position:\s*sticky;\s*top:\s*0;/);
  assert.match(css, /\.nwf-sticky, \.nw-inspection-bar\s*\{\s*top: calc\(var\(--site-nav-height\) \+ 8px\)/);
  assert.match(css, /scroll-padding-top: calc\(var\(--site-nav-height\) \+ var\(--site-toolbar-space\) \+ 12px\)/);
});

function harness(withToolbar, hasObserver = true) {
  let headerHeight = 76.25;
  let toolbarHeight = 0;
  const header = {getBoundingClientRect: () => ({height: headerHeight})};
  const toolbar = withToolbar ? {getBoundingClientRect: () => ({height: toolbarHeight})} : null;
  const values = new Map(), observed = [], events = {};
  let writes = 0, changed;
  const context = {
    document: {
      querySelector: sel => sel === ".site-head" ? header : toolbar,
      documentElement: {style: {setProperty: (k, v) => {values.set(k, v); writes++;}}}
    },
    window: {addEventListener: (name, callback) => {events[name] = callback;}}
  };
  if (hasObserver) context.ResizeObserver = class {
    constructor(callback) {changed = callback;}
    observe(element) {observed.push(element);}
  };
  vm.runInNewContext(script, context);
  return {values, observed, events, writes: () => writes, resize: (h, t) => {
    headerHeight = h; toolbarHeight = t;
    if (changed) changed(); else events.resize();
  }};
}

test("header and Networker toolbar offsets follow actual height and late data loading", () => {
  const h = harness(true);
  assert.equal(h.observed.length, 2);
  assert.equal(h.values.get("--site-nav-height"), "77px");
  assert.equal(h.values.get("--site-toolbar-space"), "0px");
  h.resize(76.25, 61.1);
  assert.equal(h.values.get("--site-toolbar-space"), "70px");
  h.resize(138.5, 91.2);
  assert.equal(h.values.get("--site-nav-height"), "139px");
  assert.equal(h.values.get("--site-toolbar-space"), "100px");
  const writes = h.writes();
  h.resize(138.5, 91.2);
  assert.equal(h.writes(), writes, "unchanged measurements should not cause style writes");
  h.resize(76, 0);
  assert.equal(h.values.get("--site-nav-height"), "76px");
  assert.equal(h.values.get("--site-toolbar-space"), "0px");
});

test("ordinary pages reserve only the header; resize fallback works without ResizeObserver", () => {
  const h = harness(false, false);
  h.resize(143.1, 100);
  assert.equal(h.values.get("--site-nav-height"), "144px");
  assert.equal(h.values.get("--site-toolbar-space"), "0px");
});
