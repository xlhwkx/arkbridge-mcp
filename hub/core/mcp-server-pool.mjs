// Concurrency-safe compiled McpServer lease pool.
// Eliminates per-POST re-registration of 65+ tools & Zod->JSON-Schema compilation (~4.7ms -> <0.3ms)
// while preserving strict per-client isolation and instant policy-epoch invalidation.

export function createMcpServerPool({ maxBuckets = 16, maxIdlePerBucket = 4 } = {}) {
  let activeEpoch = "";
  const buckets = new Map(); // poolKey -> McpServer[]
  let hits = 0;
  let misses = 0;
  let evictions = 0;
  let activeLeases = 0;

  function closeServerQuietly(srv) {
    try {
      const p = srv?.close?.();
      if (p && typeof p.catch === "function") p.catch(() => {});
    } catch {}
  }

  function clearAllBuckets() {
    for (const list of buckets.values()) {
      for (const srv of list) closeServerQuietly(srv);
    }
    buckets.clear();
  }

  function ensureEpoch(epochKey) {
    const key = String(epochKey || "");
    if (activeEpoch && activeEpoch !== key) {
      evictions += buckets.size;
      clearAllBuckets();
    }
    activeEpoch = key;
  }

  function acquire({ epochKey, poolKey, createServer }) {
    ensureEpoch(epochKey);
    const bKey = String(poolKey || "default");
    const idleList = buckets.get(bKey);

    let server;
    let cacheHit = false;
    if (idleList && idleList.length > 0) {
      server = idleList.pop();
      buckets.delete(bKey);
      buckets.set(bKey, idleList);
      hits += 1;
      cacheHit = true;
    } else {
      server = createServer();
      misses += 1;
    }

    const leaseEpoch = activeEpoch;
    activeLeases += 1;
    let released = false;

    const release = ({ discard = false } = {}) => {
      if (released) return;
      released = true;
      activeLeases = Math.max(0, activeLeases - 1);

      if (discard || leaseEpoch !== activeEpoch || Boolean(server?.server?._transport)) {
        closeServerQuietly(server);
        return;
      }

      let list = buckets.get(bKey);
      if (!list) {
        if (buckets.size >= maxBuckets) {
          const oldestKey = buckets.keys().next().value;
          if (oldestKey !== undefined) {
            const evicted = buckets.get(oldestKey) || [];
            buckets.delete(oldestKey);
            evictions += 1;
            for (const s of evicted) closeServerQuietly(s);
          }
        }
        list = [];
        buckets.set(bKey, list);
      }

      if (list.length < maxIdlePerBucket) {
        list.push(server);
      } else {
        closeServerQuietly(server);
      }
    };

    return { server, release, cacheHit };
  }

  function getStats() {
    let idleServers = 0;
    for (const list of buckets.values()) idleServers += list.length;
    const total = hits + misses;
    return {
      hits,
      misses,
      hitRate: total > 0 ? Number((hits / total).toFixed(4)) : 0,
      evictions,
      activeLeases,
      idleServers,
      buckets: buckets.size
    };
  }

  return {
    acquire,
    invalidateAll: clearAllBuckets,
    getStats
  };
}
