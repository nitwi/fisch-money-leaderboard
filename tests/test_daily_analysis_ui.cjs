"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");
const root=path.join(__dirname,"..");
const data=JSON.parse(fs.readFileSync(path.join(root,"site/data.json"),"utf8"));

function setup(href){
  const elements=new Map();
  function element(id){
    if(!elements.has(id))elements.set(id,{
      id,hidden:false,disabled:false,value:"",innerHTML:"",textContent:"",tabIndex:0,handlers:{},attrs:{},
      addEventListener(name,fn){this.handlers[name]=fn;},
      setAttribute(name,value){this.attrs[name]=value;},
      focus(){this.focused=true;},
      querySelectorAll(){return [];}
    });
    return elements.get(id);
  }
  const location={href};
  const history={replaceState(_a,_b,url){location.href=String(url);}};
  const context=vm.createContext({document:{getElementById:()=>null},URL,location,history,console,data});
  // Use the exact existing classifier, helpers and archive data, then substitute only DOM access.
  vm.runInContext(fs.readFileSync(path.join(root,"site/app.js"),"utf8"),context);
  vm.runInContext(`
    state.data=data;
    for(const cp of data.checkpoints)state.byCapture.set(cp.id,[]);
    for(const row of data.observations.filter(confirmed)){
      state.byCapture.get(row.checkpoint).push(row);
      if(!state.byPlayer.has(row.key))state.byPlayer.set(row.key,[]);
      state.byPlayer.get(row.key).push(row);
    }
    for(const p of data.players)state.playerMeta.set(p.key,p);
    for(const p of data.evidence)state.proofs.set(p.id,p);
    this.flags=standoutRows();
  `,context);
  context.document.getElementById=element;
  vm.runInContext(fs.readFileSync(path.join(root,"site/daily-analysis.js"),"utf8"),context);
  vm.runInContext("initDailyAnalysis(data,flags)",context);
  return {element,context,location};
}
test("Daily tab shows latest day, preserves flags, navigates and restores a review",()=>{
  const x=setup("https://example.test/standouts.html?view=daily");
  const $=x.element;
  assert.equal($("analysis-panel-flags").hidden,true);
  assert.equal($("analysis-panel-daily").hidden,false);
  assert.equal($("daily-review-date").value,data.checkpoints.at(-1).id);
  assert.match($("daily-review-status").textContent,/Reviewed through/);
  assert.match($("daily-metrics").innerHTML,/Matched-player net change/);
  const last=data.daily_analysis.reviews.at(-1);
  assert.match($("daily-metrics").innerHTML,/Standout flags/);
  assert.equal($("daily-next").disabled,true);
  $("daily-prev").handlers.click();
  assert.equal($("daily-review-date").value,data.checkpoints.at(-2).id);
  assert.equal(new URL(x.location.href).searchParams.get("review"),data.checkpoints.at(-2).id);
  $("daily-latest").handlers.click();
  assert.equal($("daily-review-date").value,last.checkpoint);
  $("daily-show-flags").handlers.click();
  assert.equal($("analysis-panel-flags").hidden,false);
  assert.equal($("analysis-panel-daily").hidden,true);
  assert.equal(new URL(x.location.href).searchParams.get("view"),"flags");
  let prevented=false;
  $("analysis-tab-flags").handlers.keydown({key:"ArrowRight",preventDefault(){prevented=true}});
  assert.ok(prevented);
  assert.equal($("analysis-panel-daily").hidden,false);
  assert.equal($("analysis-tab-daily").attrs["aria-selected"],"true");
  const y=setup("https://example.test/standouts.html?view=daily&review="+data.checkpoints.at(-2).id);
  assert.equal(y.element("daily-review-date").value,data.checkpoints.at(-2).id);
});
test("Default legacy flag view, and explicit zero-flag December 22 review",()=>{
  const x=setup("https://example.test/standouts.html");
  const $=x.element;
  assert.equal($("analysis-panel-flags").hidden,false);
  assert.equal($("analysis-panel-daily").hidden,true);
  if(!data.daily_analysis.reviews.some(r=>r.checkpoint==="2026-12-22_2338"))return;
  $("daily-review-date").value="2026-12-22_2338";
  $("daily-review-date").handlers.change();
  assert.match($("daily-gains").innerHTML,/louwkeyz/i);
  assert.match($("daily-entries").innerHTML,/memoryskitty/i);
  assert.match($("daily-exits").innerHTML,/m1_zm/i);
  assert.match($("daily-flag-note").textContent,/No movement met/);
  assert.match($("daily-metrics").innerHTML,/8,153,638,059 C\$/);
  assert.equal(x.context.flags.filter(f=>f.cp.id==="2026-12-22_2338").length,0);
});

test("Weekend marker is separate from the metrics and resets on date navigation",()=>{
  const reviews=data.daily_analysis.reviews;
  const weekend=reviews.find(r=>r.weekend_settlement);
  const ordinary=reviews.find(r=>!r.weekend_settlement);
  assert.ok(weekend&&ordinary);
  const x=setup("https://example.test/standouts.html?view=daily&review="+weekend.checkpoint);
  const $=x.element;
  assert.equal($("daily-settlement").hidden,false);
  $("daily-settlement").open=true;
  $("daily-review-date").value=ordinary.checkpoint;
  $("daily-review-date").handlers.change();
  assert.equal($("daily-settlement").hidden,true);
  assert.equal($("daily-settlement").open,false);
  $("daily-review-date").value=weekend.checkpoint;
  $("daily-review-date").handlers.change();
  assert.equal($("daily-settlement").hidden,false);
  assert.equal($("daily-settlement").open,false);
  const markup=fs.readFileSync(path.join(root,"site/standouts.html"),"utf8");
  const css=fs.readFileSync(path.join(root,"site/standouts.css"),"utf8");
  assert.match(markup,/<div class="daily-settlement-slot">\s*<details id="daily-settlement"/);
  assert.match(css,/\.daily-settlement-slot\{[^}]*height:30px/);
  assert.match(css,/\.daily-settlement-explanation\{position:absolute/);
});

test("Meta timeline contains game patches only, while weekend ledger analysis remains available",()=>{
  const x=setup("https://example.test/standouts.html?view=daily");
  vm.runInContext("renderEvents()",x.context);
  const rendered=x.element("event-list").innerHTML;
  const ids=Array.from(rendered.matchAll(/data-event="([^"]+)"/g),match=>match[1]);
  const expected=vm.runInContext("JSON.stringify([...patchEvents].sort((a,b)=>new Date(a.at)-new Date(b.at)).map(event=>event.id))",x.context);
  assert.deepEqual(ids,JSON.parse(expected));
  assert.equal(vm.runInContext('metaById("weekend-settlement")',x.context),null);
  assert.doesNotMatch(rendered,/Saturday settlement baseline/);
  assert.ok(data.daily_analysis.reviews.some(r=>r.weekend_settlement));
  assert.equal(vm.runInContext('metaById("fischmas-3").major',x.context),true);
});


test("December 19 Frozen Furnace patch appears independently of Saturday settlement",()=>{
  const review=data.daily_analysis.reviews.find(r=>r.day==="2026-12-19");
  assert.ok(review?.weekend_settlement);
  const x=setup("https://example.test/standouts.html?view=daily&review="+review.checkpoint);
  const event=vm.runInContext('metaById("fischmas-3-part-2")',x.context);
  assert.equal(event.version,"v2.15");
  assert.equal(event.at,"2026-12-19T17:00:00Z");
  assert.equal(event.major,true);
  assert.match(x.element("daily-meta").innerHTML,/Sub-Zero Relics/);
  assert.match(x.element("daily-meta").innerHTML,/During this photo interval/);
  assert.equal(x.element("daily-settlement").hidden,false);
  vm.runInContext("renderEvents()",x.context);
  const rendered=x.element("event-list").innerHTML;
  assert.match(rendered,/data-event="fischmas-3-part-2"/);
  assert.match(rendered,/Sub-Zero Relic effects and quest/);
});
