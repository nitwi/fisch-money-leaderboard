"use strict";
const test=require("node:test");
const assert=require("node:assert/strict");
const fs=require("node:fs");
const path=require("node:path");
const vm=require("node:vm");

function element(){
  return {innerHTML:"",textContent:"",querySelector:()=>element(),querySelectorAll:()=>[],
    addEventListener(){},insertAdjacentHTML(){},setAttribute(){},before(){},append(){}};
}
function fixture(){
  const elements=new Map(),context=vm.createContext({document:{getElementById:()=>null,createElement:()=>element()},
    window:{},location:{href:"https://example.test/ledger/"},URL,FischTimestampPanel:{render(){}}});
  vm.runInContext(fs.readFileSync(path.join(__dirname,"../site/app.js"),"utf8"),context);
  vm.runInContext(fs.readFileSync(path.join(__dirname,"../site/standouts.js"),"utf8").replace(/\ninitStandouts\(\);\s*$/,"\n"),context);
  context.document.getElementById=id=>{if(!elements.has(id))elements.set(id,element());return elements.get(id);};
  const api=vm.runInContext("({state,playerName,matchesPlayerSearch,findPlayerMatch,isChartExcluded,renderMovement,renderHighlights,renderProfile,renderEvidence,standoutRows,renderOverview})",context);
  const meta={key:"id:7",name:"CachedUsername",roblox_name:"FreshUsername",display_name:"Fresh Display",aliases:["OriginalUsername"],roblox_id:"7",headshot:"https://tr.rbxcdn.com/fresh-headshot"};
  const neighbor={key:"id:8",name:"FreshNeighbor",roblox_name:"FreshNeighbor",aliases:["OldNeighbor"]};
  const checkpoints=["2026-12-02","2026-12-03"].map((day,index)=>({id:`cp${index}`,day_key:day,at:`${day}T12:00:00Z`,
    complete:true,verified:2,precision:"exact",evidence:["profile-proof"],primary_evidence:[],earlier_session_ids:[],source_checkpoints:[`cp${index}`]}));
  const observations=checkpoints.flatMap((cp,index)=>[
    Object.freeze({key:meta.key,username:"OriginalUsername",rank:1,status:"verified",balance:String((10+index*15)*1e9),checkpoint:cp.id,day_key:cp.day_key,at:cp.at,evidence:["profile-proof"]}),
    Object.freeze({key:neighbor.key,username:"OldNeighbor",rank:2,status:"verified",balance:"5000000000",checkpoint:cp.id,day_key:cp.day_key,at:cp.at,evidence:[]})
  ]);
  api.state.data={checkpoints,observations,players:[meta,neighbor],threshold:"8000000000",captures:checkpoints};
  api.state.index=1;api.state.rangeStart=checkpoints[0].day_key;api.state.rangeEnd=checkpoints[1].day_key;
  for(const cp of checkpoints)api.state.byCapture.set(cp.id,observations.filter(row=>row.checkpoint===cp.id));
  for(const player of [meta,neighbor]){
    api.state.playerMeta.set(player.key,player);
    api.state.byPlayer.set(player.key,observations.filter(row=>row.key===player.key));
  }
  api.state.proofs.set("profile-proof",{id:"profile-proof",kind:"profile",username:"OriginalUsername",captured_at:checkpoints[1].at,url:"evidence/profile.png",sha256:"a".repeat(64)});
  return {api,meta,observations,elements,context};
}

test("current usernames take precedence without changing photographed rows",()=>{
  const {api,observations}=fixture();
  assert.equal(api.playerName(observations[0]),"FreshUsername");
  assert.equal(api.playerName("id:7"),"FreshUsername");
  assert.equal(api.playerName({key:"unlinked",username:"PhotoOnly"}),"PhotoOnly");
  assert.equal(api.playerName({key:"id:9",name:"CachedOnly",username:"PhotoOnly"}),"CachedOnly");
  assert.equal(observations[0].username,"OriginalUsername");
});

test("search matches current names, display names and aliases with exact username priority",()=>{
  const {api,meta}=fixture();
  for(const term of ["@FRESHUSERNAME","Fresh Display","originalusername","id:7"])
    assert.equal(api.findPlayerMatch([meta],term),meta);
  assert.ok(api.matchesPlayerSearch(meta,"photo fallback","Photo Fallback"));
  assert.equal(api.findPlayerMatch([meta],"not present"),null);
  const other={key:"id:99",name:"OriginalUsername",roblox_name:"OriginalUsername"};
  assert.equal(api.findPlayerMatch([meta,other],"OriginalUsername"),other);
});

test("movement and standout labels refresh while old names remain searchable",()=>{
  const {api,elements,observations}=fixture();
  api.renderMovement();
  assert.match(elements.get("movement-list").innerHTML,/FreshUsername/);
  assert.match(elements.get("movement-list").innerHTML,/FreshNeighbor/);
  assert.doesNotMatch(elements.get("movement-list").innerHTML,/OriginalUsername|OldNeighbor/);
  for(const term of ["FreshUsername","Fresh Display","OriginalUsername"]){
    api.state.standoutSearch=term;
    api.renderHighlights();
    assert.equal(elements.get("highlight-count").textContent,"1 FLAG");
    assert.match(elements.get("highlight-list").innerHTML,/FreshUsername/);
  }
  assert.equal(observations[0].username,"OriginalUsername");
});

test("profile and standalone standout show current names and preserve proof labels",()=>{
  const {api,elements,context}=fixture();
  api.state.selected="id:7";
  api.renderProfile();
  assert.equal(elements.get("profile-title").textContent,"FreshUsername");
  assert.match(elements.get("profile-content").innerHTML,/Display name: Fresh Display/);
  vm.runInContext("focusedFlag=standoutRows()[0]",context);
  api.renderOverview();
  assert.match(elements.get("overview-content").innerHTML,/FreshUsername/);
  api.state.selected=null;
  api.renderEvidence();
  assert.match(elements.get("evidence-grid").innerHTML,/Player profile balance · OriginalUsername/);
});

test("username refresh preserves historical chart exclusions",()=>{
  const {api}=fixture();
  api.state.playerMeta.set("unresolved",{name:"RenamedModerator",roblox_name:"RenamedModerator",aliases:["holladayyyyyyy"]});
  assert.equal(api.isChartExcluded("unresolved"),true);
  api.state.playerMeta.set("unrelated",{name:"OtherAccount",display_name:"holladayyyyyyy"});
  assert.equal(api.isChartExcluded("unrelated"),false);
});

test("Gold Coin is opt-in and changes only hypothetical conversions",()=>{
  const {api,elements,context,observations}=fixture();
  const evaluate=expression=>vm.runInContext(expression,context);
  api.state.selected="id:7";
  const beforeFlags=api.standoutRows().map(item=>[item.cp.day_key,item.row.key,item.severity,item.change.delta]);
  assert.equal(api.state.goldCoin,false);
  assert.equal(evaluate("sellMode().factor"),1.5);
  assert.equal(evaluate("rainbowBase(15000000000n)"),10000000000n);
  assert.equal(evaluate("rainbowBase(0n)"),null);
  assert.equal(evaluate("rainbowBase(-100n)"),null);
  api.renderMovement();api.renderProfile();
  assert.match(elements.get("movement-list").innerHTML,/Rainbow-equivalent/);
  assert.match(elements.get("profile-content").innerHTML,/RAINBOW 1.5× BASE EQUIVALENT/);
  vm.runInContext("focusedFlag=standoutRows()[0]",context);
  api.renderOverview();
  assert.match(elements.get("overview-rate").innerHTML,/HYPOTHETICAL RAINBOW 1.5× BASE/);

  api.state.goldCoin=true;
  assert.equal(evaluate("sellMode().factor"),1.75);
  assert.equal(evaluate("rainbowBase(17500000000n)"),10000000000n);
  assert.equal(evaluate("rainbowBase(15000000000n)"),8571428571n);
  assert.equal(evaluate("rainbowBase(1n)"),1n);
  assert.equal(evaluate("rainbowBase(0n)"),null);
  assert.equal(evaluate("rainbowBase(-100n)"),null);
  assert.equal(evaluate("rainbowRateHtml(-1)"),"");
  api.renderMovement();api.renderProfile();api.renderOverview();
  assert.match(elements.get("movement-list").innerHTML,/Rainbow \+ Gold Coin-equivalent/);
  assert.match(elements.get("profile-content").innerHTML,/RAINBOW \+ GOLD COIN 1.75× BASE EQUIVALENT/);
  assert.match(elements.get("overview-rate").innerHTML,/HYPOTHETICAL RAINBOW \+ GOLD COIN 1.75× BASE/);
  assert.deepEqual(api.standoutRows().map(item=>[item.cp.day_key,item.row.key,item.severity,item.change.delta]),beforeFlags);
  assert.equal(observations[2].balance,"25000000000");
  api.state.goldCoin=false;
  api.renderMovement();api.renderProfile();api.renderOverview();
  assert.match(elements.get("profile-content").innerHTML,/RAINBOW 1.5× BASE EQUIVALENT/);
  assert.doesNotMatch(elements.get("overview-rate").innerHTML,/GOLD COIN/);
});

test("both ledger pages provide an unchecked Gold Coin control",()=>{
  for(const name of ["index.html","standouts.html"]){
    const html=fs.readFileSync(path.join(__dirname,"../site",name),"utf8");
    const toggle=html.match(/<input id="gold-coin-toggle"[^>]*>/)?.[0];
    assert.ok(toggle);
    assert.doesNotMatch(toggle,/\bchecked\b/);
    assert.match(html,/1\.75×/);
  }
});
