'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const graph = require('../site/network-graph.js');
const core = require('../site/networker-core.js');

const CHECKED = '2026-11-24T10:20:30.000Z';
const avatar = ids => ({status: 'ok', assets: ids.map(id => ({id})), fetched_at: CHECKED,
  source_url: 'https://avatar.roblox.com/v1/users/1/avatar'});
const full = () => avatar(core.RBI_AVATAR_RULES.presets[0].assetIds);
const partial = () => avatar(core.RBI_AVATAR_RULES.presets[0].assetIds.slice(0, 1));
const evidence = () => [{method: 'roblox_website', source_label: 'Roblox website observation',
  source_url: 'https://www.roblox.com/users/1/friends#!/friends', observed_at: CHECKED}];
const edge = (from, to, kind = 'friend') => ({kind, from: String(from), to: String(to), evidence: evidence()});
const account = (id, extra = {}) => ({id: String(id), username: `player${id}`, ledger: true, ...extra});
function makeNetwork(nodes, edges) { return {nodes: new Map(nodes.map(node => [node.id, node])), edges}; }
function build(nodes, edges, extra = {}) { return graph.buildBranches({core, network: makeNetwork(nodes, edges), focusId: '1', ...extra}); }
const ids = model => model.nodes.map(node => node.id);

test('eligibility distinguishes historical ledger, full presets, partial presets and unchecked avatars', () => {
  assert.equal(graph.eligibility(account(1), core).eligible, true);
  assert.equal(graph.eligibility(account(1), core).label, 'Leaderboard history');
  assert.equal(graph.eligibility(account(1, {latest_rank: 4}), core).label, 'Leaderboard #4');
  const external = account(2, {ledger: false, avatar: full()});
  assert.equal(graph.eligibility(external, core).category, 'full');
  assert.equal(graph.eligibility(external, core).eligible, true);
  const incomplete = account(3, {ledger: false, avatar: partial()});
  assert.equal(graph.eligibility(incomplete, core).category, 'partial');
  assert.equal(graph.eligibility(incomplete, core).eligible, false);
  assert.equal(graph.eligibility(incomplete, core, true).eligible, false);
  for (const value of [undefined, {status: 'unavailable', assets: full().assets}]) {
    const unchecked = graph.eligibility(account(4, {ledger: false, avatar: value}), core, true);
    assert.equal(unchecked.category, 'unknown'); assert.equal(unchecked.eligible, false);
  }
  assert.equal(graph.eligibility(account(5, {ledger: false, avatar: avatar([])}), core).category, 'none');
});

test('branches use observed connections, and do not connect matching names or matching avatars by themselves', () => {
  const nodes = [account(1, {avatar: full()}), account(2), account(3, {ledger: false, avatar: full()}),
    account(4, {ledger: false}), account(5, {ledger: false, avatar: partial()}), account(6, {ledger: false, avatar: avatar([])}),
    account(7, {username: 'player1', avatar: full()})];
  const edges = [edge(1, 2), edge(1, 3), edge(1, 4), edge(1, 5), edge(1, 6)];
  const model = build(nodes, edges);
  assert.deepEqual(ids(model), ['1', '2', '3']);
  assert.deepEqual(model.hidden, {unchecked: 1, partial: 1, noMatch: 1});
  assert.equal(model.directStats.total, 5); assert.equal(model.directStats.eligible, 2);
  assert.deepEqual(ids(build(nodes, edges, {includePartial: true})), ['1', '2', '3']);
  assert.deepEqual(ids(build(nodes, [])), ['1']);
});

test('shared external connector appears only from two distinct observed ledger edges', () => {
  const nodes = [account(1), account(2), account(3), account(4, {ledger:false, avatar:{status:'unavailable'}}),
    account(5, {ledger:false}), account(6, {ledger:false})];
  const edges = [edge(1,4), edge(2,4), edge(1,5), edge(1,6),
    {kind:'name', from:'1',to:'5',evidence:evidence()}];
  const basic = build(nodes, edges);
  assert.deepEqual(ids(basic), ['1']);
  const graph = build(nodes, edges, {includeConnectors:true});
  assert.equal(graph.eligibility.get('4').category, 'connector');
  assert.equal(graph.eligibility.get('4').ledgerConnections, 2);
  assert.equal(graph.eligibility.get('5').eligible, false);
  assert.deepEqual(ids(graph), ['1','4']);
  const expanded = build(nodes, edges, {includeConnectors:true,expandedIds:['4']});
  assert.equal(expanded.nodes.some(node => node.id === '2'),true);
  assert.equal(expanded.edges.length,2);
  const external = build(nodes,edges,{includeExternal:true});
  assert.equal(external.nodes.length,4);
  assert.equal(external.eligibility.get('5').category,'external');
});

test('disclosure categories remain independent of freely placed graph cards', () => {
  const nodes = [
    account(1), account(2), account(3),
    account(4, {ledger: false, username:'ExternalBridge', avatar: {status:'unavailable'}}),
    account(5, {ledger: false}), account(6, {ledger: false})
  ];
  const edges = [edge(1,2), edge(1,4), edge(4,3),
    edge(1,5,'follow'), edge(6,1,'follow')];
  const model = build(nodes,edges,{quadrant:true,includeConnectors:true,includeExternal:true,
    laneLimits:{right:1,left:1,up:1,down:1}});
  assert.deepEqual(model.laneCounts,{up:1,down:1,left:1,right:1});
  assert.deepEqual(model.laneShown,{up:1,down:1,left:1,right:1});
  assert.equal(model.lanes.get('2'),'right');
  assert.equal(model.lanes.get('4'),'left');
  assert.equal(model.lanes.get('5'),'up');
  assert.equal(model.lanes.get('6'),'down');
  const pos=graph.layout(model);
  assert.deepEqual(pos.get('1'),{x:0,y:0});
  assertClearCards(graph.routeEdges(model.edges,pos,model.parents,{free:true}),pos);
  assert.equal(new Set([...pos.values()].map(p=>p.x+':'+p.y)).size,5);
  assert.equal(model.edges.length,4,'only the four observed root edges are drawn until a branch expands');
  const deeper=build(nodes,edges,{quadrant:true,includeConnectors:true,includeExternal:true,
    laneLimits:{right:1,left:1,up:1,down:1},expandedIds:['4']});
  assert.ok(deeper.nodes.some(n=>n.id==='3'));
  const deepPositions=graph.layout(deeper);
  assertClearCards(graph.routeEdges(deeper.edges,deepPositions,deeper.parents,{free:true}),deepPositions);
});

test('dense shared external connectors are paged rather than compressed into one column', () => {
  const nodes=[account(1),account(2),...Array.from({length:65},(_,i)=>
    account(i+10,{ledger:false,username:'external'+i,avatar:{status:'unavailable'}}))];
  const edges=nodes.slice(2).flatMap(n=>[edge(1,n.id),edge(2,n.id)]);
  const model=build(nodes,edges,{quadrant:true,includeConnectors:true,
    laneLimits:{up:4,right:6,down:4,left:5}});
  assert.equal(model.directStats.total,65);
  assert.equal(model.laneCounts.left,65);
  assert.equal(model.laneShown.left,5);
  assert.equal(model.nodes.length,6,'root plus five visible connectors, not 65 tiny cards');
  assert.equal(model.omittedEligibleIds.length,60);
  const pos=graph.layout(model);
  assert.equal(new Set([...pos.values()].map(v=>v.x+':'+v.y)).size,6);
  assertClearCards(graph.routeEdges(model.edges,pos,model.parents,{free:true}),pos);
  const more=build(nodes,edges,{quadrant:true,includeConnectors:true,
    laneLimits:{up:4,right:6,down:4,left:10}});
  assert.equal(more.nodes.length,11);
  assert.equal(more.laneShown.left,10);
});

test('leaderboard lane retains priority even when a ledger account is also followed', () => {
  const nodes=[account(1),account(2),account(3,{ledger:false}),account(4,{ledger:false})];
  const edges=[edge(1,2),edge(1,2,'follow'),edge(1,3),edge(1,3,'follow'),edge(4,1,'follow')];
  const model=build(nodes,edges,{quadrant:true,includeExternal:true});
  assert.equal(model.lanes.get('2'),'right');
  assert.equal(model.lanes.get('3'),'left','external friend stays left even if followed');
  assert.equal(model.lanes.get('4'),'down');
  assert.equal(model.edges.filter(e=>e.kind==='follow').length,3,'directional edges are kept');
});

test('mixed-category layout has no overlapping cards', () => {
  const nodes=[account(1), ...Array.from({length:6},(_,i)=>account(i+2)),
    ...Array.from({length:5},(_,i)=>account(i+20,{ledger:false})),
    ...Array.from({length:4},(_,i)=>account(i+30,{ledger:false})),
    ...Array.from({length:4},(_,i)=>account(i+40,{ledger:false}))];
  const edges=[
    ...nodes.filter(n=>Number(n.id)>=2 && Number(n.id)<=7).map(n=>edge(1,n.id)),
    ...nodes.filter(n=>Number(n.id)>=20 && Number(n.id)<=24).flatMap(n=>[edge(1,n.id),edge(2,n.id)]),
    ...nodes.filter(n=>Number(n.id)>=30 && Number(n.id)<=33).map(n=>edge(1,n.id,'follow')),
    ...nodes.filter(n=>Number(n.id)>=40 && Number(n.id)<=43).map(n=>edge(n.id,1,'follow'))];
  const model=build(nodes,edges,{quadrant:true,includeConnectors:true,includeExternal:true,
    laneLimits:{right:6,left:5,up:4,down:4}});
  assert.deepEqual(model.laneCounts,{up:4,down:4,left:5,right:6});
  assert.equal(model.nodes.length,20);
  const positions=graph.layout(model);
  for(const [id,a] of positions) for(const [other,b] of positions) {
    if(id>=other) continue;
    assert.ok(Math.abs(a.x-b.x)>=224 || Math.abs(a.y-b.y)>=72,
      'overlapping cards: '+id+' and '+other);
  }
});

test('every one of the 22 verified RBI presets can qualify a connected external account', () => {
  const nodes = [account(1), ...core.RBI_AVATAR_RULES.presets.map((preset, index) => account(index + 2, {ledger: false, avatar: avatar(preset.assetIds)}))];
  const model = build(nodes, nodes.slice(1).map(node => edge(1, node.id)));
  assert.equal(model.nodes.length, 23);
  for (const node of model.nodes.slice(1)) assert.equal(model.eligibility.get(node.id).category, 'full');
});

test('an unqualified main account is retained and all eligible direct neighbors open initially', () => {
  const model = build([account(1, {ledger: false}), ...Array.from({length: 25}, (_, i) => account(i + 2))],
    Array.from({length: 25}, (_, i) => edge(1, i + 2)));
  assert.equal(model.nodes.length, 26); assert.equal(model.eligibility.get('1').eligible, false);
  assert.equal(model.focusId, '1'); assert.equal(model.parents.size, 25);
});

test('positive counterpart observations remain visible even when main account has no readable lists', () => {
  const a = account(1, {friends: {status: 'unavailable', items: []}});
  const b = account(2, {friends: {status: 'partial', items: [{id: '1'}], fetched_at: CHECKED}});
  const model = graph.buildBranches({core, accounts: [a, b], network: core.socialNetwork([a, b]), focusId: '1'});
  assert.deepEqual(ids(model), ['1', '2']); assert.equal(model.edges.length, 1);
  assert.equal(model.edges[0].evidence[0].ownerId, '2');
});

test('same-root expansion reveals connected eligible descendants, collapse removes only unreachable branches', () => {
  const nodes = Array.from({length: 6}, (_, i) => account(i + 1));
  const edges = [edge(1, 2), edge(2, 3), edge(3, 4), edge(1, 5), edge(5, 3), edge(3, 6)];
  assert.deepEqual(ids(build(nodes, edges)), ['1', '2', '5']);
  assert.deepEqual(new Set(ids(build(nodes, edges, {expandedIds: ['2']}))), new Set(['1', '2', '5', '3']));
  const expanded = build(nodes, edges, {expandedIds: ['2', '3']});
  assert.equal(expanded.nodes.length, 6); assert.equal(expanded.focusId, '1');
  assert.equal(expanded.edges.length, 6, 'cross-links between visible nodes are preserved');
  assert.deepEqual(ids(build(nodes, edges, {expandedIds: ['3']})), ['1', '2', '5'], 'disconnected expansion does not introduce nodes');
  assert.equal(build(nodes, edges, {expandedIds: ['5', '3']}).nodes.length, 6, 'second expanded path keeps shared branch reachable');
});

test('followers retain arrow direction and deduplicated friendship edges retain provenance', () => {
  const sourceEdges = [edge(2, 1, 'follow'), edge(1, 2, 'follow'), edge(1, 2), edge(2, 1),
    {kind: 'avatar', from: '1', to: '3', evidence: evidence()}, {kind: 'friend', from: '1', to: '3', evidence: []}];
  const model = build([account(1), account(2), account(3)], sourceEdges);
  assert.deepEqual(ids(model), ['1', '2']); assert.equal(model.edges.length, 3);
  assert.ok(model.edges.some(value => value.kind === 'follow' && value.from === '2' && value.to === '1'));
  assert.ok(model.edges.some(value => value.kind === 'follow' && value.from === '1' && value.to === '2'));
  assert.equal(model.edges.find(value => value.kind === 'friend').evidence.length, 2);
});

test('malformed IDs, self-links and missing endpoint metadata cannot become branch nodes', () => {
  const nodes = [account(1), account(2), account('javascript:alert(1)')];
  const model = build(nodes, [edge(1, 1), edge(1, 9), edge(1, 'javascript:alert(1)'), edge(1, 2)], {focusId: '001'});
  assert.deepEqual(ids(model), ['1', '2']);
  const missing = build(nodes, [edge(1, 2)], {focusId: '999'});
  assert.equal(missing.root, null); assert.deepEqual(missing.nodes, []); assert.equal(graph.layout(missing).size, 0);
});

test('accounts supplement network metadata without losing an external node avatar observation', () => {
  const nodes = [account(1), account(2, {ledger: false, avatar: full()}), account(3, {ledger: false, avatar: full()})];
  const model = build(nodes, [edge(1, 2), edge(1, 3)], {accounts: [account(2, {ledger: true, latest_rank: 7})]});
  assert.equal(model.nodesById.get('2').avatar.status, 'ok');
  assert.equal(model.eligibility.get('2').label, 'Leaderboard #7');
  assert.equal(model.eligibility.get('3').category, 'full');
});

test('visible nodes are bounded with honest eligible omission counts, never an arbitrary twelve-node cap', () => {
  const nodes = Array.from({length: 160}, (_, i) => account(i + 1));
  const edges = nodes.slice(1).map(node => edge(1, node.id));
  const bounded = build(nodes, edges);
  assert.equal(bounded.nodes.length, 120); assert.equal(bounded.omittedEligibleIds.length, 40);
  assert.equal(bounded.directStats.eligible, 159); assert.equal(bounded.edges.length, 119);
  assert.equal(build(nodes, edges, {maxNodes: 8}).nodes.length, 8);
  assert.equal(build(nodes, edges, {maxNodes: Infinity}).nodes.length, 120);
});

test('hidden counts deduplicate unchecked neighbors shared by multiple open branches', () => {
  const nodes = [account(1), account(2), account(3, {ledger: false})];
  const model = build(nodes, [edge(1, 2), edge(1, 3), edge(2, 3)], {expandedIds: ['2']});
  assert.equal(model.hidden.unchecked, 1); assert.equal(graph.neighborStats('2', model).unchecked, 1);
});

test('tree layout holds the main account fixed and produces distinct coordinates for each visible node', () => {
  const model = build([account(1), account(2), account(3), account(4)], [edge(1, 2), edge(1, 3), edge(2, 4)], {expandedIds: ['2']});
  const positions = graph.layout(model);
  assert.deepEqual(positions.get('1'), {x: 0, y: 0});
  assert.equal(new Set([...positions.values()].map(p => `${p.x},${p.y}`)).size, 4);
  assert.ok(positions.get('4').x > positions.get('2').x);
  const arranged = graph.layout(model, new Map([['1', {x: 100, y: 100}], ['2', {x: 444, y: 125}]]));
  assert.deepEqual(arranged.get('1'), {x: 0, y: 0});
  assert.deepEqual(arranged.get('2'), {x: 444, y: 125});
});

test('fit and zoom preserve finite coordinates and zoom around the chosen canvas point', () => {
  const positions = graph.layout(build([account(1), account(2)], [edge(1, 2)]));
  const initial = graph.fitTransform(positions, 800, 500), anchor = {x: 211, y: 182};
  const next = graph.zoomTransform(initial, 1.25, anchor);
  assert.ok(next.scale > initial.scale);
  assert.ok(Math.abs((anchor.x - initial.x) / initial.scale - (anchor.x - next.x) / next.scale) < 1e-8);
  assert.ok(Math.abs((anchor.y - initial.y) / initial.scale - (anchor.y - next.y) / next.scale) < 1e-8);
  for (const value of Object.values(graph.fitTransform(new Map(), 0, 0))) assert.ok(Number.isFinite(value));
});

test('same-column cross-links bypass intervening cards and keep friend and reciprocal follow lanes distinct', () => {
  const positions = new Map([['1', {x: 0, y: 0}], ['2', {x: 306, y: -94}], ['3', {x: 306, y: 0}], ['4', {x: 306, y: 94}]]);
  const routes = [edge(2, 4), edge(2, 4, 'follow'), edge(4, 2, 'follow')].map(item => graph.edgeGeometry(item, positions));
  assert.equal(new Set(routes.map(route => route.path)).size, 3);
  for (const route of routes) {
    const coordinates = route.path.match(/-?\d+(?:\.\d+)?/g).map(Number);
    for (let i = 0; i < coordinates.length; i += 2) assert.ok(coordinates[i] > 306 + 112, 'entire route is outside the right card edge');
    assert.ok(route.path.includes(' L ')); assert.ok(route.path.includes(' Q '), 'side lane has rounded bends');
  }
  const fit = graph.fitTransform(positions, 420, 320, routes.flatMap(route => route.points));
  for (const route of routes) for (const point of route.points) {
    assert.ok(point.x * fit.scale + fit.x >= 0 && point.x * fit.scale + fit.x <= 420, 'Fit includes route horizontal bounds');
    assert.ok(point.y * fit.scale + fit.y >= 0 && point.y * fit.scale + fit.y <= 320, 'Fit includes route vertical bounds');
  }
});

test('saved real snapshot excludes unchecked external accounts while preserving ledger connections', () => {
  const file = path.join(__dirname, '../site/network-data.json');
  const data = JSON.parse(fs.readFileSync(file, 'utf8'));
  const network = core.socialNetwork(data.accounts, data.network_nodes);
  const main = graph.buildBranches({network, accounts: data.accounts, core, focusId: '1316700350'});
  assert.equal(main.directStats.eligible, 6);
  assert.deepEqual(new Set(main.nodes.slice(1).map(node => node.username)), new Set(['untoldmemoria', 'n6sy', 'Erutobi', 'Canizan', 'zerealali', 'NoRoblox_Support']));
  assert.equal(main.hidden.unchecked, main.directStats.total - 6);
  const reference = graph.buildBranches({network, accounts: data.accounts, core, focusId: '12013950464'});
  assert.equal(reference.nodes.length, 1); assert.equal(reference.hidden.unchecked, 1);
  assert.equal(reference.hidden.noMatch, 0);
});

// Small DOM fixture: exercises component actions and pointer state without a network/browser.
class Element {
  constructor(tag, doc) {
    this.tagName = tag.toUpperCase(); this.ownerDocument = doc; this.children = []; this.parentNode = null;
    this.attributes = new Map(); this.listeners = new Map(); this._text = ''; this.className = '';
    this.classList = {toggle: (token, force) => {
      const values = new Set(this.className.split(/\s+/).filter(Boolean));
      const add = force === undefined ? !values.has(token) : force;
      if (add) values.add(token); else values.delete(token); this.className = [...values].join(' '); return add;
    }};
  }
  set textContent(value) { this._text = String(value); this.replaceChildren(); }
  get textContent() { return this._text + this.children.map(item => item.textContent).join(''); }
  removeAttribute(key) { this.attributes.delete(key); }
  setAttribute(key, value) { this.attributes.set(key, String(value)); if (key === 'class') this.className = String(value); }
  getAttribute(key) { return key === 'class' ? this.className : this.attributes.get(key) ?? null; }
  append(...children) { for (const child of children) { child.remove(); this.children.push(child); child.parentNode = this; } }
  replaceChildren(...children) { for (const child of this.children) child.parentNode = null; this.children = []; this.append(...children); }
  remove() { if (this.parentNode) { this.parentNode.children = this.parentNode.children.filter(item => item !== this); this.parentNode = null; } }
  addEventListener(type, callback) { if (!this.listeners.has(type)) this.listeners.set(type, new Set()); this.listeners.get(type).add(callback); }
  removeEventListener(type, callback) { this.listeners.get(type)?.delete(callback); }
  getBoundingClientRect() { return {left: 0, top: 0, width: 900, height: 500}; }
  setPointerCapture() {}
  releasePointerCapture() {}
  dispatch(type, props = {}) {
    const event = {type, target: this, preventDefault() { this.defaultPrevented = true; }, stopPropagation() {}, ...props};
    for (const callback of this.listeners.get(type) || []) callback(event);
    return event;
  }
  click() { if (!this.disabled) this.dispatch('click'); }
}
function descendants(root) { return [root, ...root.children.flatMap(descendants)]; }
function fixture(extra = {}) {
  const observers = [];
  const doc = {defaultView: {ResizeObserver: class {
    constructor(callback) { this.callback = callback; this.disconnected = false; observers.push(this); }
    observe() {} disconnect() { this.disconnected = true; }
  }}};
  doc.createElement = tag => new Element(tag, doc); doc.createElementNS = (_, tag) => new Element(tag, doc);
  const container = new Element('div', doc);
  const nodes = [account(1), account(2), account(3), account(4, {ledger: false, avatar: partial()})];
  const network = makeNetwork(nodes, [edge(1, 2), edge(2, 3), edge(1, 4)]);
  const comparisons = [], references = [];
  const api = graph.mount(container, {network, accounts: nodes.slice(0, 3), focusId: '1', core,
    onCompare: id => comparisons.push(id), onReference: id => references.push(id), ...extra});
  const find = predicate => descendants(container).find(predicate);
  const node = id => find(item => item.getAttribute('data-node-id') === id);
  const button = starts => find(item => item.tagName === 'BUTTON' && item.textContent.startsWith(starts));
  const main = () => find(item => item.className === 'fng-main-name').textContent;
  return {api, container, nodes, network, observers, comparisons, references, find, node, button, main};
}

test('select, compare and expand leave the main account fixed; same-root update preserves expanded branches', () => {
  const f = fixture(); assert.equal(f.main(), '@player1'); assert.ok(f.node('2')); assert.equal(f.node('3'), undefined);
  f.node('2').click(); assert.equal(f.main(), '@player1');
  f.button('Compare with main').click(); assert.deepEqual(f.comparisons, ['2']); assert.equal(f.main(), '@player1');
  f.button('Expand saved').click(); assert.ok(f.node('3')); assert.equal(f.main(), '@player1');
  f.api.update({focusId: '1'}); assert.ok(f.node('3')); assert.equal(f.node('2').getAttribute('aria-pressed'), 'true');
  f.button('Collapse this branch').click(); assert.equal(f.node('3'), undefined);
  f.button('Use as main account').click(); assert.equal(f.main(), '@player2'); assert.deepEqual(f.references, ['2']);
  f.api.destroy();
});

test('a partial-only neighbor is ineligible, and selection has a keyboard alternative', () => {
  const f = fixture(); assert.equal(f.node('4'), undefined);
  assert.equal(f.find(item => item.tagName === 'INPUT'), undefined);
  f.node('2').dispatch('keydown', {key: 'Enter'});
  assert.equal(f.node('2').getAttribute('aria-pressed'), 'true'); assert.equal(f.main(), '@player1');
  const picker = f.find(item => item.tagName === 'SELECT'); picker.value = '2'; picker.dispatch('change');
  assert.equal(f.node('2').getAttribute('aria-pressed'), 'true');
  f.api.destroy();
});

test('node dragging is retained across same-root updates, while dragging the main account cannot move it', () => {
  const f = fixture(), svg = f.find(item => item.tagName === 'SVG');
  const originalMain = f.node('1').getAttribute('transform'), originalChild = f.node('2').getAttribute('transform');
  svg.dispatch('pointerdown', {pointerId: 1, clientX: 100, clientY: 100, target: f.node('2')});
  svg.dispatch('pointermove', {pointerId: 1, clientX: 150, clientY: 120});
  svg.dispatch('pointerup', {pointerId: 1, clientX: 150, clientY: 120});
  const dragged = f.node('2').getAttribute('transform'); assert.notEqual(dragged, originalChild);
  f.api.update({focusId: '1'}); assert.equal(f.node('2').getAttribute('transform'), dragged);
  svg.dispatch('pointerdown', {pointerId: 2, clientX: 100, clientY: 100, target: f.node('1')});
  svg.dispatch('pointermove', {pointerId: 2, clientX: 200, clientY: 300});
  svg.dispatch('pointerup', {pointerId: 2, clientX: 200, clientY: 300});
  assert.equal(f.node('1').getAttribute('transform'), originalMain);
  f.api.destroy();
});

test('touch pinch zooms the viewport and can continue panning after a finger lifts without moving nodes', () => {
  const f = fixture(), svg = f.find(item => item.tagName === 'SVG');
  const world = svg.children.find(item => item.tagName === 'G'), initial = world.getAttribute('transform');
  const mainPosition = f.node('1').getAttribute('transform');
  svg.dispatch('pointerdown', {pointerId: 1, clientX: 100, clientY: 100});
  svg.dispatch('pointerdown', {pointerId: 2, clientX: 200, clientY: 100});
  svg.dispatch('pointermove', {pointerId: 2, clientX: 300, clientY: 100});
  const pinched = world.getAttribute('transform'); assert.notEqual(pinched, initial);
  svg.dispatch('pointerup', {pointerId: 2, clientX: 300, clientY: 100});
  svg.dispatch('pointermove', {pointerId: 1, clientX: 120, clientY: 140});
  assert.notEqual(world.getAttribute('transform'), pinched);
  svg.dispatch('pointercancel', {pointerId: 1}); assert.equal(f.node('1').getAttribute('transform'), mainPosition);
  f.api.destroy();
});

test('ordinary wheel preserves page scrolling, Ctrl + wheel zooms, and Fit restores a bounded view', () => {
  const f = fixture(), svg = f.find(item => item.tagName === 'SVG');
  const world = svg.children.find(item => item.tagName === 'G'), initial = world.getAttribute('transform');
  assert.equal(svg.dispatch('wheel', {deltaY: 100}).defaultPrevented, undefined);
  assert.equal(world.getAttribute('transform'), initial);
  assert.equal(svg.dispatch('wheel', {ctrlKey: true, deltaY: -50, clientX: 100, clientY: 100}).defaultPrevented, true);
  assert.notEqual(world.getAttribute('transform'), initial);
  f.button('Fit').click(); assert.equal(world.getAttribute('transform'), initial);
  f.api.destroy();
});

test('inspector shows exact ID, honest coverage and source timestamps; untrusted links never become links', () => {
  const later = '2026-11-25T10:20:30.000Z';
  const nodes = [account(1), account(2, {username: '<img src=x>', friends: {status: 'partial', items: [{id: '1'}], fetched_at: CHECKED, failed_at: later, source_url: 'javascript:alert(1)'}, followers: {status: 'unavailable', checked_at: later}})];
  const source = edge(1, 2); source.evidence.push({source_url: 'javascript:alert(1)', observed_at: CHECKED, source_label: '<script>alert(1)</script>'});
  const f = fixture({network: makeNetwork(nodes, [source]), accounts: nodes});
  f.node('2').click();
  const inspector = f.find(item => item.tagName === 'ASIDE');
  assert.ok(inspector.textContent.includes('Roblox ID2'));
  assert.ok(inspector.textContent.includes('1 saved · partial'));
  assert.ok(inspector.textContent.includes('Followers: Unavailable at last check'));
  assert.ok(inspector.textContent.includes('Following: No inspection saved'));
  assert.ok(inspector.textContent.includes('Observed: '));
  assert.ok(inspector.textContent.includes('Later check unavailable: '));
  assert.ok(descendants(inspector).some(item => item.tagName === 'TIME' && item.title === later));
  assert.ok(inspector.textContent.includes('<img src=x>'));
  assert.equal(descendants(f.container).some(item => item.tagName === 'IMG' || item.tagName === 'SCRIPT'), false);
  assert.equal(descendants(f.container).some(item => item.href?.startsWith('javascript:')), false);
  assert.ok(descendants(inspector).some(item => item.tagName === 'TIME' && item.title === CHECKED));
  f.api.destroy();
});

test('update to a different main resets expansions, while destroy disconnects observation and event listeners', () => {
  const f = fixture(), svg = f.find(item => item.tagName === 'SVG');
  f.node('2').click(); f.button('Expand saved').click(); assert.ok(f.node('3'));
  f.api.update({focusId: '3'}); assert.equal(f.main(), '@player3'); assert.ok(f.node('2')); assert.equal(f.node('1'), undefined);
  assert.equal(f.node('3').getAttribute('aria-pressed'), 'true');
  f.api.destroy(); assert.equal(f.container.children.length, 0);
  assert.ok(f.observers.every(observer => observer.disconnected));
  assert.equal([...svg.listeners.values()].reduce((total, set) => total + set.size, 0), 0);
  f.api.update({focusId: '1'}); assert.equal(f.container.children.length, 0); f.api.destroy();
});

test('parallel friendship and reciprocal follows render three separate curves with correct arrow counts', () => {
  const f = fixture({network: makeNetwork([account(1), account(2)], [edge(1, 2), edge(1, 2, 'follow'), edge(2, 1, 'follow')])});
  const edges = descendants(f.container).filter(item => item.tagName === 'PATH' && item.className.includes('fng-edge'));
  assert.equal(edges.length, 3); assert.equal(new Set(edges.map(item => item.getAttribute('d'))).size, 3);
  assert.equal(edges.filter(item => item.getAttribute('marker-end')).length, 2);
  f.api.destroy();
});

test('expansion counts only eligible neighbors that are not already visible', () => {
  const f = fixture(); f.node('2').click();
  assert.equal(f.button('Expand saved').textContent, 'Expand saved neighbors (1)');
  f.button('Expand saved').click(); f.node('3').click();
  assert.equal(f.button('Expand saved').textContent, 'Expand saved neighbors (0)');
  assert.equal(f.button('Expand saved').disabled, true);
  f.api.destroy();
});

test('explained username patterns appear only as inspector clues and cannot introduce a branch', () => {
  const nodes = [account(1), account(2), account(3)];
  const calls = [];
  const f = fixture({accounts: nodes, network: makeNetwork(nodes, [edge(1, 2)]), usernamePatterns: {
    compare(a, b) { calls.push([a, b]); return {available: true, tier: 'strong', label: 'Strong name pattern', reasons: ['Same distinctive stem with different numeric suffixes.']}; }
  }});
  assert.equal(f.node('3'), undefined); f.node('2').click();
  const inspector = f.find(item => item.tagName === 'ASIDE');
  assert.ok(inspector.textContent.includes('USERNAME PATTERN WITH MAIN'));
  assert.ok(inspector.textContent.includes('Same distinctive stem with different numeric suffixes.'));
  assert.deepEqual(calls.at(-1), ['player1', 'player2']);
  assert.equal(f.node('3'), undefined); assert.equal(f.main(), '@player1');
  f.api.update({usernamePatterns: {compare() { return {available: true, tier: 'none', reasons: []}; }}});
  assert.ok(!inspector.textContent.includes('USERNAME PATTERN WITH MAIN'));
  f.api.destroy();
});

// Geometry regressions use independent segment samples rather than matching a
// fixed path string, so future routing improvements need not preserve coordinates.
const routeSegments = route => route.segments.slice(1).map((p,i)=>[route.segments[i],p]);
function intersectsSegment(a,b,c,d) {
  const orient=(p,q,r)=>(q.x-p.x)*(r.y-p.y)-(q.y-p.y)*(r.x-p.x);
  const box=(p,q,r)=>r.x>=Math.min(p.x,q.x)-1e-6&&r.x<=Math.max(p.x,q.x)+1e-6&&r.y>=Math.min(p.y,q.y)-1e-6&&r.y<=Math.max(p.y,q.y)+1e-6;
  const o1=orient(a,b,c),o2=orient(a,b,d),o3=orient(c,d,a),o4=orient(c,d,b);
  const zero=x=>Math.abs(x)<1e-6;
  return o1*o2<0&&o3*o4<0||zero(o1)&&box(a,b,c)||zero(o2)&&box(a,b,d)||zero(o3)&&box(c,d,a)||zero(o4)&&box(c,d,b);
}
function crossesCard(route,center) {
  const corners=[{x:center.x-112,y:center.y-36},{x:center.x+112,y:center.y-36},
    {x:center.x+112,y:center.y+36},{x:center.x-112,y:center.y+36}];
  const inside=p=>Math.abs(p.x-center.x)<112&&Math.abs(p.y-center.y)<36;
  return routeSegments(route).some(([a,b])=>inside(a)||inside(b)||corners.some((c,i)=>intersectsSegment(a,b,c,corners[(i+1)%4])));
}
function routeIntersections(routes) {
  const items=[...routes.values()];let count=0;
  for(let i=0;i<items.length;i++)for(let j=i+1;j<items.length;j++)
    if(routeSegments(items[i]).some(([a,b])=>routeSegments(items[j]).some(([c,d])=>intersectsSegment(a,b,c,d))))count++;
  return count;
}
function assertClearCards(routes,positions) {
  for(const [edge,route] of routes){
    assert.ok(route.path&&route.segments.length>=2);
    assert.ok(!route.segments.some(p=>!Number.isFinite(p.x)||!Number.isFinite(p.y)));
    for(const [id,center] of positions) assert.equal(crossesCard(route,center),false,`route ${edge.from}→${edge.to} touches account ${id}`);
  }
}

test('six-account reference fan keeps nested peer leaders outside the column without crossings', () => {
  const positions=new Map([['1',{x:0,y:0}],...Array.from({length:6},(_,i)=>[String(i+2),{x:430,y:(i-2.5)*112}])]);
  const parents=new Map(Array.from({length:6},(_,i)=>[String(i+2),'1']));
  const fan=Array.from({length:6},(_,i)=>edge(1,i+2));
  const short=edge(5,6),long=edge(3,6);
  const edges=[...fan,short,long],routes=graph.routeEdges(edges,positions,parents);
  assert.equal(routes.size,edges.length);
  assertClearCards(routes,positions);
  assert.equal(routeIntersections(routes),0,'neither the fan nor nested outside tracks intersect');
  assert.equal(new Set(fan.map(e=>routes.get(e).segments[0].y)).size,fan.length,'distinct main-account ports');
  assert.ok(Math.max(...routes.get(long).points.map(p=>p.x))>Math.max(...routes.get(short).points.map(p=>p.x)),'longer peer link goes outside shorter peer link');
  const reordered=graph.routeEdges([...edges].reverse(),positions,parents);
  for(const e of edges)assert.equal(reordered.get(e).path,routes.get(e).path,'input order does not change routing');
});

test('the router reroutes around an unrelated card dragged between connected accounts',()=>{
  const positions=new Map([['1',{x:0,y:0}],['2',{x:860,y:0}],['3',{x:430,y:0}],['4',{x:430,y:112}]]);
  const edges=[edge(1,2),edge(1,3),edge(2,4,'follow')],parents=new Map([['2','1'],['3','1'],['4','2']]);
  const routes=graph.routeEdges(edges,positions,parents);
  assertClearCards(routes,positions);
  assert.equal(routeIntersections(routes),0);
  assert.ok(routes.get(edges[0]).path.includes(' Q '),'blocked direct path takes a rounded detour');
  const moved=new Map(positions);moved.set('3',{x:430,y:300});
  const after=graph.routeEdges(edges,moved,parents);
  assertClearCards(after,moved);
  assert.notEqual(after.get(edges[0]).path,routes.get(edges[0]).path,'clearance recomputed after move');
});

test('parallel friend and reciprocal arrows in a column have separate ports and tracks',()=>{
  const positions=new Map([['2',{x:430,y:-112}],['3',{x:430,y:0}],['4',{x:430,y:112}]]);
  const edges=[edge(2,4),edge(2,4,'follow'),edge(4,2,'follow')];
  const routes=graph.routeEdges(edges,positions);
  assertClearCards(routes,positions);
  assert.equal(routeIntersections(routes),0);
  assert.equal(new Set(edges.map(e=>routes.get(e).path)).size,3);
  for(const e of edges){
    const route=routes.get(e),end=route.segments.at(-1),target=positions.get(e.to);
    assert.ok(Math.abs(end.y-target.y)<36&&end.x>target.x+112,'path terminates on its own destination');
  }
});

test('expanded mixed-category graph preserves every observed edge and does not route across cards',()=>{
  const nodes=[account(1),...Array.from({length:12},(_,i)=>account(i+2)),
    ...Array.from({length:6},(_,i)=>account(i+20,{ledger:false})),...Array.from({length:4},(_,i)=>account(i+30,{ledger:false}))];
  const edges=[...Array.from({length:6},(_,i)=>edge(1,i+2)),
    ...Array.from({length:6},(_,i)=>edge(i+2,i+8)),
    ...Array.from({length:3},(_,i)=>edge(1,i+20,'follow')),
    ...Array.from({length:3},(_,i)=>edge(i+23,1,'follow')),
    ...Array.from({length:4},(_,i)=>edge(1,i+30)),
    edge(2,5),edge(3,7),edge(8,13),edge(20,22,'follow'),edge(24,25),edge(30,33)];
  const model=build(nodes,edges,{quadrant:true,includeExternal:true,expandedIds:['2','3','4','5','6','7']});
  const positions=graph.layout(model),routes=graph.routeEdges(model.edges,positions,model.parents,{free:true});
  assert.equal(routes.size,model.edges.length);
  assertClearCards(routes,positions);
  assert.deepEqual(positions.get('1'),{x:0,y:0});
  const fitted=graph.fitTransform(positions,900,500,[...routes.values()].flatMap(r=>r.points));
  for(const r of routes.values())for(const p of r.points){
    assert.ok(p.x*fitted.scale+fitted.x>=0&&p.x*fitted.scale+fitted.x<=900);
    assert.ok(p.y*fitted.scale+fitted.y>=0&&p.y*fitted.scale+fitted.y<=500);
  }
});

// Regression: the 17-card, 54-link dense neighborhood observed in production
// on Dec 23. This is only geometry; category and direction still describe
// recorded relationships independently of where the router places the cards.
test('dense production-shaped neighborhood has far fewer crossing leaders without hiding an edge',()=>{
  const ids=["3510772801","1316700350","2769135100","3060545720","1844128408","4988814182","1529100107","1925600487","1055497705","463268900","1283844202","5148568761","909635","4656808630","4092667115","146089324","7122024487"];
  const pairs=[[1,3],[1,0],[2,9],[8,2],[6,2],[4,2],[7,2],[2,3],[2,0],[4,9],[8,4],[6,4],[4,7],[4,3],[4,0],[4,5],[4,11],[4,12,1],[4,15,1],[4,14,1],[4,13,1],[3,9],[8,3],[10,3],[6,3],[7,3],[3,0],[8,3,1],[3,12,1],[3,15,1],[0,9],[8,0],[10,0],[7,0],[0,5],[0,11],[16,0,1],[0,12,1],[0,15,1],[0,14,1],[0,13,1],[10,6],[6,7],[6,0],[6,5],[16,6,1],[6,12,1],[6,15,1],[6,14,1],[6,13,1],[7,5],[5,12,1],[5,14,1],[5,13,1]];
  const model={root:{id:ids[0]},focusId:ids[0],nodes:ids.map((id,i)=>({id,ledger:i<=6})),
    edges:pairs.map(([a,b,f])=>({from:ids[a],to:ids[b],kind:f?'follow':'friend'})),quadrant:true,
    parents:new Map(ids.slice(1).map(id=>[id,ids[0]])),depths:new Map(ids.map((id,i)=>[id,i?1:0])),
    lanes:new Map(ids.slice(1).map((id,i)=>[id,i<6?'right':i<11?'left':i<15?'up':'down']))};
  // Coordinates captured from the previous category-constrained layout.
  const oldCoords=[[0,0],[550,-280],[550,-56],[550,-168],[550,56],[550,280],[550,168],[-550,-224],[-550,-112],[-550,0],[-550,112],[-550,224],[-390,-440],[-130,-440],[130,-440],[390,-440],[0,440]];
  const previous=new Map(ids.map((id,i)=>[id,{x:oldCoords[i][0],y:oldCoords[i][1]}]));
  const baseline=routeIntersections(graph.routeEdges(model.edges,previous,model.parents));
  const positions=graph.layout(model),routes=graph.routeEdges(model.edges,positions,model.parents,{free:true});
  const crossings=routeIntersections(routes);
  assert.ok(crossings<baseline*.45,`expected >55% reduction in interacting pairs; got ${baseline} → ${crossings}`);
  assert.equal(routes.size,54);assert.equal(new Set([...routes.values()].map(r=>r.path)).size,54);
  assertClearCards(routes,positions);
  assert.deepEqual(positions.get(ids[0]),{x:0,y:0});
  assert.ok(model.nodes.slice(1,7).some(n=>positions.get(n.id).x<0)&&model.nodes.slice(1,7).some(n=>positions.get(n.id).x>0),'ledger cards can occupy both sides');
  assert.deepEqual(graph.layout(model),positions,'automatic placement is deterministic');
  const pinned=graph.layout(model,new Map([[ids[1],{x:900,y:700}]]));
  assert.deepEqual(pinned.get(ids[1]),{x:900,y:700});
  // The same production case as an investigation view: every direct
  // relationship remains visible, no peer mesh until selected.
  const focused=graph.focusedLayout(model);
  const direct=graph.displayedEdges(model,'direct',ids[0]);
  const fan=graph.routeEdges(direct,focused,model.parents);
  assert.equal(direct.length,16);assert.equal(routeIntersections(fan),0);
  assertClearCards(fan,focused);
  assert.equal(new Set([...fan.values()].map(r=>r.path)).size,16);
  const fit=graph.fitTransform(focused,1000,778,[...fan.values()].flatMap(r=>r.points));
  assert.ok(fit.scale>.9,'focused cards stay readable');
  assert.deepEqual(graph.displayedEdges(model,'all',ids[0]),model.edges);
  const selected=graph.displayedEdges(model,'direct',ids[4]);
  assert.ok(selected.length>direct.length&&selected.length<model.edges.length);
  assert.ok(model.edges.filter(e=>e.from===ids[4]||e.to===ids[4]).every(e=>selected.includes(e)));
  assert.deepEqual(graph.focusedLayout(model,focused),focused,'inspecting peers does not move cards');
});

test('Tidy retains expanded branches and Trace retains every relationship and arrow',()=>{
  const f=fixture({quadrant:true});f.node('2').click();f.button('Expand saved').click();
  assert.ok(f.node('3'));const edges=()=>descendants(f.container).filter(item=>item.tagName==='PATH'&&item.className.includes('fng-edge'));
  const before=edges().map(e=>e.getAttribute('data-edge-from')+':'+e.getAttribute('data-edge-to')).sort();
  f.button('Trace').click();assert.equal(f.button('Trace').getAttribute('aria-pressed'),'true');
  assert.deepEqual(edges().map(e=>e.getAttribute('data-edge-from')+':'+e.getAttribute('data-edge-to')).sort(),before);
  f.button('Tidy').click();assert.ok(f.node('3'));assert.equal(f.node('2').getAttribute('aria-pressed'),'true');
  assert.deepEqual(edges().map(e=>e.getAttribute('data-edge-from')+':'+e.getAttribute('data-edge-to')).sort(),before);
  f.api.destroy();
});


test('focused layout retains existing cards while expanding and respects manual positions',()=>{
  const nodes=[account(1),account(2),account(3),account(4),account(5),account(6)];
  const edges=[edge(1,2),edge(1,3),edge(2,4),edge(2,5,'follow'),edge(3,6)];
  const first=build(nodes,edges,{quadrant:true});
  const positions=graph.focusedLayout(first);
  const expanded=build(nodes,edges,{quadrant:true,expandedIds:['2','3']});
  const next=graph.focusedLayout(expanded,positions);
  for(const [id,p] of positions)assert.deepEqual(next.get(id),p);
  assert.equal(next.size,6);
  const visible=graph.displayedEdges(expanded,'direct','1');
  assert.equal(visible.length,5);
  assertClearCards(graph.routeEdges(visible,next,expanded.parents),next);
  const pinned=graph.focusedLayout(expanded,next,new Map([['2',{x:750,y:-250}]]));
  assert.deepEqual(pinned.get('2'),{x:750,y:-250});
});

test('shortest recorded chain preserves follow direction and both relationship types',()=>{
  const edges=[edge(2,1,'follow'),edge(2,3,'friend'),edge(3,2,'follow'),edge(3,4,'follow')];
  const model={nodes:[1,2,3,4,5].map(account),edges};
  const path=graph.relationshipPath(model,'1','4');
  assert.deepEqual(path.ids,['1','2','3','4']);
  assert.deepEqual(path.edges,edges);
  assert.equal(path.edges[0].from,'2');assert.equal(path.edges[0].to,'1');
  assert.deepEqual(graph.relationshipPath(model,'1','5'),{ids:[],edges:[]});
  assert.deepEqual(graph.relationshipPath(model,'1','1'),{ids:['1'],edges:[]});
  assert.deepEqual(graph.displayedEdges(model,'path','1',path),edges);
});

test('matrix carries every observed edge, mirrors friends and never invents reverse follows',()=>{
  const friend=edge(1,2),follow=edge(1,2,'follow'),reverse=edge(3,2,'follow');
  const model={nodes:[1,2,3].map(account),edges:[friend,follow,reverse]};
  const rows=graph.matrixRelations(model);
  assert.deepEqual(rows.get('1').get('2'),[friend,follow]);
  assert.deepEqual(rows.get('2').get('1'),[friend]);
  assert.deepEqual(rows.get('3').get('2'),[reverse]);
  assert.equal(rows.get('2').has('3'),false);
  assert.equal(rows.get('1').has('3'),false);
});

test('switching views preserves graph positions and all relationship evidence',()=>{
  const nodes=[1,2,3,4].map(account),network=makeNetwork(nodes,[edge(1,2),edge(1,3),edge(2,3,'follow'),edge(2,4)]);
  const f=fixture({quadrant:true,network,accounts:nodes});
  const paths=()=>descendants(f.container).filter(e=>e.tagName==='PATH'&&e.className.includes('fng-edge'));
  const status=()=>f.find(e=>e.className==='fng-view-status').textContent;
  const coordinates=()=>['1','2','3'].map(id=>f.node(id).getAttribute('transform'));
  const initial=coordinates();
  assert.equal(paths().length,2);assert.match(status(),/2 of 3/);
  f.button('All connections').click();assert.equal(paths().length,3);
  assert.equal(paths().filter(e=>e.getAttribute('marker-end')).length,1);
  assert.deepEqual(coordinates(),initial);
  f.button('Direct connections').click();f.node('2').click();
  assert.equal(paths().length,3);assert.deepEqual(coordinates(),initial);
  f.button('Relationship paths').click();assert.equal(paths().length,1);
  const from=f.find(e=>e.getAttribute('aria-label')==='Path from');
  const to=f.find(e=>e.getAttribute('aria-label')==='Path to');
  from.value='3';from.dispatch('change');to.value='2';to.dispatch('change');
  assert.equal(paths().length,1);assert.equal(paths()[0].getAttribute('data-edge-from'),'2');
  assert.equal(paths()[0].getAttribute('data-edge-to'),'3');
  f.button('Matrix').click();
  assert.equal(descendants(f.container).filter(e=>e.tagName==='BUTTON'&&e.className.includes('fng-matrix-link')).length,5);
  const cell=f.find(e=>e.tagName==='BUTTON'&&e.getAttribute('aria-label')?.includes('follows'));
  cell.click();
  assert.equal(f.find(e=>e.className==='fng-matrix-detail').hidden,false);
  assert.match(f.find(e=>e.className==='fng-matrix-detail').textContent,/Saved sources/);
  const traces=role=>descendants(f.container).filter(e=>e.getAttribute('data-trace')===role);
  assert.equal(traces('name').length,2);
  assert.equal(traces('turn')[0],cell.parentNode);
  assert.equal(traces('across').length+traces('up').length,3);
  const next=f.find(e=>e.className.includes('fng-matrix-link')&&e!==cell);
  next.click();
  assert.equal(cell.getAttribute('aria-pressed'),'false');
  assert.equal(next.getAttribute('aria-pressed'),'true');
  assert.deepEqual(traces('turn'),[next.parentNode]);
  f.find(e=>e.className.includes('fng-matrix-rowname')).click();
  assert.equal(descendants(f.container).filter(e=>e.getAttribute('data-trace')).length,0);
  f.button('All connections').click();assert.equal(paths().length,3);
  assert.deepEqual(coordinates(),initial);
  f.api.destroy();
});

test('persistent matrix traces node and line selections independently of graph filtering',()=>{
  const nodes=[1,2,3].map(account);
  const network=makeNetwork(nodes,[edge(1,2),edge(1,3,'follow'),edge(2,3,'follow')]);
  const f=fixture({quadrant:true,network,accounts:nodes});
  const svg=f.find(e=>e.tagName==='SVG'), matrix=f.find(e=>e.className==='fng-matrix-wrap');
  const cells=()=>descendants(matrix).filter(e=>e.className.includes('fng-matrix-link'));
  const pressed=()=>cells().filter(e=>e.getAttribute('aria-pressed')==='true');
  const labels=()=>descendants(matrix).filter(e=>e.getAttribute('data-trace')==='name').map(e=>e.textContent);
  assert.equal(matrix.hidden,false);
  assert.equal(cells().length,4);
  f.node('2').click();
  assert.deepEqual(labels(),['@'+nodes[0].username,'@'+nodes[1].username]);
  const before=pressed()[0];
  f.button('All connections').click();
  assert.equal(pressed()[0],before);
  assert.equal(matrix.hidden,false);
  const target=f.find(e=>e.getAttribute('data-edge-from')==='2'&&e.getAttribute('data-edge-to')==='3');
  const point={pointerId:1,clientX:40,clientY:40,target};
  svg.dispatch('pointerdown',point);
  svg.dispatch('pointermove',{...point,clientX:100});
  svg.dispatch('pointerup',point);
  assert.equal(pressed()[0],before);
  svg.dispatch('pointerdown',point);
  svg.dispatch('pointerup',point);
  assert.deepEqual(labels(),['@'+nodes[2].username,'@'+nodes[1].username]);
  f.button('Direct connections').click();
  assert.equal(cells().length,4);
  assert.equal(pressed().length,1);
  f.node('3').dispatch('keydown',{key:'Enter'});
  assert.deepEqual(labels(),['@'+nodes[2].username,'@'+nodes[0].username]);
  f.api.destroy();
});
