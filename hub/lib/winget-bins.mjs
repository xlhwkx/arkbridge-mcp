import fs from "node:fs";
import path from "node:path";

const BIN_CACHE = new Map();

export function findLocalBinary(exeNames, extraCandidates = []) {
  const names = Array.isArray(exeNames) ? exeNames : [exeNames];
  const cacheKey = `${names.join("|")}::${extraCandidates.join("|")}`;
  if (BIN_CACHE.has(cacheKey)) {
    const cached = BIN_CACHE.get(cacheKey);
    if (cached && fs.existsSync(cached)) return cached;
    BIN_CACHE.delete(cacheKey);
  }

  for (const cand of extraCandidates) {
    if (cand && fs.existsSync(cand)) {
      BIN_CACHE.set(cacheKey, cand);
      return cand;
    }
  }

  const pathDirs = String(process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathDirs) {
    for (const n of names) {
      const p = path.join(dir, n);
      try {
        if (fs.existsSync(p)) {
          BIN_CACHE.set(cacheKey, p);
          return p;
        }
      } catch {}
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
            BIN_CACHE.set(cacheKey, p);
            return p;
          }
        } catch {}
      }

      const pkgsDir = path.join(localApp, "Microsoft", "WinGet", "Packages");
      try {
        if (fs.existsSync(pkgsDir)) {
          const targetSet = new Set(names.map((x) => x.toLowerCase()));
          for (const pkgEnt of fs.readdirSync(pkgsDir, { withFileTypes: true })) {
            if (!pkgEnt.isDirectory()) continue;
            const pkgRoot = path.join(pkgsDir, pkgEnt.name);
            const stack = [pkgRoot];
            let visited = 0;
            while (stack.length > 0 && visited < 40) {
              const cur = stack.pop();
              visited += 1;
              for (const ent of fs.readdirSync(cur, { withFileTypes: true })) {
                const full = path.join(cur, ent.name);
                if (ent.isDirectory()) stack.push(full);
                else if (targetSet.has(ent.name.toLowerCase())) {
                  BIN_CACHE.set(cacheKey, full);
                  return full;
                }
              }
            }
          }
        }
      } catch {}
    }
  }

  return null;
}
