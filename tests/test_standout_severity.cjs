"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

const source=fs.readFileSync(path.join(__dirname,"../site/app.js"),"utf8");
const start=source.indexOf("function classifyStandoutMovement(item) {");
assert.ok(start>=0,"Expected the site's real standalone classification helper");
const end=source.indexOf("\n}\n",start);
assert.ok(end>start,"Expected the classifier's closing brace");
const classify=vm.runInNewContext("("+source.slice(start,end+2)+")");
function severity(delta,climb=0,repeated=false) {
  const amount=BigInt(delta);
  return classify({change:{delta:amount},climb,bigGain:amount>=8_000_000_000n,repeatWith:repeated?{}:null});
}

test("net-change thresholds preserve notable, high and extreme",()=>{
  assert.equal(severity(8_000_000_000n),"notable");
  assert.equal(severity(11_999_999_999n),"notable");
  assert.equal(severity(12_000_000_000n),"high");
  assert.equal(severity(13_610_158_806n),"high"); // LowTierNova on Nov 27, 2026
  assert.equal(severity(24_999_999_999n),"high");
  assert.equal(severity(25_000_000_000n),"extreme");
});
test("rank jumps still escalate independently of gains",()=>{
  assert.equal(severity(1n,5),"notable");
  assert.equal(severity(1n,10),"high");
  assert.equal(severity(8_000_000_000n,5),"high");
});
test("repeated large gain retains extreme precedence",()=>{
  assert.equal(severity(20_000_000_000n,0,true),"extreme");
});

function gainFixture(){
  const context=vm.createContext({document:{getElementById:()=>null},window:{},URL,
    location:{href:"https://example.test/ledger/standouts.html"}});
  vm.runInContext(source,context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,"../site/standouts.js"),"utf8")
    .replace(/\ninitStandouts\(\);\s*$/,"\n"),context);
  const {state,confirmed,standoutRows,buildGainReviews,gainReport}=vm.runInContext(
    "({state,confirmed,standoutRows,buildGainReviews,gainReport})",context);
  const data=state.data=JSON.parse(fs.readFileSync(path.join(__dirname,"../site/data.json"),"utf8"));
  for(const cp of data.checkpoints)state.byCapture.set(cp.id,[]);
  for(const row of data.observations.filter(confirmed)){
    state.byCapture.get(row.checkpoint).push(row);
    if(!state.byPlayer.has(row.key))state.byPlayer.set(row.key,[]);
    state.byPlayer.get(row.key).push(row);
  }
  for(const player of data.players)state.playerMeta.set(player.key,player);
  for(const proof of data.evidence)state.proofs.set(proof.id,proof);
  const flags=standoutRows();
  const summary=rows=>Array.from(rows,f=>[f.cp.day_key,f.row.key,f.kind,f.severity]);
  const before=summary(flags);
  state.standoutFlags=buildGainReviews(flags);
  assert.deepEqual(summary(state.standoutFlags),before,"review leaves all original flags, order and severity intact");
  function movement(key,day){
    const flag=state.standoutFlags.find(f=>f.kind==="movement"&&f.row.key===key&&f.cp.day_key===day);
    assert.ok(flag,"Expected movement for "+key+" on "+day);
    return flag;
  }
  return {movement,gainReport,context,state};
}

function checkRates(item,days,delta,seconds,settlement){
  const value=item.gains.windows.find(w=>w.days===days);
  const elapsed=seconds/3600;
  assert.equal(value.delta,delta);
  assert.ok(Math.abs(value.elapsed-elapsed)<1e-8,"use elapsed photo time");
  assert.equal(value.settlement,settlement);
  assert.ok(Math.abs(value.rainbow-Number(delta)/elapsed/1.5)<1,"Rainbow base C$/h");
  assert.ok(Math.abs(value.gold-Number(delta)/elapsed/1.75)<1,"Rainbow + Gold Coin base C$/h");
}

test("Aumjung8267 repeats through day four, using the three weeks before the run",()=>{
  const {movement}=gainFixture();
  const aumjung=day=>movement("id:3942775137",day);
  const eighth=aumjung("2026-12-08"),twelfth=aumjung("2026-12-12");
  checkRates(eighth,3,16_446_195_368n,254644,false);
  checkRates(eighth,7,57_358_176_420n,605153,true);
  const dates=["2026-12-02","2026-12-05","2026-12-08","2026-12-12"];
  for(const [flag,count,gap] of [[eighth,3,3],[twelfth,4,4]]){
    const repeat=flag.gains.repeat;
    assert.deepEqual(Array.from(repeat.events,f=>f.cp.day_key),dates.slice(0,count));
    assert.equal(repeat.gap,gap);
    // Nov 10 → 17 → 24 → Dec 1 nets were 8.289B, 18.036B and 10.960B.
    assert.equal(repeat.baseline,10_960_211_485n);
    assert.equal(repeat.weekly,true);
    assert.equal(flag.severity,"high");
  }
  assert.equal(aumjung("2026-12-25").gains.repeat,null);
});

test("memoryskitty has a short repeat but no seven-day history or weekly comparison",()=>{
  const {movement,gainReport}=gainFixture();
  const item=movement("id:3561615442","2026-12-26");
  checkRates(item,3,28_626_585_794n,259363,true);
  const week=item.gains.windows.find(w=>w.days===7);
  assert.equal(week.delta,null);
  assert.equal(week.rainbow,null);
  assert.equal(week.gold,null);
  const repeat=item.gains.repeat;
  assert.deepEqual(Array.from(repeat.events,f=>f.cp.day_key),["2026-12-23","2026-12-26"]);
  assert.equal(repeat.gap,3);
  assert.equal(repeat.baseline,null);
  assert.equal(repeat.weekly,false);
  const report=gainReport(item);
  assert.match(report,/https?:\/\//);
  assert.doesNotMatch(report,/NaN|Infinity|undefined/);
  assert.ok(report.length<=2000,"fits a standard Discord message");
});

test("pattern filters compose with player search and missing days break runs",()=>{
  const {context,state}=gainFixture();
  const {visibleStandoutRows,buildGainReviews,standoutRows}=vm.runInContext(
    "({visibleStandoutRows,buildGainReviews,standoutRows})",context);
  state.standoutPattern="repeat";
  state.standoutSearch="memoryskitty";
  assert.ok(visibleStandoutRows().some(f=>f.cp.day_key==="2026-12-26"));
  state.standoutPattern="weekly";
  assert.ok(!visibleStandoutRows().some(f=>f.cp.day_key==="2026-12-26"));
  state.standoutSearch="Aumjung8267";
  assert.ok(visibleStandoutRows().some(f=>f.cp.day_key==="2026-12-08"));
  const cp=state.data.checkpoints.find(cp=>cp.day_key==="2026-12-06");
  state.byCapture.set(cp.id,state.byCapture.get(cp.id).filter(row=>row.key!=="id:3942775137"));
  const flags=buildGainReviews(standoutRows());
  const afterGap=flags.find(f=>f.row.key==="id:3942775137"&&f.cp.day_key==="2026-12-08");
  assert.equal(afterGap.gains.repeat,null);
  assert.ok(afterGap.gains.windows.every(w=>w.delta===null&&w.rainbow===null&&w.gold===null));
  assert.ok(flags.filter(f=>f.kind==="appearance").every(f=>!f.gains));
});

test("Discord button copies the same review with both rates or selects text on clipboard denial",async()=>{
  const {context,movement,gainReport}=gainFixture();
  const item=movement("id:3561615442","2026-12-26");
  let listener,copied,selected=false;
  const field={hidden:true,focus(){},select(){selected=true;}};
  const section={querySelector(selector){
    if(selector==="button")return {addEventListener(name,handler){listener=handler;}};
    return selector==="textarea"?field:{};
  }};
  context.document.createElement=()=>section;
  context.document.getElementById=()=>({querySelector:()=>({before(){}})});
  context.navigator={clipboard:{async writeText(value){copied=value;}}};
  vm.runInContext("renderGainReview",context)(item);
  assert.match(section.innerHTML,/264\.89/);
  assert.match(section.innerHTML,/227\.05/);
  assert.match(section.innerHTML,/Insufficient verified history/);
  await listener();
  assert.equal(copied,gainReport(item));
  assert.match(copied,/3561615442/);
  assert.match(copied,/264\.89 \/ 227\.05/);
  assert.ok(field.hidden);
  context.navigator.clipboard=undefined;
  await listener();
  assert.equal(field.value,copied);
  assert.ok(selected&&!field.hidden);
});
