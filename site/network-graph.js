(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.FischNetworkGraph = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SVG_NS = "http://www.w3.org/2000/svg";
  const NODE_WIDTH = 224, NODE_HEIGHT = 72, MAX_NODES = 120;
  const DEFAULT_LANE_LIMITS = Object.freeze({up: 4, right: 6, down: 4, left: 5});
  const LANE_NAMES = Object.freeze({up: "Following", right: "Leaderboard", down: "Followers", left: "External leads"});
  let instanceCount = 0;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));
  const recordedAlias = node => Array.isArray(node?.aliases) ?
    node.aliases.find(value => typeof value === "string" && /^[A-Za-z0-9_]{1,20}$/.test(value)) : null;
  const name = node => node?.username ? `@${node.username}` :
    recordedAlias(node) ? `@${recordedAlias(node)} (previously observed)` :
    node?.display_name ? `${node.display_name} (display name)` :
    `ID ${node?.id || "unknown"}`;
  const rank = node => Number.isInteger(node?.latest_rank) && node.latest_rank > 0 ? node.latest_rank : null;

  // Eligibility filters nodes; it never creates a relationship between them.
  function eligibility(node, core) {
    const avatar = node?.avatar;
    const incomplete = avatar?.status === "partial";
    const unavailable = Boolean(avatar && !incomplete && avatar.status !== "ok");
    // A partial scan can prove a positive if every required ID was observed,
    // but missing IDs on an incomplete scan cannot establish a nonmatch.
    const review = core.reviewAvatar(incomplete ? {...avatar, status: "ok"} : avatar);
    const ledger = node?.ledger === true;
    const full = review.available && review.fullMatches.length > 0;
    const partial = review.available && !full && review.partialMatches.length > 0;
    return {eligible: Boolean(ledger || full), ledger,
      category: ledger ? "ledger" : full ? "full" : partial ? "partial" : review.available && !incomplete ? "none" : "unknown",
      review, incomplete, unavailable, matches: full ? review.fullMatches : partial ? review.partialMatches : [],
      label: ledger ? rank(node) ? `Leaderboard #${rank(node)}` : "Leaderboard history" :
        full ? `Full preset · ${review.fullMatches[0].name}` : partial ? `Partial preset · ${review.partialMatches[0].name}` :
          incomplete ? "Avatar scan incomplete" : review.available ? "No preset match" : unavailable ? "Avatar unavailable" : "Avatar unchecked"};
  }

  function compareNodes(a, b) {
    return Number(b.ledger === true) - Number(a.ledger === true) ||
      (rank(a) || Infinity) - (rank(b) || Infinity) ||
      name(a).localeCompare(name(b), "en", {sensitivity: "base"}) || a.id.localeCompare(b.id);
  }

  function neighborStats(id, model) {
    const neighbors = [...(model.adjacency.get(id) || [])];
    const result = {total: neighbors.length, eligible: 0, ledger: 0, full: 0, connector: 0, external: 0, partial: 0, unchecked: 0, noMatch: 0};
    for (const neighborId of neighbors) {
      const item = model.eligibility.get(neighborId);
      if (item.eligible) result.eligible++;
      if (item.category === "ledger") result.ledger++;
      else if (item.category === "full") result.full++;
      else if (item.category === "connector") result.connector++;
      else if (item.category === "external") result.external++;
      else if (item.category === "partial") result.partial++;
      else if (item.category === "unknown") result.unchecked++;
      else result.noMatch++;
    }
    return result;
  }

  /**
   * Build a rooted, bounded view from recorded friend/follow edges only.
   * Root's direct eligible neighbors are always open. Other branches open only
   * when their ID is in expandedIds. A collapsed subtree may remain reachable
   * through a different expanded branch, as real shared connections should.
   */
  function buildBranches({network, historicalEdges = [], avatarNodes = [], accounts = [], focusId, core, expandedIds = [], includeConnectors = false, includeExternal = false, quadrant = false, laneLimits = null, maxNodes = MAX_NODES}) {
    if (!core?.normalizeId || !core?.reviewAvatar) throw new TypeError("A FischNetworker core is required.");
    const nodesById = new Map();
    for (const node of network?.nodes?.values?.() || []) {
      const id = core.normalizeId(node?.id);
      if (id) nodesById.set(id, {...node, id});
    }
    for (const node of accounts) {
      const id = core.normalizeId(node?.id);
      if (id) nodesById.set(id, {...nodesById.get(id), ...node, id, cached: true});
    }
    // Explicit website captures are projected separately from the cached API
    // account record. The importer only projects a capture if it is not stale.
    for (const scan of Array.isArray(avatarNodes) ? avatarNodes : []) {
      const id = core.normalizeId(scan?.id);
      if (id && nodesById.has(id) && scan.avatar && scan.avatar_preset_review) {
        nodesById.set(id, {...nodesById.get(id), avatar: scan.avatar, avatar_preset_review: scan.avatar_preset_review});
      }
    }
    const eligibilityById = new Map([...nodesById].map(([id, node]) => [id, eligibility(node, core)]));
    const edgeMap = new Map(), adjacency = new Map();
    const connect = (a, b) => { if (!adjacency.has(a)) adjacency.set(a, new Set()); adjacency.get(a).add(b); };
    for (const edge of [...(network?.edges || []), ...(Array.isArray(historicalEdges) ? historicalEdges : [])]) {
      const from = core.normalizeId(edge?.from), to = core.normalizeId(edge?.to);
      // A bare pair or a similarity result is not an observed social edge.
      const evidence = Array.isArray(edge?.evidence) ? edge.evidence.filter(item => item && typeof item === "object") : [];
      if (!["friend", "follow"].includes(edge?.kind) || !from || !to || from === to ||
          !nodesById.has(from) || !nodesById.has(to) || !evidence.length) continue;
      const pair = edge.kind === "friend" ? [from, to].sort() : [from, to];
      const key = `${edge.kind}:${pair.join(":")}`;
      if (!edgeMap.has(key)) edgeMap.set(key, {...edge, from: pair[0], to: pair[1], key, evidence: [], laterChecks: []});
      const saved = edgeMap.get(key);
      saved.evidence.push(...evidence);
      if (Array.isArray(edge.laterChecks)) saved.laterChecks.push(...edge.laterChecks);
      connect(from, to); connect(to, from);
    }
    // An external node can be a useful observable bridge between leaderboard accounts,
    // independent of its username or avatar. Count DISTINCT leaderboard neighbors using
    // only source-backed social edges. Shared text/assets NEVER create graph edges.
    if (includeConnectors || includeExternal) for (const [nodeId, node] of nodesById) {
      const review = eligibilityById.get(nodeId);
      if (review.ledger || review.category === "full") continue;
      const ledgerNeighbors = [...(adjacency.get(nodeId) || [])].filter(otherId => nodesById.get(otherId)?.ledger === true);
      const connector = ledgerNeighbors.length >= 2;
      if (includeConnectors && connector) eligibilityById.set(nodeId, {
        ...review, eligible: true, category: "connector", ledgerConnections: ledgerNeighbors.length,
        label: `Shared external connector · ${ledgerNeighbors.length} ledger accounts`
      });
      else if (includeExternal) eligibilityById.set(nodeId, {
        ...review, eligible: true, category: "external", ledgerConnections: ledgerNeighbors.length,
        label: review.label + " · observed external account"
      });
    }
    const id = core.normalizeId(focusId), root = nodesById.get(id) || null;
    // Classify each directly observed connection ONCE for independent
    // disclosure limits. The internal lane keys are historical identifiers,
    // NOT placement directions. Every relation stays separately represented.
    // Priority: known ledger, external friendship, outgoing follow, incoming
    // follow. No username/avatar similarity
    // ever creates a relationship or direction.
    const lanes = new Map(), laneCounts = {up: 0, down: 0, left: 0, right: 0};
    const laneShown = {up: 0, down: 0, left: 0, right: 0};
    const related = new Map();
    for (const edge of edgeMap.values()) {
      if (edge.from !== id && edge.to !== id) continue;
      const other = edge.from === id ? edge.to : edge.from;
      if (!related.has(other)) related.set(other, {friend: false, following: false, follower: false});
      const state = related.get(other);
      if (edge.kind === "friend") state.friend = true;
      else if (edge.from === id) state.following = true;
      else state.follower = true;
    }
    for (const [other, relation] of related) {
      if (!eligibilityById.get(other)?.eligible) continue;
      const lane = nodesById.get(other)?.ledger ? "right" :
        relation.friend ? "left" : relation.following ? "up" : relation.follower ? "down" : "left";
      lanes.set(other, lane);
      laneCounts[lane]++;
    }
    const cap = name => laneLimits && Number.isFinite(laneLimits[name]) ?
      Math.max(0, Math.floor(laneLimits[name])) : Infinity;
    const priority = (a, b) => {
      const ca = eligibilityById.get(a.id), cb = eligibilityById.get(b.id);
      return Number(cb.category === "connector") - Number(ca.category === "connector") ||
        (cb.ledgerConnections || 0) - (ca.ledgerConnections || 0) || compareNodes(a, b);
    };
    const expanded = new Set([...expandedIds].map(core.normalizeId).filter(Boolean));
    if (id) expanded.add(id);
    const limit = Number.isFinite(maxNodes) ? clamp(Math.floor(maxNodes), 2, MAX_NODES) : MAX_NODES;
    const model = {focusId: id, root, nodesById, eligibility: eligibilityById, adjacency, expanded,
      nodes: [], edges: [], parents: new Map(), depths: new Map(), maxNodes: limit,
      lanes, laneCounts, laneShown, quadrant: Boolean(quadrant),
      omittedEligibleIds: [], hidden: {unchecked: 0, partial: 0, noMatch: 0}};
    if (!root) return model;
    const included = new Set([id]), queue = [id], omitted = new Set(), hidden = new Set();
    const directAllowed = new Set();
    for (const lane of ["right", "left", "up", "down"]) {
      const candidates = [...lanes].filter(([, side]) => side === lane)
        .map(([nodeId]) => nodesById.get(nodeId)).sort(priority);
      for (const person of candidates.slice(0, cap(lane))) directAllowed.add(person.id);
      for (const person of candidates.slice(cap(lane))) omitted.add(person.id);
    }
    model.depths.set(id, 0);
    for (let cursor = 0; cursor < queue.length; cursor++) {
      const ownerId = queue[cursor];
      if (!expanded.has(ownerId)) continue;
      const neighbors = [...(adjacency.get(ownerId) || [])].map(otherId => nodesById.get(otherId))
        .sort(ownerId === id ? (a, b) => {
          const order = {right: 0, left: 1, up: 2, down: 3};
          return (order[lanes.get(a.id)] ?? 4) - (order[lanes.get(b.id)] ?? 4) || priority(a, b);
        } : compareNodes);
      for (const node of neighbors) {
        if (!eligibilityById.get(node.id).eligible && node.id !== id) { hidden.add(node.id); continue; }
        if (lanes.has(node.id) && !directAllowed.has(node.id)) { omitted.add(node.id); continue; }
        if (included.has(node.id)) continue;
        if (included.size >= limit) { omitted.add(node.id); continue; }
        included.add(node.id); queue.push(node.id);
        if (ownerId === id) laneShown[lanes.get(node.id)]++;
        model.parents.set(node.id, ownerId); model.depths.set(node.id, model.depths.get(ownerId) + 1);
      }
    }
    model.nodes = queue.map(nodeId => nodesById.get(nodeId));
    model.edges = [...edgeMap.values()].filter(edge => included.has(edge.from) && included.has(edge.to)).map(edge => ({
      ...edge,
      crossLink: model.parents.get(edge.from) !== edge.to && model.parents.get(edge.to) !== edge.from,
      ...edgeObservation(edge, nodesById, core),
    }));
    model.omittedEligibleIds = [...omitted].filter(nodeId => !included.has(nodeId));
    for (const nodeId of hidden) {
      const category = eligibilityById.get(nodeId).category;
      model.hidden[category === "unknown" ? "unchecked" : category === "partial" ? "partial" : "noMatch"]++;
    }
    model.directStats = neighborStats(id, model);
    return model;
  }

  const observationTime = item => Date.parse(item?.observed_at || item?.fetched_at || item?.checked_at || "");

  function edgeObservation(edge, nodesById, core) {
    const {from, to, kind, evidence} = edge;
    const checks = kind === "friend" ? [[from, to, "friends"], [to, from, "friends"]] :
      [[from, to, "following"], [to, from, "followers"]];
    const times = evidence.map(observationTime).filter(Number.isFinite);
    const latest = times.length ? Math.max(...times) : null;
    const laterChecks = (edge.laterChecks || []).filter(check => latest !== null && observationTime(check) > latest &&
      checks.some(([ownerId, , kind]) => check.ownerId === ownerId && check.kind === kind));
    for (const [ownerId, neighborId, listKind] of checks) {
      const node = nodesById.get(ownerId), list = core.socialList(node, listKind);
      if (!list.complete || list.items.has(neighborId)) continue;
      const checked = observationTime(list.record);
      if (latest === null || !Number.isFinite(checked) || checked <= latest) continue;
      laterChecks.push({ownerId, kind: listKind, observed_at: new Date(checked).toISOString(),
        source_url: list.record.source_url, source_label: list.record.source_label || "Later complete Roblox list"});
    }
    const uniqueChecks = [...new Map(laterChecks.map(check => [
      [check.ownerId, check.kind, observationTime(check)].join(":"), check
    ])).values()];
    return {latest, laterChecks: uniqueChecks, status: uniqueChecks.length ? "historical" : latest === null ? "undated" : "latest-saved"};
  }

  function legacyLayout(model, manualPositions = new Map()) {
    const positions = new Map(), children = new Map();
    if (!model.root) return positions;
    if (model.quadrant) {
      // Stable 4-way radial rows, one lane per saved connection type. Unlike
      // tree-fit, no lane can form a 55-node column that collapses to 11% zoom.
      const buckets = new Map();
      for (const person of model.nodes) {
        if (person.id === model.focusId) continue;
        let first = person.id;
        while (model.parents.get(first) && model.parents.get(first) !== model.focusId) {
          first = model.parents.get(first);
        }
        const lane = model.lanes.get(first) || "left", depth = model.depths.get(person.id) || 1;
        const key = lane + ":" + depth;
        if (!buckets.has(key)) buckets.set(key, []);
        buckets.get(key).push(person.id);
      }
      // Keep the directional groups and visible-node priorities unchanged.
      // Within a group, prefer adjacent connected accounts so a peer link
      // crosses fewer intervening rows. Pairwise swaps are bounded and only
      // accepted when they reduce total transverse connector span.
      const bucketOf=new Map(), neighboring=new Map();
      for(const [key,ids] of buckets) for(const id of ids){bucketOf.set(id,key);neighboring.set(id,[]);}
      for(const edge of model.edges){
        const ka=bucketOf.get(edge.from),kb=bucketOf.get(edge.to);
        if(!ka||!kb||ka.split(":")[0]!==kb.split(":")[0])continue;
        neighboring.get(edge.from).push(edge.to);neighboring.get(edge.to).push(edge.from);
      }
      const orderIndex=new Map();
      function indexBucket(ids){ids.forEach((id,i)=>orderIndex.set(id,i-(ids.length-1)/2));}
      for(const ids of buckets.values())indexBucket(ids);
      const spanFor=id=>(neighboring.get(id)||[]).reduce((sum,other)=>sum+Math.abs(orderIndex.get(id)-orderIndex.get(other)),0);
      for(let sweep=0;sweep<4;sweep++){
        let changed=false;
        for(const ids of buckets.values()){
          if(ids.length>40)continue;
          for(let k=0;k<ids.length-1;k++){
            const i=sweep%2===0?k:ids.length-2-k,a=ids[i],b=ids[i+1];
            const prior=spanFor(a)+spanFor(b);
            [ids[i],ids[i+1]]=[b,a];indexBucket(ids);
            if(spanFor(a)+spanFor(b)+.001<prior)changed=true;
            else{[ids[i],ids[i+1]]=[a,b];indexBucket(ids);}
          }
        }
        if(!changed)break;
      }
      // Reserve separate extents for the vertical/horizontal groups, including
      // the number of currently expanded nodes. Avoid corners colliding when
      // e.g. "following" and "leaderboard" both have multiple cards.
      let horizontalHalfHeight = 0, verticalHalfWidth = 0;
      for (const [key, ids] of buckets) {
        const side = key.split(":")[0];
        if (side === "left" || side === "right")
          horizontalHalfHeight = Math.max(horizontalHalfHeight, (ids.length - 1) * 56);
        else verticalHalfWidth = Math.max(verticalHalfWidth, (ids.length - 1) * 130);
      }
      const xRadius = Math.max(430, verticalHalfWidth + 160);
      const yRadius = Math.max(440, horizontalHalfHeight + 160);
      positions.set(model.focusId, {x: 0, y: 0});
      for (const [key, ids] of buckets) {
        const [lane, depthText] = key.split(":"), depth = Number(depthText);
        ids.forEach((nodeId, index) => {
          const offset = index - (ids.length - 1) / 2;
          const position = lane === "right" ? {x: depth * xRadius, y: offset * 112} :
            lane === "left" ? {x: -depth * xRadius, y: offset * 112} :
            lane === "up" ? {x: offset * 260, y: -depth * yRadius} :
            {x: offset * 260, y: depth * yRadius};
          const manual = manualPositions.get(nodeId);
          if (Number.isFinite(manual?.x) && Number.isFinite(manual?.y)) {
            position.x = manual.x; position.y = manual.y;
          }
          positions.set(nodeId, position);
        });
      }
      return positions;
    }
    for (const node of model.nodes) children.set(node.id, []);
    for (const [child, parent] of model.parents) children.get(parent).push(child);
    let nextRow = 0;
    function place(id) {
      const branch = children.get(id);
      const ys = branch.map(place);
      const y = ys.length ? (ys[0] + ys[ys.length - 1]) / 2 : nextRow++ * 94;
      positions.set(id, {x: model.depths.get(id) * 306, y});
      return y;
    }
    const center = place(model.focusId);
    for (const [id, position] of positions) {
      position.y -= center;
      const manual = manualPositions.get(id);
      if (id !== model.focusId && Number.isFinite(manual?.x) && Number.isFinite(manual?.y)) {
        position.x = manual.x; position.y = manual.y;
      }
    }
    return positions;
  }

  // Placement and disclosure are independent: lane membership limits which
  // saved accounts are shown, not where their cards may be placed.
  // Optimize geometry over the entire induced graph, including peer links.
  function layout(model, manualPositions = new Map()) {
    if (!model.root || !model.quadrant) return legacyLayout(model, manualPositions);
    const ids=[model.focusId,...model.nodes.map(n=>n.id).filter(id=>id!==model.focusId)];
    if(ids.length===1)return new Map([[ids[0],{x:0,y:0}]]);
    const index=new Map(ids.map((id,i)=>[id,i]));
    const links=model.edges.map(e=>[index.get(e.from),index.get(e.to)]).filter(([a,b])=>a!==undefined&&b!==undefined);
    const n=ids.length,m=links.length,degree=Array(n).fill(0),adj=Array.from({length:n},()=>new Set());
    for(const [a,b] of links){degree[a]++;degree[b]++;adj[a].add(b);adj[b].add(a);}
    const pins=new Map([[0,{x:0,y:0}]]);
    for(const [id,p] of manualPositions)if(id!==ids[0]&&index.has(id)&&Number.isFinite(p.x)&&Number.isFinite(p.y))pins.set(index.get(id),{...p});
    const movable=ids.map((_,i)=>i).filter(i=>!pins.has(i));
    const pairList=[];
    // Bound memory and running time on very dense expanded views.
    const pairStride=Math.max(1,Math.ceil(m*(m-1)/2/22000));
    for(let i=0;i<m;i++)for(let j=i%pairStride;j<i;j+=pairStride){
      const [a,b]=links[i],[c,d]=links[j];
      if(a!==c&&a!==d&&b!==c&&b!==d)pairList.push([a,b,c,d]);
    }
    // Evaluate straight-line crossing potential, almost-collinear traffic,
    // card obstruction and total span. Crossings dominate distance; the
    // small length term breaks ties, avoiding needlessly long relationships.
    const rect=(p,q)=>Math.abs(p.x-q.x)<NODE_WIDTH+28&&Math.abs(p.y-q.y)<NODE_HEIGHT+28;
    function score(p) {
      let cost=0;
      for(let i=0;i<n;i++)for(let j=0;j<i;j++)if(rect(p[i],p[j]))cost+=1e6;
      for(const [a,b] of links) {
        const A=p[a],B=p[b],dx=B.x-A.x,dy=B.y-A.y,len=Math.hypot(dx,dy);
        cost+=len*.014;
        const minX=Math.min(A.x,B.x),maxX=Math.max(A.x,B.x),minY=Math.min(A.y,B.y),maxY=Math.max(A.y,B.y);
        for(let k=0;k<n;k++){
          if(k===a||k===b)continue;
          const C=p[k];
          if(C.x<minX-126||C.x>maxX+126||C.y<minY-50||C.y>maxY+50)continue;
          // Projection onto the segment in card-scaled coordinates.
          const ux=dx/126,uy=dy/50,vx=(C.x-A.x)/126,vy=(C.y-A.y)/50;
          const t=clamp((ux*vx+uy*vy)/(ux*ux+uy*uy||1),0,1);
          if(Math.abs(vx-t*ux)<1&&Math.abs(vy-t*uy)<1)cost+=85;
        }
      }
      for(const [a,b,c,d] of pairList){
        const A=p[a],B=p[b],C=p[c],D=p[d];
        if(Math.max(A.x,B.x)<Math.min(C.x,D.x)||Math.max(C.x,D.x)<Math.min(A.x,B.x)||
           Math.max(A.y,B.y)<Math.min(C.y,D.y)||Math.max(C.y,D.y)<Math.min(A.y,B.y))continue;
        const f=cross(A,B,C),g=cross(A,B,D),h=cross(C,D,A),k=cross(C,D,B);
        if(f*g<0&&h*k<0)cost+=150;
        else if(Math.abs(f)+Math.abs(g)<1)cost+=170;
      }
      return cost;
    }
    // The deterministic seed makes reopening the same network reproducible.
    let seed=0x51a3b9f1;for(const id of ids)for(const ch of id)seed=(Math.imul(seed,33)+ch.charCodeAt(0))>>>0;
    if(!seed)seed=0x51a3b9f1;
    const rand=()=>{seed^=seed<<13;seed^=seed>>>17;seed^=seed<<5;return (seed>>>0)/4294967296;};
    const applyPins=p=>{for(const [i,q] of pins)p[i]={...q};return p;};
    function packed(slots,order){
      const result=Array(n);result[0]={x:0,y:0};
      const occupied=[...pins.values()];
      for(const i of order){
        const slot=slots.find(q=>!occupied.some(p=>rect(p,q)));
        if(!slot)break;
        result[i]={...slot};occupied.push(slot);
      }
      for(const i of movable)if(!result[i]){
        let j=1,q;do{q={x:j++*300,y:120};}while(occupied.some(p=>rect(p,q)));
        result[i]=q;occupied.push(q);
      }
      return applyPins(result);
    }
    const order=[...movable].sort((a,b)=>degree[b]-degree[a]||a-b);
    const cols=Math.max(1,Math.ceil(Math.sqrt(n*1.12)/2)), rows=Math.max(1,Math.ceil(n/(2*cols+1)/2));
    const grid=[];
    for(let y=-rows-1;y<=rows+1;y++)for(let x=-cols;x<=cols;x++){
      if(!x&&!y)continue;
      // Stagger rows and columns to avoid stacks of exactly collinear leaders.
      grid.push({x:x*340+(y%2)*45,y:y*180+((x%2)*23)});
    }
    grid.sort((a,b)=>Math.hypot(a.x,a.y*1.2)-Math.hypot(b.x,b.y*1.2));
    const ellipse=[];
    // The perimeter is a useful alternative for star-like neighborhoods and
    // sparse peer links. Its dimensions grow with card size, never shrink it.
    let rx=Math.max(410,Math.ceil(n/4)*124),ry=Math.max(265,Math.ceil(n/4)*62);
    for(let i=0;i<n-1;i++){
      const angle=2*Math.PI*i/(n-1)-Math.PI/2;
      ellipse.push({x:Math.round(rx*Math.cos(angle)),y:Math.round(ry*Math.sin(angle))});
    }
    ellipse.push(...grid);
    const fan=[];
    const across=Math.ceil((n-1)/2);
    for(let i=0;i<n-1;i++){
      const side=n<=9?1:i<across?1:-1,count=side===1? (n<=9?n-1:across):n-1-across,j=side===1?i:i-across;
      fan.push({x:side*450,y:(j-(count-1)/2)*132});
    }
    fan.push(...grid);
    const old=legacyLayout(model,manualPositions),legacy=ids.map(id=>({...old.get(id)}));
    // For very large graphs, bound work; the placement still considers
    // topology and the router still preserves all visible edges.
    const starts=n<=38?[packed(grid,order),packed(ellipse,movable),packed(fan,movable)]:[packed(grid,order)];
    // Keep the unmodified fan as a candidate for small sparse stars. It
    // mirrors a clean, easily traceable tree when no peer constraints exist.
    const passes=n<=24&&m<=110?1250:n<=38&&m<=200?600:n<=70&&m<=260?160:0;
    const candidates=[legacy];
    if(n<=10)candidates.push(packed(fan,movable));
    for(const start of starts){
      let p=start,cost=score(p),best=cost,bestP=p.map(q=>({...q}));
      for(let i=0;i<passes&&movable.length>0;i++){
        const a=movable[Math.floor(rand()*movable.length)],b=movable[Math.floor(rand()*movable.length)];
        const A=p[a],B=p[b],swap=a!==b&&rand()<.68;
        if(swap){p[a]=B;p[b]=A;}
        else{
          const step= i<passes*.55?150:65;
          p[a]={x:Math.round(A.x+(rand()-.5)*step*2),y:Math.round(A.y+(rand()-.5)*step)};
          if(Math.abs(p[a].x)>rx*1.5+350||Math.abs(p[a].y)>ry*1.5+250||p.some((q,j)=>j!==a&&rect(p[a],q))){p[a]=A;continue;}
        }
        const next=score(p),temp=140*Math.pow(0.025,i/Math.max(1,passes-1));
        if(next<=cost||rand()<Math.exp((cost-next)/temp)){
          cost=next;if(cost<best){best=cost;bestP=p.map(q=>({...q}));}
        }else{p[a]=A;p[b]=B;}
      }
      candidates.push(bestP);
    }
    // Score final routed paths, not only ideal center-to-center lines. The
    // previous layout is a safety candidate; never choose a worse drawing
    // on the measured crossing/overlap objective for ordinary sized views.
    const ranked=candidates.map(p=>({p,score:score(p)})).sort((a,b)=>a.score-b.score);
    if(n>38||m>130)return new Map(ids.map((id,i)=>[id,ranked[0].p[i]]));
    let best=Infinity,chosen=ranked[0].p;
    for(const {p} of ranked){
      const positions=new Map(ids.map((id,i)=>[id,p[i]]));
      const routes=routeEdges(model.edges,positions,model.parents,{free:true});
      const quality=drawingScore(routes,positions);
      if(quality<best){best=quality;chosen=p;}
    }
    // Try a more compact version of the winning arrangement, but accept it
    // only if it remains crossing-safe and no cards collide. Pinned cards
    // must never move during automatic compaction.
    if(pins.size===1&&n>=8){
      const winner=chosen;
      for(const scale of [.9,.8]){
        const p=winner.map(q=>({x:Math.round(q.x*scale),y:Math.round(q.y*scale)}));
        if(p.some((q,i)=>p.some((r,j)=>i<j&&rect(q,r))))continue;
        const positions=new Map(ids.map((id,i)=>[id,p[i]]));
        const routes=routeEdges(model.edges,positions,model.parents,{free:true});
        const quality=drawingScore(routes,positions);
        if(quality<best){best=quality;chosen=p;}
      }
    }
    return new Map(ids.map((id,i)=>[id,chosen[i]]));
  }

  // Investigation-first placement: a rooted, double fan with vertically
  // aligned cards. Peer topology orders the initial fan; classification never
  // determines a side. Expanded branches grow outwards from their parent
  // without moving any of the existing cards.
  function focusedLayout(model, previous=new Map(), manual=new Map()) {
    if(!model.root)return new Map();
    const root=model.focusId, ids=model.nodes.map(n=>n.id), idSet=new Set(ids);
    const positions=new Map([[root,{x:0,y:0}]]), STEP_X=350, STEP_Y=96;
    const peers=new Map(ids.map(id=>[id,new Set()]));
    for(const e of model.edges){peers.get(e.from)?.add(e.to);peers.get(e.to)?.add(e.from);}
    const direct=ids.filter(id=>model.parents.get(id)===root);
    const affinity=(a,b)=>{
      const A=peers.get(a)||new Set(),B=peers.get(b)||new Set();
      let shared=0;for(const x of A)if(x!==root&&B.has(x))shared++;
      const union=new Set([...A,...B]);union.delete(root);
      return (A.has(b)?2:0)+shared/Math.max(1,union.size);
    };
    // Greedy topology ordering: nearby cards have a direct or common neighbor.
    // Deterministic ties use the stable model order, not random placement.
    function ordered(group){
      let rest=[...group],result=[];
      if(!rest.length)return result;
      rest.sort((a,b)=>(peers.get(b)?.size||0)-(peers.get(a)?.size||0)||ids.indexOf(a)-ids.indexOf(b));
      result.push(rest.shift());
      while(rest.length){
        let best=0;for(let i=1;i<rest.length;i++)if(affinity(result.at(-1),rest[i])>affinity(result.at(-1),rest[best]))best=i;
        result.push(rest.splice(best,1)[0]);
      }
      return result;
    }
    const orderedDirect=ordered(direct), fresh=!direct.some(id=>previous.has(id));
    const half=direct.length<=6?direct.length:Math.ceil(direct.length/2);
    const initial=new Map();
    for(const [side,group] of [[1,orderedDirect.slice(0,half)],[-1,orderedDirect.slice(half)]]){
      group.forEach((id,i)=>initial.set(id,{x:side*STEP_X,y:(i-(group.length-1)/2)*STEP_Y}));
    }
    const clear=(q)=>![...positions.values()].some(p=>Math.abs(q.x-p.x)<NODE_WIDTH+20&&Math.abs(q.y-p.y)<NODE_HEIGHT+16);
    const placeNear=(x,y)=>{
      for(let i=0;i<=ids.length;i++)for(const sign of i?[1,-1]:[1]){
        const q={x,y:y+sign*i*STEP_Y};if(clear(q))return q;
      }
      return {x,y:y+(ids.length+1)*STEP_Y};
    };
    for(const [id,p] of manual)if(id!==root&&idSet.has(id)&&Number.isFinite(p?.x)&&Number.isFinite(p?.y))positions.set(id,{...p});
    for(const [id,p] of previous)if(id!==root&&idSet.has(id)&&!positions.has(id)&&Number.isFinite(p?.x)&&Number.isFinite(p?.y))positions.set(id,{...p});
    if(fresh){
      for(const id of orderedDirect)if(!positions.has(id)){
        const p=initial.get(id);
        positions.set(id,clear(p)?p:placeNear(p.x,p.y));
      }
    } else {
      // Fill open slots or extend the shorter fan; never reflow old cards.
      for(const id of orderedDirect)if(!positions.has(id)){
        const left=placeNear(-STEP_X,0),right=placeNear(STEP_X,0);
        const sideScore=q=>Math.abs(q.y)*.02-[...positions].filter(([k,p])=>k!==root&&Math.sign(p.x)===Math.sign(q.x)&&peers.get(id)?.has(k)).length*2;
        positions.set(id,sideScore(left)<sideScore(right)?left:right);
      }
    }
    for(const id of ids){
      if(positions.has(id))continue;
      const p=positions.get(model.parents.get(id))||{x:0,y:0};
      const side=p.x<0?-1:1;
      // Reserve an entire outward column for expanded children; if another
      // branch already occupies its closest row, use the next free slot.
      positions.set(id,placeNear(p.x+side*STEP_X,p.y));
    }
    return positions;
  }

  // A shortest *connection* chain in the visible observed graph. Traversal
  // treats a follow as an adjacency, not a claim of reciprocal following;
  // every displayed edge retains its actual source, target and direction.
  function relationshipPath(model,from,to) {
    const nodes=new Set(model.nodes.map(n=>n.id));
    if(!nodes.has(from)||!nodes.has(to))return {ids:[],edges:[]};
    if(from===to)return {ids:[from],edges:[]};
    const neighbors=new Map([...nodes].map(id=>[id,new Set()]));
    for(const e of model.edges){neighbors.get(e.from)?.add(e.to);neighbors.get(e.to)?.add(e.from);}
    const queue=[from],parents=new Map([[from,null]]);
    for(let i=0;i<queue.length&&!parents.has(to);i++){
      const current=queue[i];
      for(const next of [...neighbors.get(current)].sort())if(!parents.has(next)){parents.set(next,current);queue.push(next);}
    }
    if(!parents.has(to))return {ids:[],edges:[]};
    const ids=[];for(let id=to;id!==null;id=parents.get(id))ids.unshift(id);
    const pairs=new Set(ids.slice(1).map((id,i)=>[ids[i],id].sort().join(":")));
    return {ids,edges:model.edges.filter(e=>pairs.has([e.from,e.to].sort().join(":")))};
  }

  function displayedEdges(model,mode,selectedId,path={edges:[]}) {
    if(mode==="path")return path.edges;
    if(mode!=="direct")return model.edges;
    return model.edges.filter(e=>model.parents.get(e.from)===e.to||model.parents.get(e.to)===e.from||e.from===selectedId||e.to===selectedId);
  }

  // Matrix cell: symmetric friendship, strictly row-to-column follows.
  // A cell can carry both; blank means no saved plotted observation.
  function matrixRelations(model) {
    const rows=new Map(model.nodes.map(n=>[n.id,new Map()]));
    const add=(a,b,e)=>{
      const row=rows.get(a);if(!row||!rows.has(b))return;
      if(!row.has(b))row.set(b,[]);row.get(b).push(e);
    };
    for(const e of model.edges){add(e.from,e.to,e);if(e.kind==="friend")add(e.to,e.from,e);}
    return rows;
  }

  function drawingScore(routes,positions) {
    const entries=[...routes],segments=entries.map(([,r])=>r.segments.slice(1).map((p,i)=>[r.segments[i],p]));
    let score=0;
    for(let i=0;i<entries.length;i++){
      const [edge,route]=entries[i],points=route.segments;
      score+=routeLength(points)*.07+route.points.length*5;
      const obstacles=[...positions.values()].map(p=>cardBounds(p));
      if(routeBlocked(points,obstacles))score+=1e7;
      for(let j=0;j<i;j++){
        let crossing=false,overlap=false;
        for(const [a,b] of segments[i])for(const [c,d] of segments[j]){
          const conflict=segmentConflict(a,b,c,d);
          if(conflict>=1450)overlap=true;
          else if(conflict>=1250)crossing=true;
        }
        score+=(crossing?1200:0)+(overlap?3200:0);
      }
    }
    return score;
  }

  // The route is a visual presentation of an existing edge, never new evidence.
  // Treat card rectangles as obstacles, allocate ports once per whole graph, and
  // reserve previously chosen segments so later leaders prefer clear space.
  const ROUTE_PAD = 10, PORT_GAP = 3, STUB = 13, TRACK = 17;
  const DIRECTIONS = {right:{x:1,y:0},left:{x:-1,y:0},down:{x:0,y:1},up:{x:0,y:-1}};
  const oppositeSide = {right:"left",left:"right",up:"down",down:"up"};
  const horizontalSide = side => side === "right" || side === "left";
  const edgeKey = edge => edge.kind + ":" + edge.from + ":" + edge.to;
  const pointPlus = (p, d, amount) => ({x:p.x+d.x*amount,y:p.y+d.y*amount});
  const samePoint = (a,b) => Math.abs(a.x-b.x)<.001 && Math.abs(a.y-b.y)<.001;
  const distance = (a,b) => Math.hypot(a.x-b.x,a.y-b.y);
  const cross = (a,b,c) => (b.x-a.x)*(c.y-a.y)-(b.y-a.y)*(c.x-a.x);
  const bounds = (a,b) => ({left:Math.min(a.x,b.x),right:Math.max(a.x,b.x),top:Math.min(a.y,b.y),bottom:Math.max(a.y,b.y)});
  const boxOverlaps = (a,b) => a.left<=b.right && a.right>=b.left && a.top<=b.bottom && a.bottom>=b.top;
  const cardBounds = (p,pad=0) => ({left:p.x-NODE_WIDTH/2-pad,right:p.x+NODE_WIDTH/2+pad,top:p.y-NODE_HEIGHT/2-pad,bottom:p.y+NODE_HEIGHT/2+pad});

  // Segment against rectangle, including diagonals from sampled smooth curves.
  function segmentHitsBox(a,b,rect) {
    if (!boxOverlaps(bounds(a,b),rect)) return false;
    let lo=0, hi=1;
    for (const [start,delta,min,max] of [[a.x,b.x-a.x,rect.left,rect.right],[a.y,b.y-a.y,rect.top,rect.bottom]]) {
      if (Math.abs(delta)<1e-8) { if (start<min || start>max) return false; continue; }
      const t1=(min-start)/delta,t2=(max-start)/delta;
      lo=Math.max(lo,Math.min(t1,t2));hi=Math.min(hi,Math.max(t1,t2));
      if (lo>hi) return false;
    }
    return true;
  }
  function simplify(points) {
    const out=[];
    for (const p of points) {
      if (out.length && samePoint(out.at(-1),p)) continue;
      if (out.length>=2) {
        const a=out.at(-2),b=out.at(-1);
        if (Math.abs(cross(a,b,p))<.001 && (b.x-a.x)*(p.x-b.x)+(b.y-a.y)*(p.y-b.y)>=0) out.pop();
      }
      out.push(p);
    }
    return out;
  }
  // Positive overlap is more disruptive than one honest unavoidable crossing.
  function segmentConflict(a,b,c,d) {
    if (!boxOverlaps(bounds(a,b),bounds(c,d))) return 0;
    const len=distance(a,b), other=distance(c,d);
    if (len<.001 || other<.001) return 0;
    const x1=cross(a,b,c)/len,x2=cross(a,b,d)/len,y1=cross(c,d,a)/other,y2=cross(c,d,b)/other;
    if (Math.abs(x1)<1 && Math.abs(x2)<1) {
      const axis=Math.abs(a.x-b.x)>=Math.abs(a.y-b.y)?"x":"y";
      const overlap=Math.min(Math.max(a[axis],b[axis]),Math.max(c[axis],d[axis]))-
        Math.max(Math.min(a[axis],b[axis]),Math.min(c[axis],d[axis]));
      if (overlap>.5) return 1450+overlap*24;
    }
    if (x1*x2<=0 && y1*y2<=0) {
      if ([a,b].some(p=>[c,d].some(q=>samePoint(p,q)))) return 90;
      return 1250;
    }
    return 0;
  }
  function segmentIndex() {
    const buckets=new Map(), cell=100;
    function keys(a,b) {
      const rect=bounds(a,b), result=[];
      for(let x=Math.floor(rect.left/cell);x<=Math.floor(rect.right/cell);x++)
        for(let y=Math.floor(rect.top/cell);y<=Math.floor(rect.bottom/cell);y++) result.push(x+":"+y);
      return result;
    }
    return {
      add(points) {
        for(let i=1;i<points.length;i++) {
          const seg={a:points[i-1],b:points[i]};
          for(const key of keys(seg.a,seg.b)) {if(!buckets.has(key))buckets.set(key,[]);buckets.get(key).push(seg);}
        }
      },
      penalty(a,b) {
        const seen=new Set();let score=0;
        for(const key of keys(a,b)) for(const seg of buckets.get(key)||[]) {
          if(seen.has(seg))continue;seen.add(seg);
          score+=segmentConflict(a,b,seg.a,seg.b);
        }
        return score;
      }
    };
  }
  function endpointSides(edge,positions,parents,free=false) {
    const a=positions.get(edge.from),b=positions.get(edge.to),dx=b.x-a.x,dy=b.y-a.y;
    const tree=parents.get(edge.to)===edge.from || parents.get(edge.from)===edge.to;
    if(free&&Math.abs(dx)>35&&Math.abs(dy)>25) {
      // Approach the nearest exposed face along the actual geometric ray,
      // regardless of account category or follow direction.
      const side=Math.abs(dx)/NODE_WIDTH>=Math.abs(dy)/NODE_HEIGHT?
        (dx>=0?"right":"left"):(dy>=0?"down":"up");
      return [side,oppositeSide[side]];
    }
    // Cross-links between cards in one column/row belong on its outside,
    // not in the same fan of lines arriving from the main account.
    if(!tree && Math.abs(dx)<NODE_WIDTH/2 && Math.abs(dy)>=NODE_HEIGHT) {
      const side=(a.x+b.x)/2<0?"left":"right";return [side,side];
    }
    if(!tree && Math.abs(dy)<NODE_HEIGHT/2 && Math.abs(dx)>=NODE_WIDTH) {
      const side=(a.y+b.y)/2<0?"up":"down";return [side,side];
    }
    const side=Math.abs(dx)>=NODE_WIDTH+PORT_GAP*2 && Math.abs(dx)>=Math.abs(dy)*.7 ?
      (dx>=0?"right":"left") : Math.abs(dy)>=NODE_HEIGHT+PORT_GAP*2 ?
      (dy>=0?"down":"up") : (Math.abs(dx)/NODE_WIDTH>=Math.abs(dy)/NODE_HEIGHT?(dx>=0?"right":"left"):(dy>=0?"down":"up"));
    return [side,oppositeSide[side]];
  }
  function allocatePorts(edges,positions,parents,free=false) {
    const groups=new Map(), ends=new Map();
    for(const edge of edges) {
      const sides=endpointSides(edge,positions,parents,free), pair=[];
      for(const [i,id] of [edge.from,edge.to].entries()) {
        const side=sides[i], other=positions.get(i===0?edge.to:edge.from), axis=horizontalSide(side)?"y":"x";
        const center=positions.get(id),normal=horizontalSide(side)?"x":"y";
        const projected=free&&sides[0]!==sides[1]?center[axis]+(other[axis]-center[axis])/Math.max(1,Math.abs(other[normal]-center[normal]))*100:other[axis];
        const entry={edge,id,side,projected,i,outer:sides[0]===sides[1]};
        const key=id+":"+side;
        if(!groups.has(key))groups.set(key,[]);
        groups.get(key).push(entry);pair.push(entry);
      }
      ends.set(edge,pair);
    }
    for(const entries of groups.values()) {
      // Same ordering on opposite card faces keeps parallel friendships and
      // reciprocal follows from crossing before they reach the open space.
      const side=entries[0].side, axis=horizontalSide(side)?"y":"x", center=positions.get(entries[0].id);
      entries.sort((a,b)=>{
        const sameA=Math.sign(a.projected-center[axis]),sameB=Math.sign(b.projected-center[axis]);
        const group=sameA-sameB||Number(a.outer)-Number(b.outer);
        if(group)return group;
        if(a.outer&&b.outer) {
          // On a shared outside face, shorter/inner loops attach nearest
          // the direction of travel, longer/outer loops attach farther away.
          // This reverses nesting at the two ends and prevents a T-junction.
          return b.projected-a.projected ||
            (sameA>0?-1:1)*edgeKey(a.edge).localeCompare(edgeKey(b.edge));
        }
        return a.projected-b.projected || edgeKey(a.edge).localeCompare(edgeKey(b.edge));
      });
      const capacity=(horizontalSide(side)?NODE_HEIGHT:NODE_WIDTH)/2-10;
      const spacing=entries.length>1?Math.min(12,2*capacity/(entries.length-1)):0;
      entries.forEach((entry,index)=>{
        const dir=DIRECTIONS[side], radius=(horizontalSide(side)?NODE_WIDTH:NODE_HEIGHT)/2+PORT_GAP;
        let offset=(index-(entries.length-1)/2)*spacing;
        if(entries.length===1 && entry.edge.kind==="follow") {
          const p=positions.get(entry.edge.from),q=positions.get(entry.edge.to);
          offset=(horizontalSide(side)?Math.sign(q.y-p.y):Math.sign(q.x-p.x))*7 || (entry.i===0?6:-6);
          if(entry.i===1)offset=-offset;
        }
        entry.point=pointPlus(center,dir,radius);
        entry.point[axis]+=offset;
        entry.stub=pointPlus(entry.point,dir,STUB);
      });
    }
    return ends;
  }
  function validPolyline(points) {
    const p=simplify(points);
    for(let i=1;i<p.length-1;i++){
      const a=p[i-1],b=p[i],c=p[i+1];
      if(Math.abs(cross(a,b,c))<.001&&(b.x-a.x)*(c.x-b.x)+(b.y-a.y)*(c.y-b.y)<0)return false;
    }
    for(let i=1;i<p.length;i++) for(let j=i+2;j<p.length;j++)
      if(segmentConflict(p[i-1],p[i],p[j-1],p[j])>0)return false;
    return true;
  }
  function roundedRoute(points) {
    const p=simplify(points);
    if(p.length<2)return {path:"",points:p,segments:p};
    let path="M "+p[0].x+" "+p[0].y;
    const samples=[p[0]];
    for(let i=1;i<p.length-1;i++) {
      const a=p[i-1],b=p[i],c=p[i+1],r=Math.min(8,distance(a,b)/2,distance(b,c)/2);
      if(r<.01){path+=" L "+b.x+" "+b.y;samples.push(b);continue;}
      const from={x:b.x+(a.x-b.x)*r/distance(a,b),y:b.y+(a.y-b.y)*r/distance(a,b)};
      const to={x:b.x+(c.x-b.x)*r/distance(b,c),y:b.y+(c.y-b.y)*r/distance(b,c)};
      path+=" L "+from.x+" "+from.y+" Q "+b.x+" "+b.y+" "+to.x+" "+to.y;
      samples.push(from);
      for(let j=1;j<=4;j++){const t=j/4,u=1-t;samples.push({x:u*u*from.x+2*u*t*b.x+t*t*to.x,y:u*u*from.y+2*u*t*b.y+t*t*to.y});}
    }
    path+=" L "+p.at(-1).x+" "+p.at(-1).y;samples.push(p.at(-1));
    return {path,points:p,segments:samples};
  }
  function smoothRoute(a,b) {
    if(oppositeSide[a.side]!==b.side)return null;
    const da=DIRECTIONS[a.side],db=DIRECTIONS[b.side],delta={x:b.point.x-a.point.x,y:b.point.y-a.point.y};
    const forward=delta.x*da.x+delta.y*da.y;
    if(forward<STUB*2)return null;
    const reach=Math.max(STUB,forward*.48);
    const p=a.point,q=b.point,c1=pointPlus(p,da,reach),c2=pointPlus(q,db,reach);
    const samples=[p];
    for(let i=1;i<=20;i++){
      const t=i/20,u=1-t;samples.push({x:u*u*u*p.x+3*u*u*t*c1.x+3*u*t*t*c2.x+t*t*t*q.x,y:u*u*u*p.y+3*u*u*t*c1.y+3*u*t*t*c2.y+t*t*t*q.y});
    }
    return {path:`M ${p.x} ${p.y} C ${c1.x} ${c1.y} ${c2.x} ${c2.y} ${q.x} ${q.y}`,points:[p,c1,c2,q],segments:samples};
  }
  function routeLength(points) {let sum=0;for(let i=1;i<points.length;i++)sum+=distance(points[i-1],points[i]);return sum;}
  function routeBlocked(points,obstacles) {
    for(let i=1;i<points.length;i++) for(const box of obstacles)
      if(segmentHitsBox(points[i-1],points[i],box))return true;
    return false;
  }
  // A bounded rectilinear visibility-grid search is a fallback for manually
  // rearranged cards or complicated expanded branches. Ordinary fans use
  // the cheaper direct candidate set. Grid boundaries clear every card.
  function mazeRoute(a,b,obstacles,traffic) {
    const xs=[a.stub.x,b.stub.x],ys=[a.stub.y,b.stub.y];
    for(const box of obstacles){xs.push(box.left-2,box.right+2);ys.push(box.top-2,box.bottom+2);}
    const unique=values=>[...new Set(values)].sort((x,y)=>x-y);
    const X=unique(xs),Y=unique(ys),nx=X.length,ny=Y.length;
    const startX=X.indexOf(a.stub.x),startY=Y.indexOf(a.stub.y),endX=X.indexOf(b.stub.x),endY=Y.indexOf(b.stub.y);
    const id=(x,y,axis)=>(y*nx+x)*3+axis, h=(x,y)=>Math.abs(X[x]-X[endX])+Math.abs(Y[y]-Y[endY]);
    const heap=[];
    function push(item){let i=heap.length;heap.push(item);while(i>0){const p=(i-1)>>1;if(heap[p].f<=item.f)break;heap[i]=heap[p];i=p;}heap[i]=item;}
    function pop(){const first=heap[0],last=heap.pop();if(heap.length){let i=0;while(i*2+1<heap.length){let j=i*2+1;if(j+1<heap.length&&heap[j+1].f<heap[j].f)j++;if(heap[j].f>=last.f)break;heap[i]=heap[j];i=j;}heap[i]=last;}return first;}
    const dist=new Map(),previous=new Map(),start=id(startX,startY,0);dist.set(start,0);push({x:startX,y:startY,axis:0,key:start,g:0,f:h(startX,startY)});
    let found=null,visits=0;
    while(heap.length&&visits++<9000) {
      const curr=pop();if(curr.g!==dist.get(curr.key))continue;
      if(curr.x===endX&&curr.y===endY){found=curr.key;break;}
      const p={x:X[curr.x],y:Y[curr.y]};
      for(const [dx,dy,axis] of [[1,0,1],[-1,0,1],[0,1,2],[0,-1,2]]) {
        const x=curr.x+dx,y=curr.y+dy;
        if(x<0||x>=nx||y<0||y>=ny)continue;
        const q={x:X[x],y:Y[y]};
        // Prevent reversing into the card at either end.
        if(curr.key===start&&dx*DIRECTIONS[a.side].x+dy*DIRECTIONS[a.side].y<0)continue;
        if(x===endX&&y===endY&&dx*DIRECTIONS[b.side].x+dy*DIRECTIONS[b.side].y>0)continue;
        if(obstacles.some(box=>segmentHitsBox(p,q,box)))continue;
        const key=id(x,y,axis),g=curr.g+distance(p,q)+(curr.axis&&curr.axis!==axis?35:0)+traffic.penalty(p,q);
        if(g>=(dist.get(key)??Infinity))continue;
        dist.set(key,g);previous.set(key,curr.key);push({x,y,axis,key,g,f:g+h(x,y)});
      }
    }
    if(found===null)return null;
    const points=[];
    for(let key=found;key!==undefined;key=previous.get(key)){
      const tile=Math.floor(key/3);points.push({x:X[tile%nx],y:Y[Math.floor(tile/nx)]});
    }
    const polyline=[a.point,...points.reverse(),b.point];
    return validPolyline(polyline)?roundedRoute(polyline):null;
  }
  function routeEdges(edges,positions,parents=new Map(),{preview=false,free=false}={}) {
    const drawable=edges.filter(edge=>positions.has(edge.from)&&positions.has(edge.to)&&edge.from!==edge.to);
    const ports=allocatePorts(drawable,positions,parents,free),traffic=segmentIndex(),result=new Map();
    const tree=edge=>parents.get(edge.from)===edge.to||parents.get(edge.to)===edge.from;
    const span=edge=>distance(positions.get(edge.from),positions.get(edge.to));
    const order=[...drawable].sort((a,b)=>Number(tree(b))-Number(tree(a))||
      span(a)-span(b)||edgeKey(a).localeCompare(edgeKey(b)));
    const dense=drawable.length>(free?130:240)||preview;
    for(const edge of order) {
      const [a,b]=ports.get(edge);
      const obstacles=[...positions].map(([id,p])=>cardBounds(p,id===edge.from||id===edge.to?0:ROUTE_PAD));
      const s=a.stub,t=b.stub,da=DIRECTIONS[a.side],db=DIRECTIONS[b.side];
      const routeCandidates=[];
      let chosen=null,best=Infinity;
      function consider(route,extra=0) {
        if(!route||route.segments.length<2)return;
        if(routeBlocked(route.segments,obstacles))return;
        const length=routeLength(route.segments);
        let cost=length+extra;
        if(free)cost+=Math.max(0,length-distance(a.point,b.point)*1.35)*3;
        for(let i=1;i<route.segments.length&&cost<best;i++)cost+=traffic.penalty(route.segments[i-1],route.segments[i]);
        if(cost<best){best=cost;chosen=route;}
      }
      const smooth=smoothRoute(a,b);
      consider(smooth,tree(edge)?0:15);
      if(free&&a.side!==b.side){
        // Mostly straight geometry is easier to trace than a staircase.
        // Use small outward stubs so arrows still terminate at their own cards.
        const diagonal=points=>{
          const p=simplify([a.point,s,...points,t,b.point]);
          if(p.length>=2&&validPolyline(p))consider(roundedRoute(p),Math.max(0,p.length-2)*9);
        };
        diagonal([]);
        if(!chosen||best>distance(a.point,b.point)+900){
          const mid={x:(s.x+t.x)/2,y:(s.y+t.y)/2},len=distance(s,t)||1,normal={x:(t.y-s.y)/len,y:(s.x-t.x)/len};
          for(const offset of [22,-22,45,-45,85,-85,140,-140]){
            diagonal([pointPlus(mid,normal,offset)]);
          }
          // A clear path past a card corner is preferable to multiple
          // right-angle detours running down the same congested corridor.
          const box=bounds(s,t);
          for(const obstacle of obstacles){
            if(!boxOverlaps(box,obstacle)||!segmentHitsBox(s,t,obstacle))continue;
            for(const x of [obstacle.left-14,obstacle.right+14])for(const y of [obstacle.top-14,obstacle.bottom+14])diagonal([{x,y}]);
          }
        }
      }
      // A clear monotonic fan is already optimal enough. In dense views this
      // shortcut is important for keeping drag/expand work proportional.
      const straightEnough=chosen&&best<distance(a.point,b.point)*1.22+35;
      if(!straightEnough || a.side===b.side) {
        const candidate=points=>{
          const p=simplify([a.point,s,...points,t,b.point]);
          // Never double back into an attachment point: an arrow must have
          // a clear, outward-directed beginning and inward-directed end.
          if(p.length<2||!validPolyline(p))return;
          routeCandidates.push(roundedRoute(p));
        };
        // For an outside column/row, use several distinct tracks, scored
        // against all earlier route segments. Nested spans can reuse a track
        // only if their segments do not conflict.
        if(a.side===b.side) {
          const axis=horizontalSide(a.side)?"x":"y",along=axis==="x"?"y":"x",direction=da[axis];
          const kindOffset=drawable.length!==1||edge.kind==="friend"?0:(edge.from<edge.to?1:2);
          const base=direction>0?Math.max(s[axis],t[axis]):Math.min(s[axis],t[axis]);
          const count=dense?6:Math.min(24,Math.max(9,Math.ceil(drawable.length/2)));
          for(let i=0;i<count;i++){
            const track=base+direction*(12+(kindOffset+i)*TRACK);
            const p={...s,[axis]:track},q={...t,[axis]:track};
            if(Math.abs(p[along]-q[along])>.1)candidate([p,q]);
          }
        } else {
          candidate([{x:s.x,y:t.y}]);candidate([{x:t.x,y:s.y}]);
          const centreX=(s.x+t.x)/2,centreY=(s.y+t.y)/2;
          const xOptions=[centreX,s.x+da.x*TRACK,t.x+db.x*TRACK];
          const yOptions=[centreY,s.y+da.y*TRACK,t.y+db.y*TRACK];
          const minX=Math.min(s.x,t.x),maxX=Math.max(s.x,t.x),minY=Math.min(s.y,t.y),maxY=Math.max(s.y,t.y);
          for(let i=1;i<=3;i++){xOptions.push(minX-i*TRACK,maxX+i*TRACK);yOptions.push(minY-i*TRACK,maxY+i*TRACK);}
          if(!dense){
            // Nearby card boundaries give the router meaningful detours
            // without exploring every grid intersection for ordinary links.
            const nearby=obstacles.filter(box=>boxOverlaps(box,{left:minX-40,right:maxX+40,top:minY-40,bottom:maxY+40}));
            xOptions.push(...nearby.flatMap(box=>[box.left-3,box.right+3]).sort((x,y)=>Math.abs(x-centreX)-Math.abs(y-centreX)).slice(0,8));
            yOptions.push(...nearby.flatMap(box=>[box.top-3,box.bottom+3]).sort((x,y)=>Math.abs(x-centreY)-Math.abs(y-centreY)).slice(0,8));
          }
          for(const x of new Set(xOptions))candidate([{x,y:s.y},{x,y:t.y}]);
          for(const y of new Set(yOptions))candidate([{x:s.x,y},{x:t.x,y}]);
        }
        for(const candidate of routeCandidates)consider(candidate,Math.max(0,candidate.points.length-2)*22+(tree(edge)?12:0));
      }
      if(!preview&&(!chosen||(!dense&&best>span(edge)+1400)))
        consider(mazeRoute(a,b,[...positions.values()].map(p=>cardBounds(p,ROUTE_PAD)),traffic),120);
      // Overlapping manually dragged cards can make a clear route impossible.
      // Do not drop evidence; retain a visible best-effort connector.
      if(!chosen)chosen=smooth||roundedRoute([a.point,s,{x:t.x,y:s.y},t,b.point]);
      result.set(edge,chosen);traffic.add(chosen.segments);
    }
    return result;
  }

  function edgeGeometry(edge,positions,parents=new Map()) {
    return routeEdges([edge],positions,parents).get(edge)||{path:"",points:[],segments:[]};
  }

  function fitTransform(positions, width, height, routePoints = []) {
    if (!positions.size) return {x: width / 2, y: height / 2, scale: 1};
    const xs = [...positions.values()].map(point => point.x), ys = [...positions.values()].map(point => point.y);
    const edgeXs = routePoints.map(point => point.x), edgeYs = routePoints.map(point => point.y);
    const left = Math.min(...xs.map(x => x - NODE_WIDTH / 2), ...edgeXs) - 34;
    const right = Math.max(...xs.map(x => x + NODE_WIDTH / 2), ...edgeXs) + 34;
    const top = Math.min(...ys.map(y => y - NODE_HEIGHT / 2), ...edgeYs) - 34;
    const bottom = Math.max(...ys.map(y => y + NODE_HEIGHT / 2), ...edgeYs) + 34;
    const scale = clamp(Math.min(width / (right - left), height / (bottom - top)), .03, 1.12);
    return {x: width / 2 - (left + right) / 2 * scale, y: height / 2 - (top + bottom) / 2 * scale, scale};
  }

  function zoomTransform(view, factor, point) {
    const scale = clamp(view.scale * factor, .03, 2.4), ratio = scale / view.scale;
    return {scale, x: point.x - (point.x - view.x) * ratio, y: point.y - (point.y - view.y) * ratio};
  }

  function coverageSummary(saved) {
    const record = saved.record;
    const attempted = record?.failed_at || record?.checked_at || null;
    const observed = record?.fetched_at || null;
    const status = saved.readable ? (saved.complete ? "complete" : "partial") :
      record?.status === "unavailable" || attempted || observed ? "unavailable" : "uninspected";
    return {
      label: saved.readable ? `${saved.items.size} saved · ${status}` :
        status === "unavailable" ? "Unavailable at last check" : "No inspection saved",
      observed,
      attempted,
      lastCheckUnavailable: Boolean(saved.readable && record?.failed_at),
    };
  }

  function mount(container, initialOptions) {
    if (!container?.ownerDocument) throw new TypeError("A graph container element is required.");
    const doc = container.ownerDocument, win = doc.defaultView;
    const uniqueId = `fng-${++instanceCount}`;
    let options = {...initialOptions}, model, positions = new Map(), manual = new Map(), routes = new Map();
    let routingFrame = null;
    let expanded = new Set(), selectedId = null, focusId = options.focusId;
    let mode=options.quadrant?"direct":"all", pathFrom=null, pathTo=null, pairSelection=null;
    let visibleEdges=[],activePath={ids:[],edges:[]};
    let laneLimits = options.quadrant ? {...DEFAULT_LANE_LIMITS, ...options.laneLimits} : options.laneLimits || null;
    let view = {x: 0, y: 0, scale: 1}, dimensions = {width: 900, height: 500};
    let destroyed = false, gesture = null, suppressClickUntil = 0;
    const pointers = new Map(), listeners = [], nodeElements = new Map(), edgeElements = [];

    function el(tag, className, text) {
      const item = doc.createElement(tag);
      if (className) item.className = className;
      if (text !== undefined) item.textContent = text;
      return item;
    }
    function svgEl(tag, attrs = {}, text) {
      const item = doc.createElementNS(SVG_NS, tag);
      for (const [key, value] of Object.entries(attrs)) item.setAttribute(key, String(value));
      if (text !== undefined) item.textContent = text;
      return item;
    }
    function listen(target, type, handler, opts) {
      target.addEventListener(type, handler, opts);
      listeners.push(() => target.removeEventListener(type, handler, opts));
    }
    function button(text, action, className = "") {
      const item = el("button", `fng-button ${className}`.trim(), text);
      item.type = "button"; item.addEventListener("click", event => { if (!destroyed) action(event); }); return item;
    }
    function safeLink(label, url) {
      if (!url) return el("span", "", label);
      const a = el("a", "", label); a.href = url; a.target = "_blank"; a.rel = "noopener noreferrer"; return a;
    }
    function time(value) {
      const date = value ? new Date(value) : null;
      if (!date || !Number.isFinite(date.getTime())) return el("span", "", "Time not recorded");
      const item = el("time", "", date.toLocaleString(undefined, {year: "numeric", month: "short", day: "numeric", hour: "numeric", minute: "2-digit", timeZoneName: "short"}));
      item.dateTime = date.toISOString(); item.title = date.toISOString(); return item;
    }

    const wrapper = el("div", "fng"), toolbar = el("div", "fng-toolbar"), heading = el("div", "fng-heading");
    const kicker = el("p", "fng-kicker", "MAIN ACCOUNT"), mainName = el("strong", "fng-main-name");
    heading.append(kicker, mainName);
    toolbar.append(heading);
    const summary = el("p", "fng-summary"); summary.setAttribute("aria-live", "polite");
    const laneBar = el("div", "fng-lane-bar"), laneControls = new Map();
    for (const [lane, title] of Object.entries(LANE_NAMES)) {
      const area = el("div", "fng-lane fng-lane-" + lane), heading = el("strong", "", title);
      const counts = el("span", "fng-lane-count", "0 shown");
      const less = button("−", () => { laneLimits[lane] = DEFAULT_LANE_LIMITS[lane]; rebuild(false); });
      less.setAttribute("aria-label", "Show fewer " + title);
      const more = button("+", () => { laneLimits[lane] = Math.min(model.laneCounts[lane], laneLimits[lane] + 5); rebuild(false); });
      more.setAttribute("aria-label", "Show more " + title);
      const focus = button("View", () => centerLane(lane), "fng-lane-focus");
      focus.setAttribute("aria-label", "Center graph on " + title);
      area.append(heading, counts, focus, less, more); laneBar.append(area);
      laneControls.set(lane, {area, counts, more, less, focus});
    }
    const boundsNote = el("p", "fng-bounds"), workspace = el("div", "fng-workspace"), canvas = el("div", "fng-canvas");
    const views=el("div","fng-viewbar"),modeButtons=new Map();
    views.setAttribute("role","group");views.setAttribute("aria-label","Relationship view");
    for(const [key,label] of [["direct","Direct connections"],["all","All connections"],["path","Relationship paths"],["matrix","Matrix"]]){
      const b=button(label,()=>setMode(key),"fng-mode");
      b.setAttribute("aria-pressed",String(key===mode));views.append(b);modeButtons.set(key,b);
    }
    views.hidden=!options.quadrant;
    const viewStatus=el("p","fng-view-status");viewStatus.setAttribute("aria-live","polite");viewStatus.hidden=!options.quadrant;
    const pathControls=el("div","fng-path-controls"),sourceSelect=el("select"),targetSelect=el("select");
    sourceSelect.setAttribute("aria-label","Path from");targetSelect.setAttribute("aria-label","Path to");
    for(const [label,control] of [["From",sourceSelect],["To",targetSelect]]){
      const field=el("label","fng-path-field");field.append(el("span","",label),control);pathControls.append(field);
    }
    const pathNote=el("p","fng-path-note");pathControls.append(pathNote);pathControls.hidden=true;
    const matrix=el("div","fng-matrix-wrap");matrix.hidden=true;matrix.setAttribute("aria-label","Saved relationship matrix");
    const matrixDetail=el("div","fng-matrix-detail");matrixDetail.hidden=true;
    const matrixScroll=el("div","fng-matrix-scroll");matrixScroll.setAttribute("tabindex","0");matrixScroll.setAttribute("aria-label","Scrollable relationship table");const matrixLabel=el("p","fng-help");
    matrix.append(matrixLabel,matrixDetail,matrixScroll);
    let traceConnection=null;

    const controls = el("div", "fng-controls"), zoomLabel = el("output", "fng-zoom", "100%");
    zoomLabel.setAttribute("aria-label", "Graph zoom");
    const zoomOut = button("−", () => zoom(.8)); zoomOut.setAttribute("aria-label", "Zoom graph out");
    const zoomIn = button("+", () => zoom(1.25)); zoomIn.setAttribute("aria-label", "Zoom graph in");
    const fitButton = button("Fit", () => fit()); fitButton.setAttribute("aria-label", "Fit all visible accounts");
    const collapseButton = button("Reset branches", () => {
      expanded.clear(); manual.clear(); positions.clear(); pairSelection=null; rebuild(true); announce("Collapsed expanded branches. Direct neighbors remain visible.");
    });
    const tidyButton = button("Tidy", () => { manual.clear(); positions.clear(); rebuild(true); announce("Restored the automatic layout without collapsing branches."); });
    tidyButton.setAttribute("aria-label", "Tidy layout without collapsing branches");
    let traceOnly=false;
    const traceButton=button("Trace",()=>{
      traceOnly=!traceOnly;traceButton.setAttribute("aria-pressed",String(traceOnly));highlight();
      announce(traceOnly?"Selected account links emphasized; other saved links remain visible.":"Displayed links shown at normal contrast.");
    });
    traceButton.setAttribute("aria-pressed","false");traceButton.setAttribute("aria-label","Emphasize selected account connections");
    controls.append(zoomOut, zoomLabel, zoomIn, fitButton, tidyButton, traceButton, collapseButton);
    const svg = svgEl("svg", {class: "fng-svg", role: "group", tabindex: "0", "aria-label": "Observed account connection graph", "aria-describedby": `${uniqueId}-help`});
    const defs = svgEl("defs"), marker = svgEl("marker", {id: `${uniqueId}-arrow`, viewBox: "0 0 10 10", refX: 9, refY: 5, markerWidth: 6, markerHeight: 6, orient: "auto", markerUnits: "strokeWidth"});
    marker.append(svgEl("path", {d: "M 0 0 L 10 5 L 0 10 z", fill: "#ffd166"})); defs.append(marker);
    const world = svgEl("g"), edgeLayer = svgEl("g", {class: "fng-edges"}), nodeLayer = svgEl("g", {class: "fng-nodes"});
    world.append(edgeLayer, nodeLayer); svg.append(defs, world);
    if(options.quadrant)canvas.append(views,viewStatus,pathControls,controls,svg,matrix);else canvas.append(controls,svg);
    const inspector = el("aside", "fng-inspector"); inspector.setAttribute("aria-label", "Selected account details");
    workspace.append(canvas, inspector);
    const pickerRow = el("label", "fng-picker"), picker = el("select"); picker.setAttribute("aria-label", "Inspect a visible account");
    pickerRow.append(el("span", "", "Inspect visible account"), picker);
    const legend = el("div", "fng-legend");
    legend.append(el("span", "fng-legend-friend", "Cyan solid: recorded friends"), el("span", "fng-legend-follow", "Gold arrows: following direction"), el("span", "", "Green: ledger account"), el("span", "", "Purple: external account connected to ≥2 ledger accounts (not proof of bots)"), el("span", "", "Gold node: RBI preset match"), el("span", "", "Faded: older link not seen in later complete list"));
    const help = el("p", "fng-help", "Select a node to inspect its saved connections. Expand branches to reveal more accounts, or switch views to see all relationships, a shortest recorded chain, or the matrix. Tidy restores automatic placement; Trace emphasizes the selected links. Drag to rearrange or pan; pinch or Ctrl + scroll to zoom.");
    help.id = `${uniqueId}-help`;
    const caution = el("p", "fng-help", "Every edge requires a saved friend/follow observation. External connectors link two or more ledger accounts through observed relationships; they are not proof of common ownership, automation or misconduct. Incomplete observations remain unknown.");
    const live = el("p", "fng-sr-only"); live.setAttribute("role", "status"); live.setAttribute("aria-live", "polite");
    wrapper.append(toolbar, summary, laneBar, boundsNote, workspace, pickerRow, legend, help, caution, live);
    container.replaceChildren(wrapper);

    function announce(message) { live.textContent = message; }
    function measure() {
      const rect = svg.getBoundingClientRect();
      dimensions = {width: rect.width || 900, height: rect.height || 500};
      svg.setAttribute("viewBox", `0 0 ${dimensions.width} ${dimensions.height}`);
    }
    function transform() {
      world.setAttribute("transform", `translate(${view.x} ${view.y}) scale(${view.scale})`);
      zoomLabel.textContent = `${Math.round(view.scale * 100)}%`;
    }
    function fit() {
      measure();
      const routePoints = [...routes.values()].flatMap(route => route.points);
      view = fitTransform(positions, dimensions.width, dimensions.height, routePoints); transform();
    }
    function centerLane(lane) {
      const ids = [...model.lanes].filter(([id, side]) => side === lane && positions.has(id))
        .map(([id]) => id);
      if (!ids.length) return;
      const x = ids.reduce((sum, id) => sum + positions.get(id).x, 0) / ids.length;
      const y = ids.reduce((sum, id) => sum + positions.get(id).y, 0) / ids.length;
      measure();
      view = {...view, x: dimensions.width / 2 - x * view.scale, y: dimensions.height / 2 - y * view.scale};
      transform();
      announce("Centered graph on " + LANE_NAMES[lane] + ".");
    }
    function zoom(factor) { view = zoomTransform(view, factor, {x: dimensions.width / 2, y: dimensions.height / 2}); transform(); }
    function routeGraph(preview=false) {
      if(routingFrame!==null){win?.cancelAnimationFrame?.(routingFrame);routingFrame=null;}
      routes=routeEdges(visibleEdges,positions,model.parents,{preview,free:false});
      for(const item of edgeElements){
        const d=routes.get(item.edge)?.path||"";item.path.setAttribute("d",d);item.underlay.setAttribute("d",d);item.hit?.setAttribute("d",d);
      }
    }
    function positionNodes(dragging=false) {
      for (const [id, group] of nodeElements) {
        const position = positions.get(id); group.setAttribute("transform", `translate(${position.x} ${position.y})`);
      }
      if(mode==="matrix")return;
      // Coalesce rapid pointer events. Recompute all routes on drop; paths
      // that are not incident to the dragged card can also be obstructed.
      if(dragging&&win?.requestAnimationFrame){
        if(routingFrame===null)routingFrame=win.requestAnimationFrame(()=>{routingFrame=null;if(!destroyed)routeGraph(model.edges.length>100);});
      }else routeGraph();
    }
    function relationLabel(edge) {
      const from = name(model.nodesById.get(edge.from)), to = name(model.nodesById.get(edge.to));
      return edge.kind === "friend" ? `${from} ↔ ${to} · friends` : `${from} → ${to} · follows`;
    }
    function drawEdges() {
      edgeElements.length=0;edgeLayer.replaceChildren();
      for (const edge of visibleEdges) {
        const path = svgEl("path", {class: `fng-edge fng-edge-${edge.kind} fng-edge-${edge.status}${edge.crossLink ? " fng-edge-cross" : ""}`, "vector-effect": "non-scaling-stroke", "data-edge-from":edge.from, "data-edge-to":edge.to, "data-edge-kind":edge.kind});
        if (edge.kind === "follow") path.setAttribute("marker-end", `url(#${uniqueId}-arrow)`);
        path.append(svgEl("title", {}, `${relationLabel(edge)}. ${edge.evidence.map(item => item.observed_at || item.fetched_at || "Observation time unknown").join("; ")}`));
        const group=svgEl("g",{class:"fng-link"});
        let hit=null;
        const underlay=svgEl("path",{class:"fng-link-underlay","vector-effect":"non-scaling-stroke","aria-hidden":"true"});
        if(options.quadrant&&mode!=="path"){
          const hitArea=svgEl("path",{class:"fng-hit","vector-effect":"non-scaling-stroke","aria-hidden":"true"});
          group.append(hitArea);hit=hitArea;
          group.classList.toggle("fng-selectable",true);
          group.addEventListener("click",()=>{if(Date.now()>=suppressClickUntil)selectEdge(edge);});
        }
        group.append(underlay,path);
        edgeElements.push({edge,path,underlay,group,hit});edgeLayer.append(group);
      }
    }
    function draw() {
      nodeElements.clear();nodeLayer.replaceChildren();drawEdges();
      for (const node of model.nodes) {
        const item = model.eligibility.get(node.id), isMain = node.id === model.focusId;
        const group = svgEl("g", {class: `fng-node fng-node-${item.category}${isMain ? " fng-node-main" : ""}`,
          "data-node-id": node.id, role: "button", tabindex: "0", "aria-pressed": String(node.id === selectedId),
          "aria-label": `${isMain ? "Main account. " : ""}${name(node)}, Roblox ID ${node.id}. ${item.label}. Select to inspect.`});
        group.append(svgEl("rect", {x: -NODE_WIDTH / 2, y: -NODE_HEIGHT / 2, width: NODE_WIDTH, height: NODE_HEIGHT, rx: 12, class: "fng-node-card"}));
        group.append(svgEl("circle", {cx: -83, cy: 0, r: 18, class: "fng-node-icon"}));
        group.append(svgEl("text", {x: -83, y: 5, class: "fng-initials"}, String(node.username || node.display_name || node.id).slice(0, 2).toUpperCase()));
        const label = name(node), labelLimit = 17;
        const nameText = svgEl("text", {x: -54, y: -5, class: "fng-node-name"}, label.length > labelLimit ? `${label.slice(0, labelLimit - 1)}…` : label);
        group.append(nameText);
        const badge = isMain ? "MAIN ACCOUNT" : item.category === "ledger" ? rank(node) ? `LEADERBOARD #${rank(node)}` : "LEADERBOARD HISTORY" : item.category === "connector" ? "SHARED CONNECTOR" : item.category === "external" ? "EXTERNAL OBSERVED" : item.category === "full" ? "FULL PRESET MATCH" : "PARTIAL PRESET MATCH";
        group.append(svgEl("text", {x: -54, y: 15, class: "fng-node-badge"}, badge));
        if (!isMain && expanded.has(node.id)) group.append(svgEl("circle", {cx: 102, cy: -27, r: 5, class: "fng-expanded-dot"}));
        group.append(svgEl("title", {}, `${name(node)} · Roblox ID ${node.id} · ${item.label}${isMain ? " · Main account stays fixed" : ""}`));
        group.addEventListener("click", () => { if (Date.now() >= suppressClickUntil) select(node.id); });
        group.addEventListener("keydown", event => {
          if (event.key === "Enter" || event.key === " ") { event.preventDefault(); event.stopPropagation(); select(node.id); }
        });
        nodeElements.set(node.id, group); nodeLayer.append(group);
        if (typeof nameText.getComputedTextLength === "function") {
          // Use the rendered font width so 14px names remain inside the 224px card.
          let visible = label.slice(0, 64); nameText.textContent = visible;
          while (visible.length > 1 && nameText.getComputedTextLength() > 154) {
            visible = visible.slice(0, -1); nameText.textContent = `${visible}…`;
          }
        }
      }
      positionNodes(); highlight();
    }
    function highlight() {
      for (const [id, group] of nodeElements) {
        group.setAttribute("aria-pressed", String(id === selectedId)); group.classList.toggle("fng-selected", id === selectedId);
        group.classList.toggle("fng-node-path-muted",mode==="path"&&!activePath.ids.includes(id));
        group.classList.toggle("fng-node-path-active",mode==="path"&&activePath.ids.includes(id));
      }
      for (const item of edgeElements) {
        const selected=item.edge.from===selectedId||item.edge.to===selectedId;
        item.path.classList.toggle("fng-edge-selected",selected||mode==="path"||(mode==="direct"&&selectedId===model.focusId));
        item.group.classList.toggle("fng-link-trace-muted",(traceOnly||(mode==="direct"&&selectedId!==model.focusId))&&!selected&&mode!=="path");
        // Draw selected routes last so they remain traceable through crossings.
      }
      for(const item of edgeElements.filter(item=>item.edge.from!==selectedId&&item.edge.to!==selectedId))edgeLayer.append(item.group);
      for(const item of edgeElements.filter(item=>item.edge.from===selectedId||item.edge.to===selectedId))edgeLayer.append(item.group);
    }
    function setMode(next) {
      if(!model||!options.quadrant||mode===next)return;
      mode=next;
      if(mode==="path"){clearMatrixTrace();pairSelection=null;matrixDetail.hidden=true;}
      if(mode==="path"){
        pathFrom=model.focusId;
        pathTo=selectedId!==pathFrom?selectedId:model.nodes.find(n=>n.id!==pathFrom)?.id||pathFrom;
      }
      refreshViewControls();updatePresentation(false);announce("Showing "+modeButtons.get(mode).textContent+".");
    }
    function refreshViewControls() {
      for(const [key,b] of modeButtons)b.setAttribute("aria-pressed",String(key===mode));
      controls.hidden=mode==="matrix";svg.classList.toggle("fng-matrix-only",mode==="matrix");
      matrix.hidden=mode==="path";pathControls.hidden=mode!=="path";
      traceButton.disabled=mode==="path";
      if(mode==="path")updatePathSelectors();
    }
    function updatePathSelectors() {
      const ids=model.nodes.map(n=>n.id);
      if(!ids.includes(pathFrom))pathFrom=model.focusId;
      if(!ids.includes(pathTo)||pathTo===pathFrom)pathTo=ids.find(id=>id!==pathFrom)||pathFrom;
      for(const [control,value] of [[sourceSelect,pathFrom],[targetSelect,pathTo]]){
        control.replaceChildren();
        for(const node of model.nodes){const option=el("option","",name(node));option.value=node.id;control.append(option);}
        control.value=value||"";
      }
    }
    function updateViewStatus() {
      if(!options.quadrant)return;
      const count=model.edges.length,shown=visibleEdges.length;
      if(mode==="direct"){
        const extra=count-shown;
        viewStatus.textContent=`${shown} of ${count} saved links drawn · ${extra} additional ${extra===1?"link":"links"} in All connections. Select an account to reveal its links.`;
      }else if(mode==="all"){
        viewStatus.textContent=`All ${count} saved relationships among ${model.nodes.length} visible accounts. Use Matrix if links become crowded.`;
      }else if(mode==="path"){
        viewStatus.textContent=activePath.ids.length>1?`One shortest recorded chain · ${activePath.ids.length-1} hops · ${activePath.edges.length} saved relations`:
          activePath.ids.length===1?"Select two different accounts.":"No saved path between these visible accounts.";
        pathNote.textContent=activePath.ids.length>1?activePath.ids.map(id=>name(model.nodesById.get(id))).join("  •  ")+" · Arrowheads preserve actual follow directions.":"Paths use saved observations only; expand branches to include more accounts.";
      }else viewStatus.textContent=`All ${count} saved relationships · ● friends · → row follows column · blank means no displayed observation.`;
    }
    function computePresentation() {
      activePath=mode==="path"?relationshipPath(model,pathFrom,pathTo):{ids:[],edges:[]};
      visibleEdges=displayedEdges(model,mode,selectedId,activePath);
      updateViewStatus();
    }
    function updatePresentation(fitView=false) {
      computePresentation();
      if(mode==="matrix"){highlight();return;}
      drawEdges();routeGraph();highlight();
      if(fitView&&mode!=="matrix")fit();
    }
    const tracedCells=[];
    let pressedCell=null;
    function clearMatrixTrace() {
      for(const item of tracedCells)item.removeAttribute("data-trace");
      tracedCells.length=0;
      if(pressedCell)pressedCell.setAttribute("aria-pressed","false");
      pressedCell=null;
    }
    function traceMatrixPair(head,tbody,y,x) {
      clearMatrixTrace();
      const mark=(item,role)=>{
        item.setAttribute("data-trace",role);
        tracedCells.push(item);
      };
      // Column zero contains row headings. The body excludes the header row.
      const rows=tbody.children,row=rows[y].children,col=x+1;
      mark(row[0],"name");
      mark(head.children[col],"name");
      for(let i=1;i<col;i++)mark(row[i],"across");
      for(let j=0;j<y;j++)mark(rows[j].children[col],"up");
      mark(row[col],"turn");
      pressedCell=row[col].children[0];
      pressedCell.setAttribute("aria-pressed","true");
    }
    function showPair(from,to,edges,inspect) {
      pairSelection={from,to,edges};
      if(inspect)select(inspect,false,true);
      const detail=matrixDetail;detail.replaceChildren();detail.hidden=false;
      detail.append(el("strong","",name(model.nodesById.get(from))+" · "+name(model.nodesById.get(to))));
      for(const e of edges){
        const entry=el("div","fng-matrix-proof");
        entry.append(el("span",e.kind==="friend"?"fng-legend-friend":"fng-legend-follow",relationLabel(e)),
          el("span","fng-source-time",e.status==="historical"?"Historical saved link":e.status==="undated"?"Observation date unknown":"Latest saved positive"));
        const details=el("details");details.append(el("summary","","Saved sources"));appendEvidence(details,e.evidence,e.latest);
        if(e.laterChecks?.length){details.append(el("p","fng-help","Later complete lists without this account:"));appendEvidence(details,e.laterChecks);}
        entry.append(details);detail.append(entry);
      }
    }
    function renderMatrix() {
      clearMatrixTrace();
      matrixScroll.replaceChildren();matrixDetail.hidden=true;
      const rows=matrixRelations(model),ids=model.nodes.map(n=>n.id),table=el("table","fng-matrix-table");
      const thead=el("thead"),head=el("tr"),corner=el("th","fng-matrix-corner","Account");head.append(corner);
      for(const id of ids){
        const th=el("th","fng-matrix-col");th.setAttribute("scope","col");
        const b=button(name(model.nodesById.get(id)),()=>select(id),"fng-matrix-colname");b.setAttribute("title",name(model.nodesById.get(id)));th.append(b);head.append(th);
      }
      thead.append(head);table.append(thead);
      const tbody=el("tbody");
      matrixLabel.textContent=`Connection matrix · All ${model.edges.length} saved relationships among these ${ids.length} accounts · ● friends · → row follows column`;
      traceConnection=(a,b,inspect=null)=>{
        const relations=rows.get(a)?.get(b);
        if(!relations?.length)return false;
        traceMatrixPair(head,tbody,ids.indexOf(a),ids.indexOf(b));
        showPair(a,b,relations,inspect);
        // Scroll only the table, leaving the graph in place.
        if(matrixScroll.clientWidth){
          const box=matrixScroll.getBoundingClientRect(),cell=pressedCell.getBoundingClientRect();
          const cornerBox=corner.getBoundingClientRect();
          matrixScroll.scrollLeft+=Math.min(0,cell.left-cornerBox.right)+Math.max(0,cell.right-box.left-matrixScroll.clientWidth);
          matrixScroll.scrollTop+=Math.min(0,cell.top-cornerBox.bottom)+Math.max(0,cell.bottom-box.top-matrixScroll.clientHeight);
        }
        return true;
      };
      for(const a of ids){
        const row=el("tr"),th=el("th","fng-matrix-row");th.setAttribute("scope","row");
        const selectAccount=button(name(model.nodesById.get(a)),()=>select(a),"fng-matrix-rowname");
        selectAccount.setAttribute("title",name(model.nodesById.get(a)));
        const category=model.eligibility.get(a)?.category||"unknown";selectAccount.classList.toggle("fng-matrix-cat-"+category,true);
        th.append(selectAccount);row.append(th);
        for(const b of ids){
          const td=el("td","fng-matrix-cell"),relations=rows.get(a)?.get(b)||[];
          if(a===b){td.classList.toggle("fng-matrix-diagonal",true);td.textContent="—";}
          else if(relations.length){
            const cell=button("",()=>traceConnection(a,b,a),"fng-matrix-link");
            cell.setAttribute("aria-pressed","false");
            cell.setAttribute("aria-label",relations.map(relationLabel).join("; "));
            cell.setAttribute("title",relations.map(relationLabel).join("; "));
            const marks=el("span","fng-matrix-marks");cell.append(marks);
            for(const e of relations){
              const symbol=el("span",e.kind==="friend"?"fng-matrix-friend":"fng-matrix-follow",e.kind==="friend"?"●":"→");
              if(e.status==="historical")symbol.classList.toggle("fng-matrix-historical",true);
              symbol.setAttribute("aria-hidden","true");marks.append(symbol);
            }
            td.append(cell);
          }else {td.textContent="·";td.setAttribute("title","No saved displayed observation");}
          row.append(td);
        }
        tbody.append(row);
      }
      table.append(tbody);matrixScroll.append(table);
      if(pairSelection){
        const {from,to}=pairSelection,edges=rows.get(from)?.get(to);
        if(edges?.length)traceConnection(from,to);else pairSelection=null;
      }
    }
    listen(sourceSelect,"change",()=>{pathFrom=sourceSelect.value;updatePresentation();});
    listen(targetSelect,"change",()=>{pathTo=targetSelect.value;select(pathTo,true);});
    function select(id,fromPathPicker=false,keepPair=false) {
      if (destroyed) return;
      if (!model.nodes.some(node => node.id === id)) return;
      selectedId = id; picker.value = id;
      if(mode==="path"&&!fromPathPicker){pathTo=id;targetSelect.value=id;}
      if(!keepPair){
        pairSelection=null;matrixDetail.hidden=true;clearMatrixTrace();
        if(options.quadrant&&(mode==="direct"||mode==="all")&&id!==model.focusId){
          const parent=model.parents.get(id)||model.focusId;
          if(!traceConnection(id,parent))traceConnection(parent,id);
        }
      }
      if(mode==="direct"||mode==="path")updatePresentation();
      else highlight();
      renderInspector();
      if (typeof options.onSelect === "function") options.onSelect(id, model.nodesById.get(id));
      announce(`Selected ${name(model.nodesById.get(id))}. Main account remains ${name(model.root)}.`);
    }
    function hiddenText(stats) {
      const parts = [];
      if (stats.unchecked) parts.push(`${stats.unchecked} unchecked or incomplete avatar scan${stats.unchecked === 1 ? "" : "s"}`);
      if (stats.partial) parts.push(`${stats.partial} partial-only preset match${stats.partial === 1 ? "" : "es"}`);
      if (stats.noMatch) parts.push(`${stats.noMatch} checked avatar${stats.noMatch === 1 ? "" : "s"} without a preset match`);
      return parts.join(" · ");
    }
    function renderSummary() {
      mainName.textContent = model.root ? name(model.root) : "Choose an account";
      if (!model.root) { summary.textContent = "Choose a saved account to explore its observed connections."; boundsNote.hidden = true; return; }
      const stats = model.directStats, shown = Math.max(0, model.nodes.length - 1);
      summary.textContent = options.quadrant ?
        `${shown} visible connected accounts · ${stats.eligible} qualifying direct neighbors out of ${stats.total} observed. Use the + controls to reveal more by category; drag to pan.` :
        `${shown} visible branch account${shown === 1 ? "" : "s"} · ${stats.eligible} eligible direct neighbor${stats.eligible === 1 ? "" : "s"} of ${stats.total} observed. ${hiddenText(model.hidden) ? `Hidden across open branches: ${hiddenText(model.hidden)}.` : ""}`;
      boundsNote.hidden = !model.omittedEligibleIds.length;
      boundsNote.textContent = options.quadrant ?
        `${model.omittedEligibleIds.length} qualifying accounts are not drawn yet. Expand the relevant category with +; selection limits only hide cards, never erase evidence.` :
        `${model.omittedEligibleIds.length} more eligible account${model.omittedEligibleIds.length === 1 ? "" : "s"} cannot fit within this view's ${model.maxNodes}-account limit. Collapse another branch or use a connected account as main to inspect them.`;
      collapseButton.disabled = expanded.size === 0 && manual.size === 0;
      svg.setAttribute("aria-label", `Observed connections branching from ${name(model.root)}. ${shown} visible branch accounts.`);
    }
    function appendEvidence(parent, evidence, latest = null) {
      const list = el("ul", "fng-evidence");
      const unique = new Map();
      for (const item of evidence) {
        const key = [item.source_url, item.observed_at || item.fetched_at, item.ownerId, item.method].join("|");
        if (!unique.has(key)) unique.set(key, item);
      }
      for (const item of unique.values()) {
        const row = el("li"), label = item.source_label || (item.method === "roblox_website" ? "Roblox website observation" : "Recorded source");
        row.append(safeLink(label, options.core.sourceUrl(item.source_url)), el("span", "", " · "), time(item.observed_at || item.fetched_at));
        const observed = observationTime(item);
        if (latest !== null && Number.isFinite(observed)) row.append(el("span", "", observed === latest ? " · latest saved positive" : " · earlier observation"));
        list.append(row);
      }
      parent.append(list);
    }
    function renderInspector() {
      inspector.replaceChildren();
      const node = model.nodesById.get(selectedId);
      if (!node) { inspector.append(el("p", "fng-help", "Select an account to inspect its saved evidence.")); return; }
      const item = model.eligibility.get(node.id), isMain = node.id === model.focusId, stats = neighborStats(node.id, model);
      inspector.append(el("p", "fng-kicker", isMain ? "MAIN ACCOUNT SELECTED" : "SELECTED ACCOUNT"), el("h3", "", name(node)));
      if (node.display_name && node.display_name !== node.username) inspector.append(el("p", "fng-display-name", `Display name: ${node.display_name}`));
      if (node.username_source_url && node.username_observed_at) {
        const origin = el("p", "fng-source-time", "Username verified: ");
        origin.append(time(node.username_observed_at), el("span", "", " · "),
          safeLink(node.username_source_url === `https://www.roblox.com/users/${node.id}/profile` ? "Observed Roblox profile" : "Roblox Users API", options.core.sourceUrl(node.username_source_url)));
        inspector.append(origin);
      }
      const facts = el("dl", "fng-facts");
      const fact = (label, value) => { facts.append(el("dt", "", label), el("dd", "", value)); };
      fact("Roblox ID", node.id);
      fact("Leaderboard", node.ledger ? rank(node) ? `Latest rank #${rank(node)}` : "Seen in ledger history" : "Not in saved leaderboard");
      if (item.category === "connector") fact("Network", `${item.ledgerConnections} observed ledger neighbors`);
      fact("Avatar", item.review.status === "full" ? "Full preset match" + (item.incomplete ? " · from incomplete scan" : "") :
        item.incomplete ? "Incomplete scan · full match not established" :
        item.review.available ? item.review.status === "partial" ? "Partial preset match" : "Checked · no preset match" : item.unavailable ? "Unavailable at last check" : "Unchecked");
      inspector.append(facts);
      if (item.matches.length) {
        const matchList = el("ul", "fng-presets");
        for (const preset of item.matches) {
          const row = el("li"), details = el("details");
          details.append(el("summary", "", `${preset.name} · ${preset.matchedCount}/${preset.requiredCount} required assets${preset.status === "partial" ? " (partial)" : ""}`));
          details.append(el("p", "fng-help", `Observed required IDs: ${preset.matchedIds.join(", ")}`));
          if (preset.missingIds.length) details.append(el("p", "fng-help",
            `${item.incomplete ? "Unverified" : "Missing"} required IDs: ${preset.missingIds.join(", ")}`));
          row.append(details); matchList.append(row);
        }
        inspector.append(matchList);
      }
      if (item.review.available || item.unavailable) {
        const checked = el("p", "fng-source-time", item.unavailable ? "Avatar checked: " : "Avatar observed: ");
        checked.append(time(node.avatar?.fetched_at || node.avatar?.observed_at || node.avatar?.checked_at));
        const url = options.core.sourceUrl(node.avatar?.source_url); if (url) checked.append(el("span", "", " · "), safeLink("source", url)); inspector.append(checked);
      }
      if (!isMain && typeof options.usernamePatterns?.compare === "function") {
        const pattern = options.usernamePatterns.compare(model.root?.username, node.username);
        if (pattern.available && ["strong", "possible"].includes(pattern.tier)) {
          const clue = el("section", "fng-name-clue");
          clue.append(el("p", "fng-kicker", "USERNAME PATTERN WITH MAIN"), el("strong", "", pattern.label));
          const reasons = el("ul");
          for (const reason of pattern.reasons || []) if (typeof reason === "string") reasons.append(el("li", "", reason));
          clue.append(reasons, el("p", "fng-help", "A username pattern is a review clue. It does not create this connection or establish shared ownership."));
          inspector.append(clue);
        }
      }
      const actions = el("div", "fng-actions");
      if (!isMain) {
        const isOpen = expanded.has(node.id);
        const visible = new Set(model.nodes.map(person => person.id));
        const unseenCount = [...(model.adjacency.get(node.id) || [])].filter(id => !visible.has(id) && model.eligibility.get(id).eligible).length;
        const expand = button(isOpen ? "Collapse this branch" : `Expand saved neighbors (${unseenCount})`, () => {
          if (expanded.has(node.id)) expanded.delete(node.id); else expanded.add(node.id);
          rebuild(!options.quadrant); announce(`${expanded.has(node.id) ? "Expanded" : "Collapsed"} ${name(node)}. Main account remains ${name(model.root)}.`);
        }, "fng-action-primary");
        expand.disabled = !isOpen && !unseenCount;
        actions.append(expand);
        const useMain = button("Use as main account", () => {
          if (typeof options.onReference === "function" && options.onReference(node.id, node) === false) return;
          if (destroyed) return;
          if (focusId !== node.id) { focusId = node.id; selectedId = node.id; expanded.clear(); manual.clear(); positions.clear(); mode=options.quadrant?"direct":"all"; pairSelection=null; pathFrom=pathTo=null; rebuild(true); }
          announce(`Main account changed to ${name(node)}.`);
        });
        actions.append(useMain);
        if (typeof options.onCompare === "function" && options.accounts?.some(account => options.core.normalizeId(account?.id) === node.id)) {
          actions.append(button("Compare with main", () => options.onCompare(node.id, node)));
        }
      } else inspector.append(el("p", "fng-help", "Direct eligible neighbors are open. Select a branch account to expand further. The main account stays fixed while you inspect."));
      actions.append(safeLink("Open Roblox profile ↗", options.core.profileUrl(node.id))); inspector.append(actions);
      const neighborNote = el("p", "fng-help", `${stats.eligible} eligible of ${stats.total} observed neighbors. ${hiddenText(stats) ? `Hidden: ${hiddenText(stats)}.` : ""}`);
      inspector.append(neighborNote);
      const coverage = el("details", "fng-details"); coverage.open = true;
      coverage.append(el("summary", "", "Saved list coverage"));
      const coverageList = el("ul", "fng-coverage");
      for (const kind of ["friends", "followers", "following"]) {
        const saved = options.core.socialList(node, kind), row = el("li");
        const label = kind[0].toUpperCase() + kind.slice(1);
        row.append(el("strong", "", `${label}: `));
        const summary = coverageSummary(saved);
        row.append(el("span", "", summary.label));
        if (summary.observed || summary.attempted) {
          const small = el("small");
          if (summary.observed) small.append(el("span", "", "Observed: "), time(summary.observed));
          if (summary.attempted && summary.attempted !== summary.observed) {
            if (summary.observed) small.append(el("span", "", " · "));
            small.append(el("span", "", summary.lastCheckUnavailable ? "Later check unavailable: " : "Checked: "), time(summary.attempted));
          }
          const url = options.core.sourceUrl(saved.record?.source_url);
          if (url) small.append(el("span", "", " · "), safeLink("saved source", url));
          row.append(small);
        }
        coverageList.append(row);
      }
      coverage.append(coverageList, el("p", "fng-help", "Missing and partial lists leave connections unknown. A connection may be observed in the other account's list.")); inspector.append(coverage);
      const incident = model.edges.filter(edge => edge.from === node.id || edge.to === node.id);
      const evidence = el("details", "fng-details"); evidence.open = true;
      evidence.append(el("summary", "", `Observed links in this view (${incident.length})`));
      if (!incident.length) evidence.append(el("p", "fng-help", stats.total ? "No observed neighbor meets the current branch filter. Unchecked avatars remain unqualified." : "No friend or follow links are saved for this account. Unavailable lists do not establish that there are no connections."));
      for (const edge of incident) {
        const entry = el("details", "fng-link-evidence");
        const status = edge.status === "historical" ? "Historical; not seen in later complete list" :
          edge.status === "undated" ? "Saved observation; date unknown" : "Latest saved positive; not checked live";
        entry.append(el("summary", "", `${relationLabel(edge)}${edge.crossLink ? " · cross-link" : ""}`));
        const dates = el("p", "fng-source-time", status);
        if (edge.latest !== null) dates.append(el("span", "", " · "), time(edge.latest));
        entry.append(dates);
        appendEvidence(entry, edge.evidence, edge.latest);
        if (edge.laterChecks.length) {
          entry.append(el("p", "fng-help", "Later complete list(s) without this account:"));
          appendEvidence(entry, edge.laterChecks);
        }
        evidence.append(entry);
      }
      inspector.append(evidence);
    }
    function rebuild(shouldFit = false) {
      if (destroyed) return;
      model = buildBranches({...options, focusId, expandedIds: expanded, laneLimits});
      laneBar.hidden = !options.quadrant;
      if (options.quadrant) for (const [lane, control] of laneControls) {
        control.counts.textContent = `${model.laneShown[lane]} / ${model.laneCounts[lane]}`;
        control.more.disabled = laneLimits[lane] >= model.laneCounts[lane];
        control.less.disabled = laneLimits[lane] <= DEFAULT_LANE_LIMITS[lane];
        control.focus.disabled = model.laneShown[lane] === 0;
      }
      if (!model.nodes.some(node => node.id === selectedId)) selectedId = model.focusId;
      positions = options.quadrant?focusedLayout(model,positions,manual):layout(model,manual);
      if(options.quadrant){
        const directCount=model.nodes.filter(n=>model.parents.get(n.id)===model.focusId).length;
        const rows=Math.max(1,directCount<=6?directCount:Math.ceil(directCount/2));
        workspace.setAttribute("style",`--fng-graph-height:${Math.max(540,Math.min(780,rows*86+90))}px`);
      }
      if(mode==="path")updatePathSelectors();
      refreshViewControls();computePresentation();
      picker.replaceChildren();
      for (const node of model.nodes) {
        const option = el("option", "", `${node.id === model.focusId ? "MAIN · " : ""}${name(node)} · ${model.eligibility.get(node.id).label}`);
        option.value = node.id; picker.append(option);
      }
      picker.value = selectedId || ""; draw(); renderSummary(); renderInspector(); if(options.quadrant)renderMatrix();
      if (typeof options.onSelect === "function" && model.nodesById.has(selectedId)) options.onSelect(selectedId, model.nodesById.get(selectedId));
      if (shouldFit && mode!=="matrix") fit();
    }
    function point(event) {
      const rect = svg.getBoundingClientRect();
      return {x: (event.clientX - rect.left) * dimensions.width / (rect.width || dimensions.width), y: (event.clientY - rect.top) * dimensions.height / (rect.height || dimensions.height)};
    }
    function nodeIdAt(target) {
      while (target && target !== svg) { const id = target.getAttribute?.("data-node-id"); if (id) return id; target = target.parentNode; }
      return null;
    }
    function selectEdge(edge) {
      const other=edge.from===model.focusId?edge.to:edge.from;
      if(edge.kind==="friend"&&edge.from===model.focusId)traceConnection(edge.to,edge.from,other);
      else traceConnection(edge.from,edge.to,other);
    }
    function beginPinch() {
      const [a, b] = [...pointers.values()];
      const center = {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2};
      gesture = {type: "pinch", moved: true, distance: Math.max(1, Math.hypot(b.x - a.x, b.y - a.y)), scale: view.scale,
        world: {x: (center.x - view.x) / view.scale, y: (center.y - view.y) / view.scale}};
    }
    listen(svg, "pointerdown", event => {
      if (event.button !== undefined && event.button !== 0) return;
      const position = point(event); pointers.set(event.pointerId, position);
      try { svg.setPointerCapture(event.pointerId); } catch { /* Synthetic events need no capture. */ }
      if (pointers.size >= 2) beginPinch();
      else {
        const id = nodeIdAt(event.target), nodePosition = positions.get(id);
        const edge=options.quadrant&&mode!=="path"&&!id?
          edgeElements.find(item=>item.path===event.target||item.underlay===event.target||item.hit===event.target)?.edge:null;
        gesture = {edge,type: id ? id === model.focusId ? "select" : "node" : "pan", id, start: position, moved: false,
          view: {...view}, node: nodePosition ? {...nodePosition} : null};
      }
      event.preventDefault();
    });
    listen(svg, "pointermove", event => {
      if (!pointers.has(event.pointerId) || !gesture) return;
      const position = point(event); pointers.set(event.pointerId, position);
      if (pointers.size >= 2) {
        if (gesture.type !== "pinch") beginPinch();
        const [a, b] = [...pointers.values()], center = {x: (a.x + b.x) / 2, y: (a.y + b.y) / 2};
        const scale = clamp(gesture.scale * Math.hypot(b.x - a.x, b.y - a.y) / gesture.distance, .03, 2.4);
        view = {scale, x: center.x - gesture.world.x * scale, y: center.y - gesture.world.y * scale}; transform();
      } else {
        const dx = position.x - gesture.start.x, dy = position.y - gesture.start.y;
        if (Math.hypot(dx, dy) > 4) gesture.moved = true;
        if (gesture.type === "pan") { view = {...gesture.view, x: gesture.view.x + dx, y: gesture.view.y + dy}; transform(); }
        else if (gesture.type === "node" && gesture.moved) {
          const updated = {x: gesture.node.x + dx / view.scale, y: gesture.node.y + dy / view.scale};
          positions.set(gesture.id, updated); manual.set(gesture.id, updated); positionNodes(true); collapseButton.disabled = false;
        }
      }
      event.preventDefault();
    });
    function finishPointer(event, cancelled) {
      if (!pointers.has(event.pointerId)) return;
      pointers.delete(event.pointerId);
      if(gesture?.type==="node"&&gesture.moved)routeGraph();
      try { svg.releasePointerCapture(event.pointerId); } catch { /* Capture may already be released. */ }
      if (!cancelled && !gesture?.moved && gesture?.id) select(gesture.id);
      if(!cancelled&&!gesture?.moved&&gesture?.edge)selectEdge(gesture.edge);
      suppressClickUntil = Date.now() + 300;
      if (pointers.size >= 2) beginPinch();
      else if (pointers.size) {
        const position = [...pointers.values()][0]; gesture = {type: "pan", start: position, view: {...view}, moved: true};
      } else gesture = null;
    }
    listen(svg, "pointerup", event => finishPointer(event, false));
    listen(svg, "pointercancel", event => finishPointer(event, true));
    listen(svg, "lostpointercapture", event => finishPointer(event, true));
    listen(svg, "wheel", event => {
      if (!event.ctrlKey && !event.metaKey) return;
      event.preventDefault(); view = zoomTransform(view, Math.exp(-event.deltaY * .008), point(event)); transform();
    }, {passive: false});
    listen(svg, "keydown", event => {
      if (event.target !== svg) return;
      if (event.key === "+" || event.key === "=") zoom(1.25);
      else if (event.key === "-") zoom(.8);
      else if (event.key === "0") fit();
      else if (["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown"].includes(event.key)) {
        view.x += event.key === "ArrowLeft" ? 40 : event.key === "ArrowRight" ? -40 : 0;
        view.y += event.key === "ArrowUp" ? 40 : event.key === "ArrowDown" ? -40 : 0; transform();
      } else return;
      event.preventDefault();
    });
    listen(picker, "change", () => select(picker.value));
    let resizeObserver;
    if (win?.ResizeObserver) {
      resizeObserver = new win.ResizeObserver(() => {
        if(mode==="matrix")return;const before = dimensions; measure();
        view.x += (dimensions.width - before.width) / 2; view.y += (dimensions.height - before.height) / 2; transform();
      }); resizeObserver.observe(svg);
    }
    measure(); rebuild(true);
    return Object.freeze({
      update(nextOptions = {}) {
        if (destroyed) return;
        const nextFocus = nextOptions.focusId === undefined ? focusId : nextOptions.focusId;
        const changed = options.core.normalizeId(nextFocus) !== options.core.normalizeId(focusId);
        options = {...options, ...nextOptions}; focusId = nextFocus;
        if (changed) { expanded.clear(); manual.clear(); positions.clear(); mode=options.quadrant?"direct":"all"; pathFrom=pathTo=null; pairSelection=null; selectedId = focusId; pointers.clear(); gesture = null;
          laneLimits = options.quadrant ? {...DEFAULT_LANE_LIMITS, ...options.laneLimits} : options.laneLimits || null; }
        rebuild(changed);
      },
      destroy() {
        if (destroyed) return;
        destroyed = true; if(routingFrame!==null)win?.cancelAnimationFrame?.(routingFrame); routingFrame=null; resizeObserver?.disconnect(); listeners.splice(0).forEach(remove => remove());
        pointers.clear(); gesture = null; wrapper.remove();
      }
    });
  }

  return Object.freeze({eligibility, neighborStats, buildBranches, edgeObservation, layout, focusedLayout, displayedEdges, relationshipPath, matrixRelations, edgeGeometry, routeEdges, fitTransform, zoomTransform, coverageSummary, mount});
});
