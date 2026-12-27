"use strict";

let focusedFlag=null;

// Ledger days select the photos. Only the actual player timestamps measure hours.
function gainWindow(index,key,days){
  const result={days,delta:null,elapsed:null,rainbow:null,gold:null,settlement:false};
  if(index<days || !key.startsWith("id:"))return result;
  const cps=state.data.checkpoints;
  let first,last;
  for(let i=index-days;i<=index;i++){
    const cp=cps[i],row=point(cp,key);
    if(!confirmed(row)||!Number.isFinite(Date.parse(row.at)))return result;
    if(last){
      if(Date.parse(cp.day_key)-Date.parse(cps[i-1].day_key)!==86400000 || !(hours(last.at,row.at)>0))return result;
      if(weekendSettlement(cp))result.settlement=true;
    }else first=row;
    last=row;
  }
  result.start=first.day_key;
  result.end=last.day_key;
  result.elapsed=hours(first.at,last.at);
  result.delta=BigInt(last.balance)-BigInt(first.balance);
  const rate=timeRate(result.delta,result.elapsed);
  if(rate>0){
    result.rainbow=rate/1.5;
    result.gold=rate/1.75;
  }
  return result;
}

// Freeze the reference before the first jump so the run cannot raise its own benchmark.
function priorWeeklyMedian(first){
  const weeks=[1,8,15].map(offset=>gainWindow(first.index-offset,first.row.key,7).delta);
  if(weeks.includes(null))return null;
  const median=weeks.sort((a,b)=>a<b?-1:a>b?1:0)[1];
  return median>0n?median:null;
}

function buildGainReviews(flags){
  const runs=new Map();
  // Standout flags arrive newest first. Never use later evidence for an earlier flag.
  for(const item of flags.slice().reverse()){
    if(item.kind!=="movement")continue;
    const {row,index,change,cp}=item;
    const key=row.key;
    item.gains={windows:[3,7].map(days=>gainWindow(index,key,days)),repeat:null};
    if(!item.bigGain || gainWindow(index,key,1).delta!==change.delta)continue;
    const event={index,cp,row,change};
    const run=runs.get(key),prior=run?.events.at(-1);
    const gap=prior && index-prior.index;
    // Require every date between the two jumps. Entry bounds and missing rows never qualify.
    if(!prior || gap<1 || gap>4 || gainWindow(index,key,gap).delta===null){
      runs.set(key,{events:[event],baseline:priorWeeklyMedian(event)});
      continue;
    }
    run.events.push(event);
    const baseline=run.baseline;
    item.gains.repeat={
      events:run.events.slice(),gap,baseline,
      weekly:baseline!==null && prior.change.delta>=baseline && change.delta>=baseline
    };
  }
  return flags;
}

function gainLink(item){
  const url=new URL("standouts.html",location.href);
  url.searchParams.set("day",item.cp.day_key);
  url.searchParams.set("player",item.row.key);
  url.searchParams.set("snapshot",item.cp.id);
  url.hash="standout-overview";
  return url.href;
}
function gainAmount(delta){
  if(delta===0n)return "0";
  if(delta<1000000n && delta> -1000000n)return signed(delta);
  return (delta>0n?"+":"")+(Number(delta)/1e9).toFixed(3)+"B";
}
const gainRate=value=>value===null?"—":(value/1e6).toFixed(2);
const gainDay=day=>new Date(day+"T12:00:00Z").toLocaleDateString("en-US",{month:"short",day:"numeric",timeZone:"UTC"});

function gainReport(item){
  const {repeat,windows}=item.gains;
  const events=repeat?.events || [item];
  const lines=[
    "**Moosewood Top C$ · "+playerName(item.row).replace(/[^A-Za-z0-9_]/g,"")+" · "+item.cp.day_key+"**",
    repeat?`**${repeat.weekly?"Weekly-sized repeat":"Repeated gains ≥8B"}** · ${events.length} jumps, last two ${repeat.gap} ledger day${repeat.gap===1?"":"s"} apart`:"Observed change",
    (events.length>6?"Last six jumps · ":"")+events.slice(-6).map(e=>`${gainDay(e.cp.day_key)} ${gainAmount(e.change.delta)}${weekendSettlement(e.cp)?" (Sat settlement)":""}`).join(" · ")+" C$"
  ];
  if(repeat)lines.push(repeat.baseline===null?"Weekly comparison unavailable.":"Median weekly net before this run (3 weeks) "+gainAmount(repeat.baseline)+" C$.");
  lines.push("**Hypothetical base M C$/h** · Rainbow 1.50× / Rainbow + Gold Coin 1.75×");
  for(const w of windows){
    lines.push(w.delta===null?`${w.days}d · insufficient verified history`:
      `${w.days}d · ${gainAmount(w.delta)} C$ over ${w.elapsed.toFixed(2)}h · ${w.rainbow===null?"no positive rate":gainRate(w.rainbow)+" / "+gainRate(w.gold)}${w.settlement?" · includes settlement":""}`);
  }
  lines.push("Photo-to-photo net balances only. Stored inventory, spending and playtime are unknown. These estimates cannot establish sales, boosts, farming speed or misconduct.",
    "<"+gainLink(item)+">");
  return lines.join("\n");
}

function rollingTable(windows){
  return `<table class="gain-table">
    <thead><tr><th scope="col">Window</th><th scope="col">Net C$</th><th scope="col">Rainbow<br>1.50×</th><th scope="col">+ GCoin<br>1.75×</th></tr></thead>
    <tbody>${windows.map(w=>`<tr><th scope="row">${w.days}d</th>${w.delta===null?
      '<td colspan="3">Insufficient verified history</td>':
      `<td title="${safe(exact(w.delta))}">${gainAmount(w.delta)}</td><td>${gainRate(w.rainbow)}</td><td>${gainRate(w.gold)}</td>`}</tr>${w.delta===null?"":`<tr class="gain-span"><td colspan="4">${gainDay(w.start)} → ${gainDay(w.end)} · ${w.elapsed.toFixed(2)}h${w.settlement?" · Includes Saturday settlement":""}</td></tr>`}`).join("")}</tbody>
  </table>`;
}

function gainHistory(item){
  const rows=[];
  for(let i=item.index;i>=0;i--){
    const cp=state.data.checkpoints[i];
    if(Date.parse(item.cp.day_key)-Date.parse(cp.day_key)>=30*86400000)break;
    if(!confirmed(point(cp,item.row.key)))continue;
    const net=gainWindow(i,item.row.key,1).delta;
    const cells=[3,7].map(days=>{
      const w=gainWindow(i,item.row.key,days);
      return `<td>${w.delta===null?"N/A":w.rainbow===null?"—":gainRate(w.rainbow)+" / "+gainRate(w.gold)}</td>`;
    });
    rows.push(`<tr><th scope="row">${gainDay(cp.day_key)}${weekendSettlement(cp)?" *":""}</th><td>${net===null?"N/A":gainAmount(net)}</td>${cells.join("")}</tr>`);
  }
  return `<details class="gain-history"><summary>Daily rates · 30 days through this flag</summary>
    <p>Verified days only. Each pair shows Rainbow / Rainbow + Gold Coin in M C$/h. * Saturday settlement. N/A means incomplete history.</p>
    <div tabindex="0" role="region" aria-label="Rolling rates by ledger day"><table class="gain-table"><thead><tr><th scope="col">Day</th><th scope="col">1d C$</th><th scope="col">3d</th><th scope="col">7d</th></tr></thead><tbody>${rows.join("")}</tbody></table></div></details>`;
}

function renderGainReview(item){
  if(!item.gains)return;
  const {repeat,windows}=item.gains;
  const title=repeat?.weekly?"Weekly-sized repeat":repeat?"Repeated gains ≥8B":"Rolling rates";
  const jumps=repeat?repeat.events.map(e=>{
    const label=gainDay(e.cp.day_key)+" "+gainAmount(e.change.delta)+(weekendSettlement(e.cp)?" (Sat)":"");
    return e.index===item.index?`<strong>${label}</strong>`:`<a href="${safe(gainLink(e))}">${label}</a>`;
  }).join(" · "):"";
  const section=document.createElement("section");
  section.className="gain-review";
  section.innerHTML=`<h3>${title}</h3>
    ${repeat?`<p>${jumps}</p><p>Latest pair · ${repeat.gap} ledger day${repeat.gap===1?"":"s"} apart.
      ${repeat.baseline===null?"Weekly comparison needs three complete prior weeks with a positive median.":`Median weekly change before the run was <b>${gainAmount(repeat.baseline)} C$</b> over three weeks.`}</p>`:""}
    <h4>Hypothetical base M C$/hour · through ${gainDay(item.cp.day_key)}</h4>
    ${rollingTable(windows)}
    <p>Positive net change ÷ photo hours ÷ multiplier. Gold Coin stacks with Rainbow. A dash means no positive rate. Selling stored inventory can make these figures overstate the rate earned during the window.</p>
    ${gainHistory(item)}
    <button type="button" class="gain-copy">Copy Discord report</button>
    <span role="status"></span><textarea readonly hidden aria-label="Discord report" rows="7"></textarea>`;
  $("overview-content").querySelector(".overview-links").before(section);
  section.querySelector("button").addEventListener("click",async()=>{
    const message=gainReport(item),status=section.querySelector('[role="status"]'),field=section.querySelector("textarea");
    try{
      await navigator.clipboard.writeText(message);
      field.hidden=true;
      status.textContent="Copied to clipboard.";
    }catch{
      field.value=message;
      field.hidden=false;
      field.focus();
      field.select();
      status.textContent="Copy the selected text below.";
    }
  });
}


function sinceWeekendHtml(key){
  const result=weekendAverages(key);
  const detail=result.reason||`${labelDate(result.first.at)} → ${labelDate(result.last.at)} · ${elapsedLabel(result.elapsed)} · ${signed(result.delta)} observed net held C$${result.latest?` · includes ${dayLabel(result.latest.day_key)} weekend sell`:" · no weekend sell in this date range"}`;
  return `<section class="overview-settlement-averages"><h4>Weekly change including weekend sells</h4><p>${safe(detail)}. The weekly figure normalizes the full photographed span to seven days, including the weekend balance change; daily is weekly ÷ 7. Neither is verified sales or a forecast.</p><div class="overview-metrics"><div><span>WEEKLY AVG INCLUDING WEEKEND SELL</span><b>${rateText(result.weekly,"week")}</b></div><div><span>DAILY AVG (WEEKLY ÷ 7)</span><b>${rateText(result.daily,"day")}</b></div></div></section>`;
}

function overviewRate() {
  if(!focusedFlag)return;
  const rows=rangedHistory(focusedFlag.row.key), node=$("overview-rate");
  if(rows.length<2){
    node.innerHTML=`${sinceWeekendHtml(focusedFlag.row.key)}<p>${rows.length} photographed daily reading${rows.length===1?"":"s"} in this window. Two are needed to measure an average net rate.</p>`;
    return;
  }
  const first=rows[0], last=rows.at(-1), elapsed=hours(first.at,last.at);
  const delta=BigInt(last.balance)-BigInt(first.balance), settlement=crossesSettlement(first.at,last.at);
  const hourly=timeRate(delta,elapsed),rate=hourly===null?null:settlement?hourly*168:hourly;
  const unit=settlement?"week":"hr";
  node.innerHTML=`${sinceWeekendHtml(focusedFlag.row.key)}<p>${rows.length} photographed points · ${safe(labelDate(first.at))} → ${safe(labelDate(last.at))} · ${elapsedLabel(elapsed)} between actual photos (gaps included).${settlement?" Saturday settlement included; normalize the entire observed window to seven days. This is held-balance change, not an earning pace.":""}</p><div class="overview-metrics"><div><span>${settlement?"WEEKLY AVG OBSERVED NET CHANGE":"OBSERVED NET RATE"}</span><b>${rateText(rate,unit)}</b></div><div><span>NET HELD C$ CHANGE</span><b>${signed(delta)}</b></div>${delta>0n?`<div><span>HYPOTHETICAL ${sellMode().upper} ${sellMode().multiplier} BASE (WINDOW)</span><b class="rainbow-static">${signed(rainbowBase(delta))}</b></div>`:""}${rate>0?`<div><span>HYPOTHETICAL ${state.goldCoin?"RAINBOW + GOLD COIN ":""}${sellMode().multiplier} BASE ${settlement?"WEEKLY AVG":"RATE"}</span><b class="rainbow-static">${rateText(rate/sellMode().factor,unit)}</b></div>`:""}</div>`;
}

function overviewRange(start,end) {
  const first=state.data.checkpoints[0].day_key, last=state.data.checkpoints.at(-1).day_key;
  const bound=day=>day<first?first:day>last?last:day;
  state.rangeStart=bound(start);
  const target=bound(end);
  state.rangeEnd=target<state.rangeStart?state.rangeStart:target;
  $("overview-start").value=state.rangeStart;$("overview-end").value=state.rangeEnd;
  const u=new URL(location.href);
  if(state.rangeStart===first && state.rangeEnd===last){u.searchParams.delete("from");u.searchParams.delete("to");}
  else{u.searchParams.set("from",state.rangeStart);u.searchParams.set("to",state.rangeEnd);}
  history.replaceState(null,"",u);
  renderOverview();
}

function bindOverviewRange(first,last){
  $("overview-start").addEventListener("change",()=>{const start=$("overview-start").value||first,end=$("overview-end").value||last;overviewRange(start,start>end?start:end);});
  $("overview-end").addEventListener("change",()=>{const start=$("overview-start").value||first,end=$("overview-end").value||last;overviewRange(start>end?end:start,end);});
  $("overview-week").addEventListener("click",()=>{const date=new Date(`${last}T12:00:00Z`);date.setUTCDate(date.getUTCDate()-6);overviewRange(date.toISOString().slice(0,10),last);});
  $("overview-all").addEventListener("click",()=>overviewRange(first,last));
}

function renderOverviewTimestamp(item) {
  const container = document.createElement("section");
  container.id = "standout-timestamp";
  container.className = "point-timestamp";
  container.setAttribute("aria-label", "Command timestamp for the selected standout");
  $("overview-content").querySelector(".overview-range").before(container);
  FischTimestampPanel.render(container, {
    displayTimeZone: viewerTimeZone,
    checkpoint: item.cp,
    row: item.row,
    selectedKey: item.row.key,
    playerName: playerName(item.row),
    previousRow: item.kind === "appearance" ? null : item.change.old,
    captures: state.data.captures,
    proofs: state.proofs
  });
}

function renderAppearanceOverview(item){
  const {cp,previous,row,lowerBound,previousFloor,severity}=item;
  const first=state.data.checkpoints[0].day_key,last=state.data.checkpoints.at(-1).day_key;
  const meta=player(row.key), url=new URL('./',location.href);
  const firstSeen=!memberHistory(row.key).some(reading=>new Date(reading.at)<new Date(row.at));
  url.searchParams.set('day',cp.day_key);url.searchParams.set('snapshot',cp.id);url.searchParams.set('player',row.key);
  if(state.rangeStart!==first||state.rangeEnd!==last){url.searchParams.set('from',state.rangeStart);url.searchParams.set('to',state.rangeEnd);}
  $("overview-content").innerHTML=`<div class="overview-person">${avatar(meta)}<span>${safe(playerName(row))}<small> · ${safe(dayLabel(cp.day_key))}</small></span></div><p><span class="overview-emphasis">HIGH · ${firstSeen?"FIRST PICTURED":"RETURNED"} TOP-50 ENTRY</span> · outside the previous complete board → #${row.rank}${weekendSettlement(cp)?" · Saturday settlement baseline":""}</p><div class="overview-metrics"><div><span>PREVIOUS #50 FLOOR</span><b>${safe(exact(boardAmount(previousFloor)))}</b></div><div><span>CURRENT #${row.rank} BALANCE</span><b>${safe(exact(row.balance))}</b></div><div><span>MINIMUM NET INCREASE</span><b>≥${safe(exact(lowerBound))}</b></div><div><span>EXACT PRIOR BALANCE / RATE</span><b>Unknown · no rate</b></div></div><p>The complete ${safe(dayLabel(previous.day_key))} Top-50 photo (${safe(labelDate(previous.at))}) has no matched account. Its #50 balance supplies a conservative upper bound on that player's prior held balance. ${safe(dayLabel(cp.day_key))} photo ${safe(labelDate(row.at))} confirms the new rank and balance; the bound is not an exact gain, gross sale, or hourly rate.</p><div class="overview-links">${appearanceBeforeProof(item)}${standoutProof(row,"Current rank proof")}</div><a class="overview-dashboard-link" href="${safe(url.href)}">Open day and player on dashboard ↗</a>${meta.roblox_id?`<a class="overview-dashboard-link" href="networker.html?target=${encodeURIComponent(meta.roblox_id)}">Compare account in Networker</a>`:""}<div class="overview-range"><h3>Average over your date range</h3><div class="overview-range-fields"><label>From <input id="overview-start" type="date" min="${first}" max="${last}" value="${state.rangeStart}" aria-label="First date for selected player's average"></label><label>Through <input id="overview-end" type="date" min="${first}" max="${last}" value="${state.rangeEnd}" aria-label="Last date for selected player's average"></label></div><div class="overview-range-actions"><button id="overview-week" type="button">Recent 7 days</button><button id="overview-all" type="button">All history</button></div><div id="overview-rate"></div><p>Two photo-verified player balances are required for an average; the prior board floor is not one.</p></div>`;
  $("overview-content").querySelector(".overview-emphasis").textContent=`${severity.toUpperCase()} · ${firstSeen?"FIRST PICTURED":"RETURNED"} TOP-50 ENTRY`;
  $("overview-content").querySelectorAll(".overview-metrics span")[3].textContent="BEFORE ENTRY · EXACT BALANCE / RATE";
  if(weekendSettlement(cp))$("overview-content").querySelector(".overview-metrics").insertAdjacentHTML("afterend",'<p class="settlement-context"><strong>WEEKEND SELL CONTEXT · SATURDAY BASELINE</strong> · The prior #50 floor only bounds the player’s earlier balance; the entry does not establish an individual sale or hourly rate.</p>');
  renderOverviewTimestamp(item);
  overviewRate();bindOverviewRange(first,last);
}

function renderOverview(){
  const item=focusedFlag;
  if(!item)return;
  if(item.kind==='appearance'){renderAppearanceOverview(item);return;}
  const {row,change,cp,previous,climb,severity,repeatWith}=item;
  const meta=player(row.key), first=state.data.checkpoints[0].day_key, last=state.data.checkpoints.at(-1).day_key;
  const url=new URL("./",location.href);
  url.searchParams.set("day",cp.day_key);url.searchParams.set("snapshot",cp.id);url.searchParams.set("player",row.key);
  if(state.rangeStart!==first||state.rangeEnd!==last){url.searchParams.set("from",state.rangeStart);url.searchParams.set("to",state.rangeEnd);}
  const context=patchEvents.filter(event=>new Date(event.at)>new Date(change.old.at)&&new Date(event.at)<=new Date(row.at));
  $("overview-content").innerHTML=`<div class="overview-person">${avatar(meta)}<span>${safe(playerName(row))}<small> · ${safe(dayLabel(cp.day_key))}</small></span></div><p><span class="overview-emphasis">${safe(severity.toUpperCase())} photographed change</span> · ${safe(dayLabel(previous.day_key))} #${change.old.rank} → ${safe(dayLabel(cp.day_key))} #${row.rank}${climb>0?` · ↑${climb} ranks`:""}</p><div class="overview-metrics"><div><span>OBSERVED NET HELD C$</span><b>${signed(change.delta)}</b></div><div><span>PHOTO INTERVAL</span><b>${elapsedLabel(change.elapsed)}</b></div><div><span>BEFORE</span><b>${safe(exact(change.old.balance))}</b></div><div><span>AFTER</span><b>${safe(exact(row.balance))}</b></div><div><span>NET RATE (NO MULTIPLIER)</span><b>${rateText(change.rate)}</b></div></div><p>Before photo ${safe(labelDate(change.old.at))}; after photo ${safe(labelDate(row.at))}. Neither photo establishes gross sales or activity throughout the interval.</p>${repeatWith?`${repeatedGainNote(item)}<button class="overview-other" type="button" data-other-day="${repeatWith.index}" data-other-player="${safe(row.key)}">Inspect the other large change ↗</button>`:""}${context.length?`<p class="event-context">Patch during this photo interval: ${context.map(event=>`<a href="${safe(event.source)}" target="_blank" rel="noopener noreferrer">${safe(event.version)} · ${safe(event.title)} ↗</a>`).join(" · ")}. Timing alone does not establish cause.</p>`:""}<div class="overview-links">${standoutProof(change.old,"Before original")}${standoutProof(row,"After original")}</div><a class="overview-dashboard-link" href="${safe(url.href)}">Open day and player on dashboard ↗</a>${meta.roblox_id?`<a class="overview-dashboard-link" href="networker.html?target=${encodeURIComponent(meta.roblox_id)}">Compare account in Networker</a>`:""}<div class="overview-range"><h3>Average over your date range</h3><div class="overview-range-fields"><label>From <input id="overview-start" type="date" min="${first}" max="${last}" value="${state.rangeStart}" aria-label="First date for selected player's average"></label><label>Through <input id="overview-end" type="date" min="${first}" max="${last}" value="${state.rangeEnd}" aria-label="Last date for selected player's average"></label></div><div class="overview-range-actions"><button id="overview-week" type="button">Recent 7 days</button><button id="overview-all" type="button">All history</button></div><div id="overview-rate"></div><p>First-to-last net balance ÷ actual elapsed time. Dormant gaps count unless excluded by the dates.</p></div>`;
  $("overview-content").querySelector(".overview-metrics b").insertAdjacentHTML("beforeend",`<small class="overview-exact">${safe(exact(change.delta))} exact</small>`);
  if(weekendSettlement(cp)){
    const rateMetric=$("overview-content").querySelectorAll(".overview-metrics > div")[4];
    rateMetric.querySelector("span").textContent="HOURLY RATE ACROSS SETTLEMENT";
    rateMetric.querySelector("b").textContent="Not inferred";
    $("overview-content").querySelector(".overview-metrics").insertAdjacentHTML("afterend",'<p class="settlement-context"><strong>WEEKEND SELL CONTEXT · SATURDAY BASELINE</strong> · The full net held-balance change and rank movement are flagged. The settlement window is not an hourly earning rate or proof of an individual sale.</p>');
  }
  renderGainReview(item);
  renderOverviewTimestamp(item);
  overviewRate();
  bindOverviewRange(first,last);
  $("overview-content").querySelector("[data-other-day]")?.addEventListener("click",(event)=>window.focusStandout(Number(event.currentTarget.dataset.otherDay),event.currentTarget.dataset.otherPlayer));
}

window.focusStandout=(index,key)=>{
  const flag=state.standoutFlags.find(item=>item.index===index && item.row.key===key);
  if(!flag)return;
  focusedFlag=flag;state.index=index;state.selected=key;
  $("standout-overview").scrollTop=0;
  const u=new URL(location.href);u.searchParams.set("day",flag.cp.day_key);u.searchParams.set("snapshot",flag.cp.id);u.searchParams.set("player",key);history.replaceState(null,"",u);
  renderOverview();renderHighlights();
  if(window.innerWidth<901)$("standout-overview").scrollIntoView({behavior:"smooth",block:"start"});
};

function updateStandoutFilter(){
  const u=new URL(location.href);
  if(state.standoutPattern==="all")u.searchParams.delete("pattern");
  else u.searchParams.set("pattern",state.standoutPattern);
  $("standout-overview").scrollTop=0;
  const first=visibleStandoutRows()[0];
  focusedFlag=first||null;
  state.selected=first?.row.key??null;
  if(first){
    state.index=first.index;
    u.searchParams.set("day",first.cp.day_key);
    u.searchParams.set("player",first.row.key);
    u.searchParams.set("snapshot",first.cp.id);
    renderOverview();
  }else{
    for(const field of ["day","player","snapshot"])u.searchParams.delete(field);
    $("overview-content").textContent="No selected flag. Adjust the filters to see player details.";
  }
  history.replaceState(null,"",u);
  renderHighlights();
}

async function initStandouts(){
  try{
    const response=await fetch("data.json",{cache:"no-cache"});if(!response.ok)throw new Error(`HTTP ${response.status}`);
    const data=await response.json();state.data=data;
    for(const cp of data.checkpoints)state.byCapture.set(cp.id,[]);
    for(const row of data.observations.filter(confirmed)){
      state.byCapture.get(row.checkpoint).push(row);
      if(!state.byPlayer.has(row.key))state.byPlayer.set(row.key,[]);
      state.byPlayer.get(row.key).push(row);
    }
    for(const meta of data.players)state.playerMeta.set(meta.key,meta);
    for(const proof of data.evidence)state.proofs.set(proof.id,proof);
    const first=data.checkpoints[0].day_key,last=data.checkpoints.at(-1).day_key,u=new URL(location.href);
    const valid=day=>/^\d{4}-\d{2}-\d{2}$/.test(day||"")&&day>=first&&day<=last;
    state.rangeStart=valid(u.searchParams.get("from"))?u.searchParams.get("from"):first;
    state.rangeEnd=valid(u.searchParams.get("to"))?u.searchParams.get("to"):last;
    if(state.rangeStart>state.rangeEnd){state.rangeStart=first;state.rangeEnd=last;}
    state.standoutFlags=buildGainReviews(standoutRows());
    const pattern=u.searchParams.get("pattern");
    if(pattern==="repeat"||pattern==="weekly")state.standoutPattern=pattern;
    $("flag-pattern").value=state.standoutPattern;
    const flags=visibleStandoutRows();
    const chosen=flags.find(item=>item.cp.id===u.searchParams.get("snapshot")&&item.row.key===u.searchParams.get("player"))||flags.find(item=>item.cp.day_key===u.searchParams.get("day")&&item.row.key===u.searchParams.get("player"))||flags[0];
    state.index=chosen?.index??data.checkpoints.length-1;
    state.selected=chosen?.row.key??null;
    if(chosen){focusedFlag=chosen;state.highlightPage=Math.floor(flags.indexOf(chosen)/8);renderOverview();}
    renderHighlights();
    if(chosen && u.hash==="#standout-overview" && u.searchParams.get("view")!=="daily"){
      $("standout-overview").scrollIntoView({block:"start"});
    }
    $("highlight-prev").addEventListener("click",()=>{state.highlightPage--;renderHighlights();});
    $("highlight-next").addEventListener("click",()=>{state.highlightPage++;renderHighlights();});
    $("flag-search").addEventListener("input",event=>{state.standoutSearch=event.target.value.trim().toLocaleLowerCase();state.highlightPage=0;updateStandoutFilter();});
    $("flag-severity").addEventListener("change",event=>{state.standoutSeverity=event.target.value;state.highlightPage=0;updateStandoutFilter();});
    $("flag-pattern").addEventListener("change",event=>{
      state.standoutPattern=event.target.value;
      state.highlightPage=0;
      updateStandoutFilter();
    });
    try{initDailyAnalysis(data,state.standoutFlags);}catch(error){$("daily-review-status").textContent=`Could not load Daily Analysis: ${error.message}`;$("daily-review-body").hidden=true;}
  }catch(error){$("highlight-list").textContent=`Could not load the evidence ledger: ${error.message}`;$("daily-review-status").textContent=`Could not load the analysis: ${error.message}`;}
}

initStandouts();
