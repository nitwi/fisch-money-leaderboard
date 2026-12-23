"use strict";

// The daily review consumes the exact report generated inside data.json.
// Formal standout flags still come solely from the existing standoutRows() classifier.
function dailyReviewUrl(review,key=null){
  const url=new URL("./",location.href);
  url.searchParams.set("day",review.day);url.searchParams.set("snapshot",review.checkpoint);
  if(key)url.searchParams.set("player",key);
  return url.href;
}
function dailyAmount(value,delta=false){
  if(value===null||value===undefined)return '<span class="daily-unknown">Unknown</span>';
  const n=BigInt(value),label=delta?signed(n):compact(n);
  return `<span class="${delta?(n>0n?"daily-up":n<0n?"daily-down":""):""}" title="${safe(exact(n))}">${safe(label)}</span>`;
}
function dailyProofLinks(ids,label){
  return (ids||[]).map(id=>byId(id)).filter(Boolean).map(p=>`<a class="daily-proof" href="${safe(evidenceUrl(p))}" target="_blank" rel="noopener noreferrer" title="Original ${safe(p.id)} · SHA-256 ${safe(p.sha256)}">${safe(label)} ${safe(p.id)} ↗</a>`).join(" ");
}
function dailyMetric(label,value,detail){
  return `<div class="daily-metric"><span>${safe(label)}</span><strong>${value}</strong><small>${detail}</small></div>`;
}
function dailyMovements(review,rows,kind){
  if(!rows.length)return '<p class="daily-empty">No verified movement in this category.</p>';
  return rows.map(r=>{
    const shift=r.climb>0?`↑${r.climb}`:r.climb<0?`↓${-r.climb}`:"→0";
    return `<div class="daily-person"><div class="daily-person-line">
      <a class="daily-name" href="${safe(dailyReviewUrl(review,r.key))}">${avatar(player(r.key))}<span>${safe(playerName(r))}<small>#${r.previous_rank} → #${r.rank}</small></span></a>
      <b class="daily-move" title="${safe(exact(r.delta))}">${kind==="climb"?safe(shift):dailyAmount(r.delta,true)}</b></div>
      <p>${kind==="climb"?"Net "+dailyAmount(r.delta,true):safe(shift)+" ranks"} · ${dailyAmount(r.previous_balance)} → ${dailyAmount(r.balance)} C$</p>
      <div class="daily-proof-row">${dailyProofLinks(r.before_evidence,"Before")}${dailyProofLinks(r.evidence,"After")}</div></div>`;
  }).join("");
}
function dailyRoster(review,items,entry){
  if(items===null)return '<p class="daily-empty">Requires two complete verified boards.</p>';
  if(!items.length)return '<p class="daily-empty">None observed.</p>';
  const target=entry?review:{day:review.previous_day,checkpoint:review.previous_checkpoint};
  return items.map(r=>`<div class="daily-person"><div class="daily-person-line">
    <a class="daily-name" href="${safe(dailyReviewUrl(target,r.key))}">${avatar(player(r.key))}<span>${safe(playerName(r))}<small>${entry?"Now":"Last seen"} #${r.rank}</small></span></a><b>${dailyAmount(r.board_balance)}</b></div>
    <div class="daily-proof-row">${dailyProofLinks(r.board_evidence,entry?"Current board":"Previous board")}</div></div>`).join("");
}
function renderDailyAnalysis(review,flags,report){
  const interval=review.previous_checkpoint?"Versus "+dayLabel(review.previous_day)+" · "+elapsedLabel(review.elapsed_seconds/3600)+" between board photos":"First recorded board · no prior comparison";
  const dayFlags=flags.filter(flag=>flag.cp.id===review.checkpoint);
  const count=dayFlags.length;
  $("daily-review-status").textContent=`Reviewed through ${dayLabel(report.latest_day)} · ${report.checkpoint_count} photo points · ${review.verified}/50 verified for selected board`;
  $("daily-dated-title").textContent=dayLabel(review.day)+(review.snapshot_count>1?` · Photo ${review.snapshot_number} of ${review.snapshot_count}`:"");
  $("daily-interval").textContent=interval+" · "+labelDate(review.at);
  $("daily-board-link").href=dailyReviewUrl(review);
  $("daily-before-link").hidden=!review.previous_checkpoint;
  if(review.previous_checkpoint)$("daily-before-link").href=dailyReviewUrl({day:review.previous_day,checkpoint:review.previous_checkpoint});
  const c=review.complete&&review.verified===50;
  const flagDetail=count?`${count} exceptional movement${count===1?"":"s"} met the existing thresholds.`:"No movement met the existing Standout thresholds.";
  $("daily-metrics").innerHTML=[
    dailyMetric(c?"Total Top 50 wealth":"Verified board subtotal",dailyAmount(c?review.board_total:review.verified_board_subtotal),
      review.board_total_change!==null?"Board total change "+dailyAmount(review.board_total_change,true):"Full-board change unavailable"),
    dailyMetric("Matched-player net change",dailyAmount(review.net_matched,true),safe(`${review.compared} comparable player${review.compared===1?"":"s"}`)),
    dailyMetric("Top 50 entry threshold",dailyAmount(review.floor),review.floor_change!==null?"Floor change "+dailyAmount(review.floor_change,true):"Requires complete boards"),
    dailyMetric("Standout flags",safe(count),safe(review.previous_checkpoint?flagDetail:"Baseline; no comparison"))
  ].join("");
  const n=review.compared, pct=x=>n?100*x/n:0;
  $("daily-distribution").innerHTML=n?`<div class="daily-bar" aria-hidden="true"><i class="daily-bar-up" style="width:${pct(review.increased)}%"></i><i class="daily-bar-down" style="width:${pct(review.decreased)}%"></i><i class="daily-bar-flat" style="width:${pct(review.unchanged)}%"></i></div>
    <div class="daily-bar-labels"><span class="daily-up">${review.increased} increased</span><span class="daily-down">${review.decreased} decreased</span><span>${review.unchanged} unchanged</span></div>
    <p class="daily-detail">Positive changes ${dailyAmount(review.positive_changes,true)} · negative changes ${dailyAmount(review.negative_changes,true)}.${review.top_two_positive_share_bp!==null?` The top two gainers accounted for <strong>${(review.top_two_positive_share_bp/100).toFixed(1)}%</strong> of all positive balance changes.`:""}</p>`:'<p class="daily-empty">No same-account photo comparison available.</p>';
  $("daily-gains").innerHTML=dailyMovements(review,review.top_gains,"gain");
  $("daily-losses").innerHTML=dailyMovements(review,review.top_losses,"loss");
  $("daily-climbs").innerHTML=dailyMovements(review,review.top_climbs,"climb");
  $("daily-entry-count").textContent=review.entries===null?"—":review.entries.length;
  $("daily-exit-count").textContent=review.exits===null?"—":review.exits.length;
  $("daily-entries").innerHTML=dailyRoster(review,review.entries,true);
  $("daily-exits").innerHTML=dailyRoster(review,review.exits,false);
  const w=review.seven_day;
  $("daily-week").innerHTML=w?`<p class="daily-detail">${safe(dayLabel(w.previous_day))} → ${safe(dayLabel(review.day))} · ${safe(elapsedLabel(w.elapsed_seconds/3600))} between board photos · ${w.compared} comparable players. Endpoint changes, not sums of daily rates.</p>
    <div class="daily-week-metrics">${dailyMetric("Matched net",dailyAmount(w.net_matched,true),"Same accounts at both endpoints")}${dailyMetric("Board wealth change",dailyAmount(w.board_total_change,true),"Includes roster changes")}${dailyMetric("Entry threshold change",dailyAmount(w.floor_change,true),"Rank #50 board balances")}</div>
    <a class="daily-proof" href="${safe(dailyReviewUrl({day:w.previous_day,checkpoint:w.previous_checkpoint}))}">Open seven-day baseline ↗</a>`:`<p class="daily-empty">No photographed checkpoint for ${safe(dayLabel(review.seven_day_target))}. No seven-day value is estimated.</p>`;
  const during=patchEvents.filter(e=>review.previous_at&&new Date(e.at)>new Date(review.previous_at)&&new Date(e.at)<=new Date(review.at));
  const latest=patchEvents.filter(e=>e.major&&new Date(e.at)<=new Date(review.at)).sort((a,b)=>new Date(b.at)-new Date(a.at))[0];
  const context=[...during,...(latest&&!during.includes(latest)?[latest]:[])];
  $("daily-meta").innerHTML=context.length?context.map(e=>`<div class="daily-event"><a href="${safe(e.source)}" target="_blank" rel="noopener noreferrer">${safe(e.title)} ↗</a><span>${safe(dayLabel(e.day))} · ${during.includes(e)?"During this photo interval":"Latest recorded major meta update"}</span><p>${safe(e.description)}</p>${e.outlook?.map(x=>`<p><strong>${safe(x.label)}:</strong> ${safe(x.text)}</p>`).join("")||""}</div>`).join("")+'<p class="daily-detail">Patch context is not evidence of the cause of any player’s balance change.</p>':'<p class="daily-empty">No recorded meta change for this interval.</p>';
  // Close the overlay on each date change; the reserved link-row slot never collapses.
  $("daily-settlement").open=false;
  $("daily-settlement").hidden=!review.weekend_settlement;
  $("daily-partial").hidden=review.status!=="partial";
  $("daily-flag-note").textContent=review.previous_checkpoint?flagDetail:"No prior checkpoint for the first recorded board.";
}
function initDailyAnalysis(data,flags){
  const report=data.daily_analysis, select=$("daily-review-date"), url=new URL(location.href);
  const tabs=[$("analysis-tab-flags"),$("analysis-tab-daily")];
  const panels=[$("analysis-panel-flags"),$("analysis-panel-daily")];
  let selected=null;
  function setMode(mode,write=true){
    const daily=mode==="daily";
    tabs.forEach((tab,i)=>{const active=i===Number(daily);tab.setAttribute("aria-selected",String(active));tab.tabIndex=active?0:-1;panels[i].hidden=!active;});
    if(write){
      const u=new URL(location.href);u.searchParams.set("view",daily?"daily":"flags");
      if(daily&&selected)u.searchParams.set("review",selected.checkpoint);
      history.replaceState(null,"",u);
    }
  }
  tabs.forEach((tab,i)=>{
    tab.addEventListener("click",()=>setMode(i?"daily":"flags"));
    tab.addEventListener("keydown",event=>{
      const target={ArrowLeft:1-i,ArrowRight:1-i,Home:0,End:1}[event.key];
      if(target===undefined)return;
      event.preventDefault();tabs[target].focus();setMode(target?"daily":"flags");
    });
  });
  setMode(url.searchParams.get("view")==="daily"?"daily":"flags",false);
  if(report?.version!==1||report.checkpoint_count!==data.checkpoints.length||
     report.latest_checkpoint!==data.checkpoints.at(-1)?.id||report.reviews?.length!==data.checkpoints.length||
     report.reviews.some((r,i)=>r.checkpoint!==data.checkpoints[i].id||r.day!==data.checkpoints[i].day_key||r.at!==data.checkpoints[i].at)){
    $("daily-review-status").textContent="Daily analysis is missing or out of sync with this ledger. Rebuild required.";
    $("daily-review-body").hidden=true;select.disabled=true;return;
  }
  const byCheckpoint=new Map(report.reviews.map(r=>[r.checkpoint,r]));
  const requested=url.searchParams.get("review")||(url.searchParams.get("view")==="daily"?url.searchParams.get("snapshot"):null);
  selected=byCheckpoint.get(requested)||report.reviews.at(-1);
  select.innerHTML=report.reviews.slice().reverse().map(r=>`<option value="${safe(r.checkpoint)}">${safe(dayLabel(r.day))}${r.snapshot_count>1?` · Photo ${r.snapshot_number}/${r.snapshot_count}`:""}${r.weekend_settlement?" · Settlement":""}</option>`).join("");
  function updateSelection(r,write=true){
    selected=r;select.value=r.checkpoint;
    renderDailyAnalysis(r,flags,report);
    const i=report.reviews.indexOf(r);
    $("daily-prev").disabled=i===0;$("daily-next").disabled=i===report.reviews.length-1;
    if(write){const u=new URL(location.href);u.searchParams.set("view","daily");u.searchParams.set("review",r.checkpoint);history.replaceState(null,"",u);}
  }
  select.addEventListener("change",()=>updateSelection(byCheckpoint.get(select.value)));
  $("daily-prev").addEventListener("click",()=>updateSelection(report.reviews[report.reviews.indexOf(selected)-1]));
  $("daily-next").addEventListener("click",()=>updateSelection(report.reviews[report.reviews.indexOf(selected)+1]));
  $("daily-latest").addEventListener("click",()=>updateSelection(report.reviews.at(-1)));
  $("daily-show-flags").addEventListener("click",()=>{setMode("flags");tabs[0].focus();});
  updateSelection(selected,false);
}
