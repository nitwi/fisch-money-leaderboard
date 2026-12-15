(function (root, factory) {
  "use strict";
  const api = factory();
  if (typeof module === "object" && module.exports) module.exports = api;
  else root.FischNetworkBadges = api;
})(typeof globalThis !== "undefined" ? globalThis : this, function () {
  "use strict";

  const SOURCE = "roblox_open_cloud_inventory";
  const FISCH_UNIVERSE = "5750914919";
  const STATUSES = new Set(["complete", "partial", "unavailable", "not_configured"]);
  const STATUS_LABELS = Object.freeze({complete: "Complete saved scan", partial: "Partial saved scan",
    unavailable: "Inventory unavailable", not_configured: "Not collected"});

  function exactId(value) {
    if (typeof value !== "string" || !/^[1-9]\d{0,18}$/.test(value)) return null;
    return BigInt(value) < 2n ** 63n ? value : null;
  }
  function timestamp(value) {
    if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/.test(value)) return null;
    const parsed = new Date(value);
    if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 19) !== value.slice(0, 19)) return null;
    return parsed.toISOString();
  }
  function officialUrl(value, hostname, pathname, allowed) {
    if (typeof value !== "string" || value.length > 8192) return null;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" || url.hostname !== hostname || url.port ||
          url.username || url.password || url.hash || url.pathname !== pathname) return null;
      const seen = new Set();
      for (const [key, content] of url.searchParams) {
        if (!(key in allowed) || seen.has(key) || !allowed[key](content)) return null;
        seen.add(key);
      }
      return url;
    } catch { return null; }
  }
  function inventoryUrl(value, id) {
    if (!exactId(id)) return null;
    const url = officialUrl(value, "apis.roblox.com", `/cloud/v2/users/${id}/inventory-items`, {
      filter: item => item === "badges=true",
      maxPageSize: item => /^(?:[1-9]\d?|100)$/.test(item),
      pageToken: item => item.length > 0 && item.length <= 4096
    });
    return url && url.searchParams.get("filter") === "badges=true" &&
      url.searchParams.has("maxPageSize") ? url.href : null;
  }
  function catalogUrl(value) {
    const url = officialUrl(value, "badges.roblox.com", `/v1/universes/${FISCH_UNIVERSE}/badges`, {
      limit: item => ["10", "25", "50", "100"].includes(item),
      sortOrder: item => ["Asc", "Desc"].includes(item),
      cursor: item => item.length > 0 && item.length <= 4096
    });
    return url ? url.href : null;
  }
  function badgeUrl(id) {
    return exactId(id) ? `https://www.roblox.com/badges/${id}` : null;
  }
  function readMetadata(record, sourceUrl, generatedAt) {
    if (!record || typeof record !== "object" || !STATUSES.has(record.status) ||
        !sourceUrl || !Array.isArray(record.items) || record.items.length > 10000 ||
        typeof record.attempted !== "boolean" || !Number.isInteger(record.pages_fetched) ||
        record.pages_fetched < 0 || record.pages_fetched > 10000) return null;
    const checkedAt = timestamp(record.checked_at);
    const fetchedAt = record.fetched_at === null ? null : timestamp(record.fetched_at);
    if (!checkedAt || (record.fetched_at !== null && !fetchedAt) ||
        Date.parse(checkedAt) > Date.parse(generatedAt) ||
        (fetchedAt && Date.parse(fetchedAt) > Date.parse(checkedAt))) return null;
    if (record.status === "complete" && record.http_status !== 200) return null;
    if (["complete", "partial"].includes(record.status) &&
        (!record.attempted || !fetchedAt || record.pages_fetched < 1)) return null;
    if (["unavailable", "not_configured"].includes(record.status) && record.items.length) return null;
    if (record.status === "not_configured" && (record.attempted || record.pages_fetched)) return null;
    return {status: record.status, complete: record.status === "complete",
      readable: ["complete", "partial"].includes(record.status), checkedAt, fetchedAt,
      sourceUrl, pagesFetched: record.pages_fetched,
      httpStatus: Number.isInteger(record.http_status) && record.http_status >= 100 && record.http_status <= 599 ? record.http_status : null,
      reason: typeof record.reason === "string" ? record.reason.slice(0, 120) : ""};
  }
  function readAccount(record, generatedAt) {
    const id = exactId(record?.id), raw = record?.badges;
    if (!id || !raw) return null;
    const meta = readMetadata(raw, inventoryUrl(raw.source_url, id), generatedAt);
    if (!meta) return null;
    const items = new Map();
    for (const item of raw.items) {
      const badgeId = exactId(item?.id), observedAt = timestamp(item?.observed_at);
      const sourceUrl = inventoryUrl(item?.source_url, id);
      const awardedAt = item?.awarded_at === null ? null : timestamp(item?.awarded_at);
      if (!badgeId || !observedAt || !sourceUrl ||
          (item.awarded_at !== null && !awardedAt) ||
          Date.parse(observedAt) > Date.parse(meta.checkedAt) ||
          (awardedAt && Date.parse(awardedAt) > Date.parse(observedAt))) return null;
      const prior = items.get(badgeId);
      if (prior && prior.awardedAt !== awardedAt) return null;
      if (!prior || Date.parse(observedAt) > Date.parse(prior.observedAt))
        items.set(badgeId, {id: badgeId, awardedAt, observedAt, sourceUrl});
    }
    return {id, ...meta, items};
  }
  function readCatalog(record, generatedAt) {
    if (record?.universe_id !== FISCH_UNIVERSE) return null;
    const meta = readMetadata(record, catalogUrl(record.source_url), generatedAt);
    if (!meta) return null;
    const items = new Map();
    for (const item of record.items) {
      const id = exactId(item?.id);
      if (!id || typeof item.name !== "string" || item.name.length > 300) return null;
      if (items.has(id) && items.get(id).name !== item.name) return null;
      items.set(id, {id, name: item.name || `Badge ${id}`});
    }
    return {...meta, universeId: FISCH_UNIVERSE, name: "Fisch", items};
  }
  function readSnapshot(payload, previous = null) {
    if (payload?.schema_version !== 1 || payload?.source !== SOURCE ||
        !Array.isArray(payload.accounts) || payload.accounts.length > 1000) return null;
    const generatedAt = timestamp(payload.generated_at);
    if (!generatedAt) return null;
    if (previous?.generatedAt && Date.parse(previous.generatedAt) > Date.parse(generatedAt)) return previous;
    const accounts = new Map(), duplicateIds = new Set();
    let rejectedAccounts = 0;
    for (const row of payload.accounts) {
      const record = readAccount(row, generatedAt);
      if (!record) { rejectedAccounts++; continue; }
      if (accounts.has(record.id) || duplicateIds.has(record.id)) {
        accounts.delete(record.id); duplicateIds.add(record.id); rejectedAccounts++; continue;
      }
      const prior = previous?.accounts?.get(record.id);
      accounts.set(record.id, prior && Date.parse(prior.checkedAt) > Date.parse(record.checkedAt) ? prior : record);
    }
    let catalog = readCatalog(payload.catalog, generatedAt);
    if (previous?.catalog && catalog && Date.parse(previous.catalog.checkedAt) > Date.parse(catalog.checkedAt)) catalog = previous.catalog;
    return {generatedAt, accounts, catalog, rejectedAccounts};
  }
  function unavailableReason(record) {
    if (!record || record.status === "not_configured") return "No saved public badge inventory is available for this account.";
    if (record.reason === "inventory_not_public") return "The public inventory visibility check did not permit collection.";
    if (record.reason === "visibility_unavailable") return "Public inventory visibility could not be verified.";
    if (record.httpStatus === 401) return "The inventory request was not authenticated successfully.";
    if (record.httpStatus === 403) return "The inventory request was denied. This does not identify the reason for the restriction.";
    if (record.httpStatus === 429) return "The inventory request reached a rate limit before usable evidence was saved.";
    return "The saved request did not produce readable public badge evidence.";
  }
  function summary(snapshot, accountId) {
    const record = snapshot?.accounts?.get(exactId(accountId));
    if (!record || !record.readable) return {record: record || null,
      status: record?.status || "not_collected", statusLabel: record ? STATUS_LABELS[record.status] : "Not collected",
      observedCount: null, countExact: false, fischCount: null, fischExact: false,
      fischShare: null, fischItems: [], latestAwards: [], datedCount: 0,
      message: unavailableReason(record)};
    const catalog = snapshot.catalog, fischItems = [];
    if (catalog?.readable) for (const item of record.items.values()) {
      const match = catalog.items.get(item.id);
      if (match) fischItems.push({...item, name: match.name});
    }
    const fischExact = Boolean(record.complete && catalog?.complete);
    const fischCount = fischItems.length || (fischExact ? 0 : null);
    const dated = [...record.items.values()].filter(item => item.awardedAt)
      .sort((a, b) => Date.parse(b.awardedAt) - Date.parse(a.awardedAt) || a.id.localeCompare(b.id));
    return {record, status: record.status, statusLabel: STATUS_LABELS[record.status],
      observedCount: record.items.size || (record.complete ? 0 : null), countExact: record.complete,
      fischCount, fischExact, fischShare: fischExact && record.items.size ? fischItems.length / record.items.size : null,
      fischItems, latestAwards: dated.slice(0, 6).map(item => ({...item, name: catalog?.items.get(item.id)?.name || `Badge ${item.id}`})),
      datedCount: dated.length,
      message: record.complete ? "All pages in this saved public inventory scan were collected." :
        "Only the badges returned by the partial scan are confirmed. Unlisted badges remain unknown."};
  }
  function sharedBadges(snapshot, firstId, secondId) {
    const first = snapshot?.accounts?.get(exactId(firstId)), second = snapshot?.accounts?.get(exactId(secondId));
    if (firstId === secondId || !first?.readable || !second?.readable)
      return {available: false, complete: false, count: null, items: []};
    const items = [...first.items.values()].filter(item => second.items.has(item.id))
      .map(item => ({id: item.id, name: snapshot.catalog?.items.get(item.id)?.name || `Badge ${item.id}`}));
    const complete = first.complete && second.complete;
    return {available: true, complete, count: items.length || (complete ? 0 : null), items};
  }
  return Object.freeze({SOURCE, FISCH_UNIVERSE, exactId, timestamp, inventoryUrl, catalogUrl, badgeUrl,
    readSnapshot, summary, sharedBadges});
});
