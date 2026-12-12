'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const badges = require('../site/network-badges.js');
const focus = require('../site/networker-focus.js');
const core = require('../site/networker-core.js');
const graph = require('../site/network-graph.js');
const patterns = require('../site/username-patterns.js');

const CHECKED = '2026-12-10T06:00:00Z';
const EARLIER = '2026-12-09T06:00:00Z';
const GENERATED = '2026-12-10T06:01:00Z';
const source = id => `https://apis.roblox.com/cloud/v2/users/${id}/inventory-items?filter=badges%3Dtrue&maxPageSize=100`;
const item = (id, user = '1', extra = {}) => ({id, awarded_at: EARLIER, observed_at: CHECKED, source_url: source(user), ...extra});
const record = (id = '1', items = [], extra = {}) => ({id, badges: {status: 'complete', items,
  checked_at: CHECKED, fetched_at: CHECKED, source_url: source(id), attempted: true, pages_fetched: 1,
  http_status: 200, reason: 'complete', error: null, ...extra}});
const catalog = (items = [{id:'10', name:'First Fisch badge'}, {id:'20',name:'Second Fisch badge'}], extra = {}) => ({
  universe_id: '5750914919', name: 'Fisch', status: 'complete', items,
  source_url: 'https://badges.roblox.com/v1/universes/5750914919/badges?limit=100&sortOrder=Asc',
  checked_at: CHECKED, fetched_at: CHECKED, attempted: true, pages_fetched: 1,
  http_status: 200, reason: 'complete', error: null, ...extra});
const snapshot = (accounts = [record('1', [item('10'), item('99')])], extra = {}) => ({
  schema_version: 1, source: 'roblox_open_cloud_inventory', generated_at: GENERATED,
  accounts, catalog: catalog(), notes: [], ...extra});
const parse = (...args) => badges.readSnapshot(snapshot(...args));

test('complete public inventory uses exact unique badge IDs and a complete Fisch catalog', () => {
  const data = parse([record('1', [item('10'), item('99'), item('10')])]);
  const result = badges.summary(data, '1');
  assert.equal(result.observedCount, 2);
  assert.equal(result.countExact, true);
  assert.equal(result.fischCount, 1);
  assert.equal(result.fischShare, 0.5);
  assert.equal(result.latestAwards.length, 2);
  assert.equal(result.latestAwards[0].awardedAt, '2026-12-09T06:00:00.000Z');
  assert.equal(result.record.checkedAt, '2026-12-10T06:00:00.000Z');
  assert.equal('riskScore' in result, false);
  assert.equal('edges' in result, false);
});

test('partial inventories provide lower bounds without claiming complete Fisch share', () => {
  const result = badges.summary(parse([record('1', [item('10')], {status:'partial',http_status:429,reason:'rate_limited'})]), '1');
  assert.equal(result.observedCount, 1);
  assert.equal(result.countExact, false);
  assert.equal(result.fischCount, 1);
  assert.equal(result.fischExact, false);
  assert.equal(result.fischShare, null);
  assert.match(result.message, /Unlisted badges remain unknown/);
  const emptyPartial = badges.summary(parse([record('1', [], {status:'partial'})]), '1');
  assert.equal(emptyPartial.observedCount, null);
  assert.equal(emptyPartial.fischCount, null);
});

test('an incomplete Fisch catalog cannot produce a full game total or fraction', () => {
  const data = parse(undefined, {catalog:catalog([{id:'10',name:'Known Fisch badge'}], {status:'partial',http_status:429})});
  const result = badges.summary(data, '1');
  assert.equal(result.countExact, true);
  assert.equal(result.fischCount, 1);
  assert.equal(result.fischExact, false);
  assert.equal(result.fischShare, null);
});

test('missing, unconfigured, forbidden and visibility failures are never zero inventories', () => {
  const cases = [
    record('1', [], {status:'not_configured', attempted:false, pages_fetched:0, fetched_at:null, http_status:null}),
    record('1', [], {status:'unavailable', pages_fetched:0, fetched_at:null, http_status:403, reason:'forbidden'}),
    record('1', [], {status:'unavailable', pages_fetched:0, fetched_at:null, http_status:200, reason:'inventory_not_public'})
  ];
  for (const row of cases) {
    const result = badges.summary(parse([row]), '1');
    assert.equal(result.observedCount, null);
    assert.equal(result.fischCount, null);
    assert.equal(result.fischShare, null);
  }
  const denied = badges.summary(parse([cases[1]]), '1');
  assert.match(denied.message, /does not identify the reason/);
  assert.equal(badges.summary(null, '1').observedCount, null);
  assert.equal(badges.summary(parse(), '200').observedCount, null);
});

test('only a complete successful empty scan can report zero badges', () => {
  const result = badges.summary(parse([record('1')]), '1');
  assert.equal(result.observedCount, 0);
  assert.equal(result.fischCount, 0);
  assert.equal(result.fischShare, null);
  const deniedComplete = parse([record('1', [], {http_status:403})]);
  assert.equal(deniedComplete.accounts.has('1'), false);
  assert.equal(badges.summary(deniedComplete, '1').observedCount, null);
});

test('badge ID strings preserve large values and reject coercion or noncanonical identities', () => {
  assert.equal(badges.exactId('9007199254740993'), '9007199254740993');
  for (const id of [1, true, '001', '1.0', '1e2', '+1', '0', '-1', '9223372036854775808', '<script>'])
    assert.equal(badges.exactId(id), null);
  assert.equal(parse([record('01')]).accounts.size, 0);
  assert.equal(parse([record('1', [item(10)])]).accounts.size, 0);
  assert.equal(parse([record('1', [item('9007199254740993')])]).accounts.get('1').items.has('9007199254740993'), true);
});

test('invalid and mismatched source URLs cannot claim badge evidence', () => {
  const invalid = [
    source('1').replace('apis.roblox.com','apis.roblox.com.evil.example'),
    source('1').replace('https://','http://'),
    source('1') + '&x-api-key=secret',
    source('1') + '&filter=badges%3Dtrue',
    source('1') + '#fragment',
    source('2'),
    'https://name:secret@apis.roblox.com/cloud/v2/users/1/inventory-items?filter=badges%3Dtrue&maxPageSize=100'
  ];
  for (const source_url of invalid) {
    assert.equal(badges.inventoryUrl(source_url, '1'), null);
    assert.equal(parse([record('1', [item('10', '1', {source_url})])]).accounts.size, 0);
  }
  const otherGame = catalog(); otherGame.universe_id = '123';
  assert.equal(parse(undefined, {catalog:otherGame}).catalog, null);
  assert.equal(badges.catalogUrl('https://evil.example/v1/universes/5750914919/badges'), null);
  assert.ok(badges.inventoryUrl(source('1') + '&pageToken=next%2Bpage', '1'));
});

test('malformed pages do not become complete after silently discarding items', () => {
  const invalidItem = item('20', '1', {observed_at:'not-a-date'});
  assert.equal(parse([record('1', [item('10'), invalidItem])]).accounts.size, 0);
  assert.equal(parse([record('1', [item('10'), item('10', '1', {awarded_at:null})])]).accounts.size, 0);
  assert.equal(parse([record('1', [], {attempted:false})]).accounts.size, 0);
  const duplicate = parse([record('1'), record('1')]);
  assert.equal(duplicate.accounts.size, 0);
});

test('timestamps retain scan and award meaning and reject impossible chronology', () => {
  assert.equal(badges.timestamp('2026-02-30T00:00:00Z'), null);
  assert.equal(badges.timestamp('2026-12-10'), null);
  const futureAward = item('10', '1', {awarded_at:GENERATED});
  assert.equal(parse([record('1', [futureAward])]).accounts.size, 0);
  const futureScan = record('1', [], {checked_at:'2026-12-11T06:00:00Z'});
  assert.equal(parse([futureScan]).accounts.size, 0);
  const noAward = badges.summary(parse([record('1', [item('10', '1', {awarded_at:null})])]), '1');
  assert.equal(noAward.observedCount, 1);
  assert.equal(noAward.latestAwards.length, 0);
});

test('older snapshot or account evidence cannot overwrite newer saved checks', () => {
  const newer = parse();
  const olderPayload = snapshot([record('1', [])], {generated_at:EARLIER});
  assert.equal(badges.readSnapshot(olderPayload, newer), newer);
  const laterRun = snapshot([record('1', [], {checked_at:EARLIER,fetched_at:EARLIER})], {generated_at:'2026-12-11T06:01:00Z'});
  assert.equal(badges.readSnapshot(laterRun, newer).accounts.get('1').items.size, 2);
});

test('shared badges are positive-only on partial scans and never become graph relationships', () => {
  const payload = snapshot([record('1',[item('10'),item('20')]),
    record('2',[item('10','2')],{status:'partial'})]);
  const saved = JSON.stringify(payload);
  const data = badges.readSnapshot(payload);
  const shared = badges.sharedBadges(data,'1','2');
  assert.equal(shared.count, 1);
  assert.equal(shared.complete, false);
  assert.deepEqual(shared.items,[{id:'10',name:'First Fisch badge'}]);
  assert.equal('edges' in shared,false);
  assert.equal('ownership' in shared,false);
  assert.equal(JSON.stringify(payload),saved);
  assert.equal(badges.sharedBadges(data,'1','1').available,false);
  assert.equal(badges.sharedBadges(data,'1','3').count,null);
  const none = parse([record('1',[item('10')]),record('2',[item('99','2')],{status:'partial'})]);
  assert.equal(badges.sharedBadges(none,'1','2').count,null);
  const completeNone = parse([record('1',[item('10')]),record('2',[item('99','2')])]);
  assert.equal(badges.sharedBadges(completeNone,'1','2').count,0);
});

class Element {
  constructor(tag='div') {
    this.tagName=tag;this.children=[];this.value='';this.hidden=false;this.disabled=false;
    this.attributes={};this.listeners={};this.className='';this.open=false;
    this.classList={toggle:()=>{}};
  }
  set textContent(value){this.children=[String(value)]}
  get textContent(){return this.children.map(x=>typeof x==='string'?x:x.textContent).join('')}
  get lastChild(){return this.children.at(-1)}
  append(...items){this.children.push(...items)}
  replaceChildren(...items){this.children=[];this.append(...items)}
  addEventListener(kind,fn){(this.listeners[kind] ||= []).push(fn)}
  setAttribute(k,v){this.attributes[k]=String(v)}
  scrollIntoView(){}
  replaceWith(){}
}
async function renderBadgeSnapshot(overlay) {
  const elements=new Map(), fetched=[], calls=[];
  const accounts=[{id:'1',username:'RootAccount',ledger:true,latest_rank:1},
    {id:'2',username:'InspectedAccount',ledger:true,latest_rank:2}];
  const data={schema_version:1,generated_at:CHECKED,accounts,network_nodes:[],historical_friend_edges:[]};
  const before=JSON.stringify(data);
  const document={getElementById(id){if(!elements.has(id))elements.set(id,new Element());return elements.get(id)},
    createElement(tag){return new Element(tag)}};
  const location={href:'https://example.test/networker.html',search:''};
  const browser={document,location,FischNetworker:core,FischNetworkBadges:badges,FischUsernamePatterns:patterns,
    FischNetworkGraph:{buildBranches:graph.buildBranches,mount(_el,options){calls.push(options);options.onSelect(options.focusId);
      return {update(next){calls.push(next);next.onSelect(next.focusId)}}}},
    history:{replaceState(_s,_unused,url){location.href=String(url);location.search=new URL(url).search}},
    fetch:async url=>{fetched.push(url);return {ok:url==='network-data.json'||(url==='network-badges.json'&&overlay!==null),
      status:404,json:async()=>url==='network-data.json'?data:overlay}}};
  focus.start(browser);
  await new Promise(resolve=>setImmediate(resolve));
  return {elements,fetched,calls,data,before};
}

test('optional badge JSON absence does not block Networker or manufacture zero counts', async()=>{
  const {elements,fetched}=await renderBadgeSnapshot(null);
  assert.equal(elements.get('networker-app').hidden,false);
  const text=elements.get('nwf-badge-evidence').textContent;
  assert.match(text,/Not collected/);
  assert.match(text,/No saved public badge inventory/);
  assert.doesNotMatch(text,/0 badges|0 Fisch|0%/);
  assert.equal(fetched.every(url=>!url.startsWith('https:')),true);
});

test('selected-node badge review leaves the root and social graph unchanged', async()=>{
  const overlay=snapshot([record('1',[item('10'),item('99')]),record('2',[item('10','2')],{status:'partial'})]);
  const {elements,calls}=await renderBadgeSnapshot(overlay);
  const first=calls[0], originalEdges=JSON.stringify(first.network.edges);
  assert.match(elements.get('nwf-badge-account').textContent,/@RootAccount/);
  assert.match(elements.get('nwf-badge-evidence').textContent,/50%/);
  first.onSelect('2');
  assert.match(elements.get('nwf-root-label').textContent,/@RootAccount/);
  assert.match(elements.get('nwf-badge-account').textContent,/@InspectedAccount/);
  const text=elements.get('nwf-badge-evidence').textContent;
  assert.match(text,/Partial saved scan/);
  assert.match(text,/At least 1 shared badge/);
  assert.match(text,/Award times come from Roblox/);
  assert.equal(JSON.stringify(first.network.edges),originalEdges);
  assert.equal(first.focusId,'1');
});

test('untrusted inventory overlays fail independently of the saved social network', async()=>{
  const {elements}=await renderBadgeSnapshot({...snapshot(),source:'untrusted'});
  assert.equal(elements.get('networker-app').hidden,false);
  assert.match(elements.get('nwf-badge-evidence').textContent,/could not be validated/);
});
