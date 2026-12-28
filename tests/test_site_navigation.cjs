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
    assert.match(html, /site-navigation\.js\?v=dashboard-sticky-20261228/);
    assert.match(html, /site-navigation\.css\?v=dashboard-sticky-20261228/);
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

test("dashboard keeps one sticky copy of each snapshot and interval control", () => {
  const html=fs.readFileSync(path.join(site,"index.html"),"utf8");
  const toolbar=html.match(/<div class="dashboard-sticky"[^>]*>([\s\S]*?)<\/section>\s*<\/div>/)?.[1];
  assert.ok(toolbar,"dashboard should have a sticky controls wrapper");
  for(const id of ["capture-date","capture-slider","prev","next","search","clear","range-start","range-end","range-week","range-all"]){
    assert.match(toolbar,new RegExp('id="'+id+'"'));
    assert.equal(html.split('id="'+id+'"').length,2);
  }
  assert.doesNotMatch(toolbar,/<section id="profile-range"[^>]*\bhidden\b/);
  assert.match(css,/\.dashboard-sticky\s*\{\s*position:\s*sticky;\s*top:\s*calc\(var\(--site-nav-height\) \+ 8px\)/);
  assert.match(script,/querySelector\("\.dashboard-sticky, \.nwf-sticky, \.nw-inspection-bar"\)/);
});

function dashboardHarness(address="https://example.test/ledger/",stored=""){
  const elements=new Map();
  const location={href:address};
  const history={replaceState(_state,_title,url){location.href=String(url);}};
  const storage=new Map([["fisch-ledger:dashboard-view:v1",stored]]);
  const context=vm.createContext({
    document:{getElementById:()=>null},
    window:{history,localStorage:{getItem:key=>storage.get(key),setItem:(key,value)=>storage.set(key,value)}},
    location,history,URL,URLSearchParams
  });
  vm.runInContext(fs.readFileSync(path.join(site,"app.js"),"utf8"),context);
  context.document.getElementById=id=>{if(!elements.has(id))elements.set(id,{});return elements.get(id);};
  vm.runInContext(`state.data={checkpoints:[{id:"a",day_key:"2026-12-21"},{id:"b",day_key:"2026-12-24"},{id:"c",day_key:"2026-12-27"}]};
    state.index=2;state.rangeStart="2026-12-21";state.rangeEnd="2026-12-27";
    render=()=>{};renderChart=()=>{};renderProfile=()=>{};clearMetaFocus=()=>{};`,context);
  return {context,location,elements,storage,run:expression=>vm.runInContext(expression,context)};
}
test("snapshot selection writes an exact shareable checkpoint and preserves the interval",()=>{
  const h=dashboardHarness();
  h.run('setRateRange("2026-12-22","2026-12-26");moveTo(1);');
  const url=new URL(h.location.href);
  assert.equal(url.searchParams.get("snapshot"),"b");
  assert.equal(url.searchParams.get("day"),"2026-12-24");
  assert.equal(url.searchParams.get("from"),"2026-12-22");
  assert.equal(url.searchParams.get("to"),"2026-12-26");
  assert.equal(h.run("state.rangeStart"),"2026-12-22");
  h.run("moveTo(0)");
  assert.equal(new URL(h.location.href).searchParams.get("snapshot"),"a");
  assert.equal(new URL(h.location.href).searchParams.get("to"),"2026-12-26");
});
test("returning to dashboard restores selection but explicit evidence links win",()=>{
  const stored="day=2026-12-24&snapshot=b&player=id%3A7&from=2026-12-22&to=2026-12-26";
  const h=dashboardHarness("https://example.test/ledger/",stored);
  assert.equal(h.run('dashboardURL().searchParams.get("snapshot")'),"b");
  assert.equal(h.run('dashboardURL().searchParams.get("player")'),"id:7");
  assert.equal(h.run('dashboardURL().searchParams.get("from")'),"2026-12-22");
  const link=dashboardHarness("https://example.test/ledger/?day=2026-12-27&player=id%3A8",stored);
  assert.equal(link.run('dashboardURL().searchParams.get("player")'),"id:8");
  assert.equal(link.run('dashboardURL().searchParams.get("from")'),null);
  link.run('setRateRange("2026-12-21","2026-12-27")');
  assert.equal(new URLSearchParams(link.storage.values().next().value).has("from"),false);
});
test("storage being disabled does not stop selection",()=>{
  const h=dashboardHarness();
  h.context.window.localStorage={getItem(){throw Error("denied");},setItem(){throw Error("denied");}};
  assert.equal(h.run('dashboardURL().search'),"");
  h.run("moveTo(0)");
  assert.equal(new URL(h.location.href).searchParams.get("snapshot"),"a");
});
