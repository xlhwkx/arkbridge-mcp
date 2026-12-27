import fs from "node:fs";
import path from "node:path";

const BIN_CACHE = new Map();
const POSITIVE_TTL_MS = 300_000;
const NEGATIVE_TTL_MS = 60_000;
const SHIM_DIR_RE = /[\\/](?:mise|asdf|pyenv|pyenv-win)[\\/]shims[\\/]?$/i;

function cacheResult(cacheKey, foundPath) {
  BIN_CACHE.set(cacheKey, { path: foundPath, checkedAt: Date.now() });
  return foundPath;
}

function searchInstallTreeForBinary(installsDir, targetSet, maxVisited = 120) {
  try {
    if (!installsDir || !fs.existsSync(installsDir)) return null;
    const stack = [installsDir];
    let visited = 0;
    while (stack.length > 0 && visited < maxVisited) {
      const cur = stack.pop();
      visited += 1;
      let entries = [];
      try {
        entries = fs.readdirSync(cur, { withFileTypes: true });
      } catch {
        continue;
      }
      // Push directories sorted ascending so pop() visits highest/latest version first
      const subDirs = [];
      for (const ent of entries) {
        const full = path.join(cur, ent.name);
        if (ent.isDirectory()) {
          subDirs.push(full);
        } else if (targetSet.has(ent.name.toLowerCase())) {
          return full;
        }
      }
      subDirs.sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
      for (const d of subDirs) stack.push(d);
    }
  } catch {}
  return null;
}

export function findLocalBinary(exeNames, extraCandidates = []) {
  const names = Array.isArray(exeNames) ? exeNames : [exeNames];
  const cacheKey = `${names.join("|")}::${extraCandidates.join("|")}`;
  const now = Date.now();
  if (BIN_CACHE.has(cacheKey)) {
    const cached = BIN_CACHE.get(cacheKey);
    if (cached.path) {
      if (now - cached.checkedAt < POSITIVE_TTL_MS) return cached.path;
      if (fs.existsSync(cached.path)) {
        cached.checkedAt = now;
        return cached.path;
      }
      BIN_CACHE.delete(cacheKey);
    } else if (now - cached.checkedAt < NEGATIVE_TTL_MS) {
      return null;
    } else {
      BIN_CACHE.delete(cacheKey);
    }
  }

  for (const cand of extraCandidates) {
    if (cand && fs.existsSync(cand)) {
      return cacheResult(cacheKey, cand);
    }
  }

  const targetSet = new Set(names.map((x) => x.toLowerCase()));
  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  let shimFallback = null;
  const derivedMiseInstalls = new Set();

  for (const dir of pathDirs) {
    const isShimDir = SHIM_DIR_RE.test(dir);
    if (isShimDir) {
      derivedMiseInstalls.add(path.resolve(dir, "..", "installs"));
    }
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        if (fs.existsSync(p)) {
          if (!isShimDir) {
            return cacheResult(cacheKey, p);
          }
          if (!shimFallback) shimFallback = p;
        }
      } catch {}
    }
  }

  // Bypass 300ms+ mise/asdf shim wrapper overhead by resolving the underlying native binary directly
  if (shimFallback || derivedMiseInstalls.size > 0) {
    if (process.env.MISE_DATA_DIR) {
      derivedMiseInstalls.add(path.join(process.env.MISE_DATA_DIR, "installs"));
    }
    if (process.platform === "win32" && process.env.LOCALAPPDATA) {
      derivedMiseInstalls.add(path.join(process.env.LOCALAPPDATA, "mise", "installs"));
    }
    for (const instDir of derivedMiseInstalls) {
      const directHit = searchInstallTreeForBinary(instDir, targetSet, 160);
      if (directHit) {
        return cacheResult(cacheKey, directHit);
      }
    }
  }

  if (process.platform === "win32") {
    const localApp = process.env.LOCALAPPDATA || "";
    if (localApp) {
      const linksDir = path.join(localApp, "Microsoft", "WinGet", "Links");
      for (const n of names) {
        const p = path.join(linksDir, n);
        try {
          if (fs.existsSync(p)) {
            return cacheResult(cacheKey, p);
          }
        } catch {}
      }

      const pkgsDir = path.join(localApp, "Microsoft", "WinGet", "Packages");
      const wingetHit = searchInstallTreeForBinary(pkgsDir, targetSet, 160);
      if (wingetHit) {
        return cacheResult(cacheKey, wingetHit);
      }
    }
  }

  if (shimFallback) {
    return cacheResult(cacheKey, shimFallback);
  }

  return cacheResult(cacheKey, null);
}
