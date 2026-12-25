import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const IS_WIN = process.platform === "win32";
const IS_MAC = process.platform === "darwin";
const CASE_INSENSITIVE = IS_WIN || IS_MAC;

// ---- Sensitive Path Guard & Dangling Symlink Traversal Check ----

function normPathForCompare(p) {
  const resolved = path.resolve(String(p || ""));
  let end = resolved.length;
  while (end > 0 && (resolved[end - 1] === "/" || resolved[end - 1] === "\\")) end--;
  const cleaned = end > 0 ? resolved.slice(0, end) : resolved;
  return CASE_INSENSITIVE ? cleaned.toLowerCase() : cleaned;
}

function isSameOrChildPath(candidate, base) {
  const c = normPathForCompare(candidate);
  const b = normPathForCompare(base);
  if (c === b) return true;
  const sep = b.endsWith(path.sep) ? "" : path.sep;
  return c.startsWith(b + sep);
}

export function buildSensitivePathRules({ userHome = os.homedir(), dataDir = "", extraBlocked = [] } = {}) {
  const dirs = [];
  const files = [];

  if (userHome) {
    const homeDirs = [
      [".ssh"],
      [".gnupg"],
      [".aws"],
      [".kube"],
      [".config", "gh"],
      [".config", "gcloud"],
      [".config", "op"],
      [".cloudflared"],
      [".local", "share", "keyrings"],
      ["Library", "Keychains"],
      ["AppData", "Roaming", "Microsoft", "Credentials"],
      ["AppData", "Local", "Microsoft", "Credentials"],
      ["AppData", "Roaming", "Microsoft", "Vault"]
    ];
    for (const segs of homeDirs) dirs.push(path.join(userHome, ...segs));

    const homeFiles = [
      [".npmrc"],
      [".netrc"],
      [".pypirc"],
      [".git-credentials"],
      [".docker", "config.json"],
      [".codex", "auth.json"],
      [".gemini", "oauth_creds.json"],
      [".claude", ".credentials.json"]
    ];
    for (const segs of homeFiles) files.push(path.join(userHome, ...segs));
  }

  if (dataDir) {
    files.push(path.join(dataDir, "config.json"));
    files.push(path.join(dataDir, "config.json.tmp"));
    files.push(path.join(dataDir, "oauth-state.json"));
    files.push(path.join(dataDir, "oauth-state.json.tmp"));
    files.push(path.join(dataDir, "secret-vault.enc.json"));
    files.push(path.join(dataDir, "secret-vault.enc.json.tmp"));
    files.push(path.join(dataDir, ".vault-master.key"));
    files.push(path.join(dataDir, "tunnel-config.yml"));
    files.push(path.join(dataDir, "current-public-url.txt"));
    files.push(path.join(dataDir, "client-urls.txt"));
    files.push(path.join(dataDir, "client-sync-state.json"));
    dirs.push(path.join(dataDir, "edit_backups"));
    dirs.push(path.join(dataDir, "checkpoints"));
    dirs.push(path.join(dataDir, "trash"));
    dirs.push(path.join(dataDir, "tasks"));
  }

  const DOTFILE_SENSITIVE_RE = /^\.(?:env|npmrc|netrc|pypirc|pgpass|htpasswd|git-credentials|dockerconfigjson)$/i;
  for (const raw of extraBlocked || []) {
    if (typeof raw !== "string" || !raw.trim()) continue;
    const resolved = path.resolve(raw.trim());
    const base = path.basename(resolved);
    let isFile = false;
    try {
      if (fs.existsSync(resolved)) isFile = fs.statSync(resolved).isFile();
      else isFile = Boolean(path.extname(resolved)) || DOTFILE_SENSITIVE_RE.test(base);
    } catch {
      isFile = Boolean(path.extname(resolved)) || DOTFILE_SENSITIVE_RE.test(base);
    }
    if (isFile) files.push(resolved);
    else dirs.push(resolved);
  }

  return { dirs, files };
}

const BROWSER_CREDENTIAL_RE = /(?:[\\/](?:chrome|chromium|edge|microsoft edge|brave|brave-browser|google-chrome|arc|opera|vivaldi)[^\\/]*(?:[\\/]user data)?[\\/].*(?:login data(?: for account)?|cookies|local state|web data|network[\\/]cookies)(?:-(?:wal|shm|journal))?|[\\/](?:firefox[\\/]profiles|\.mozilla[\\/]firefox)[\\/][^\\/]+[\\/](?:logins\.json|key4\.db|cookies\.sqlite)(?:-(?:wal|shm|journal))?)$/i;

const BROWSER_CREDENTIAL_DIR_RE = /[\\/](?:(?:google[\\/]chrome|microsoft[\\/]edge|bravesoftware[\\/]brave-browser|chromium|vivaldi)[\\/]user data|google[\\/]chrome|microsoft edge|bravesoftware[\\/]brave-browser|\.config[\\/](?:google-chrome|chromium|microsoft-edge|bravesoftware[\\/]brave-browser)|(?:mozilla[\\/])?firefox[\\/]profiles|\.mozilla[\\/]firefox|opera software[\\/]opera stable)(?:[\\/]|$)/i;

function buildBrowserSensitiveDirs(userHome) {
  if (!userHome) return [];
  const rels = [
    ["AppData", "Local", "Google", "Chrome", "User Data"],
    ["AppData", "Local", "Microsoft", "Edge", "User Data"],
    ["AppData", "Local", "BraveSoftware", "Brave-Browser", "User Data"],
    ["AppData", "Local", "Chromium", "User Data"],
    ["AppData", "Local", "Vivaldi", "User Data"],
    ["AppData", "Roaming", "Opera Software", "Opera Stable"],
    ["AppData", "Roaming", "Mozilla", "Firefox", "Profiles"],
    ["Library", "Application Support", "Google", "Chrome"],
    ["Library", "Application Support", "Microsoft Edge"],
    ["Library", "Application Support", "BraveSoftware", "Brave-Browser"],
    ["Library", "Application Support", "Firefox", "Profiles"],
    [".config", "google-chrome"],
    [".config", "chromium"],
    [".config", "microsoft-edge"],
    [".config", "BraveSoftware", "Brave-Browser"],
    [".mozilla", "firefox"]
  ];
  return rels.map((segs) => path.join(userHome, ...segs));
}

export function compileSensitivePathMatcher({ userHome = os.homedir(), dataDir = "", blockedPaths = [], allowedSensitivePaths = [] } = {}) {
  const { dirs, files } = buildSensitivePathRules({ userHome, dataDir, extraBlocked: blockedPaths });
  const normAllowed = (allowedSensitivePaths || []).filter(Boolean).map((p) => {
    const n = normPathForCompare(p);
    return { norm: n, prefix: n.endsWith(path.sep) ? n : n + path.sep };
  });
  const normDirs = dirs.map((d) => {
    const n = normPathForCompare(d);
    return { raw: d, norm: n, prefix: n.endsWith(path.sep) ? n : n + path.sep };
  });
  const normFiles = files.map((f) => ({ raw: f, norm: normPathForCompare(f) }));

  return function matchSensitive(targetPath) {
    const raw = String(targetPath || "");
    const cleaned = IS_WIN ? raw.replace(/^\\\\[?.]\\/, "") : raw;
    const resolved = path.resolve(cleaned);
    const normRes = normPathForCompare(resolved);

    for (const a of normAllowed) {
      if (normRes === a.norm || normRes.startsWith(a.prefix)) return { blocked: false, reason: null };
    }
    for (const d of normDirs) {
      if (normRes === d.norm || normRes.startsWith(d.prefix)) {
        return { blocked: true, reason: `Sensitive credential directory blocked: "${d.raw}"` };
      }
    }
    for (const f of normFiles) {
      if (normRes === f.norm) {
        return { blocked: true, reason: `Sensitive credential file blocked: "${f.raw}"` };
      }
      if (normRes.startsWith(`${f.norm}.`) || normRes.startsWith(`${f.norm}~`)) {
        return { blocked: true, reason: `Sensitive credential file blocked (sidecar): "${f.raw}"` };
      }
    }
    if (BROWSER_CREDENTIAL_RE.test(resolved)) {
      return { blocked: true, reason: "Browser credential/cookie store access is blocked by Sensitive Path Guard." };
    }
    return { blocked: false, reason: null };
  };
}

export function checkSensitivePath(targetPath, { userHome = os.homedir(), dataDir = "", blockedPaths = [], allowedSensitivePaths = [] } = {}) {
  return compileSensitivePathMatcher({ userHome, dataDir, blockedPaths, allowedSensitivePaths })(targetPath);
}

export function checkContainsSensitivePath(targetDir, { userHome = os.homedir(), dataDir = "", blockedPaths = [], allowedSensitivePaths = [] } = {}) {
  const raw = String(targetDir || "");
  const cleaned = IS_WIN ? raw.replace(/^\\\\[?.]\\/, "") : raw;
  const resolved = path.resolve(cleaned);
  const candidates = [resolved];
  const pushUnique = (p) => {
    if (!p) return;
    const norm = normPathForCompare(p);
    if (!candidates.some((c) => normPathForCompare(c) === norm)) candidates.push(p);
  };
  const resolveRealVariants = (p) => {
    try { pushUnique(fs.realpathSync(p)); } catch {}
    if (IS_WIN && typeof fs.realpathSync.native === "function") {
      try { pushUnique(fs.realpathSync.native(p)); } catch {}
    }
  };
  if (fs.existsSync(resolved)) {
    resolveRealVariants(resolved);
  } else {
    // Walk up to the deepest existing ancestor so non-existent destPath under a symlink or 8.3 short parent still resolves
    const tail = [];
    let cur = resolved;
    for (let i = 0; i < 64; i++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      tail.unshift(path.basename(cur));
      cur = parent;
      if (fs.existsSync(cur)) {
        const ancestorVariants = [];
        try { ancestorVariants.push(fs.realpathSync(cur)); } catch {}
        if (IS_WIN && typeof fs.realpathSync.native === "function") {
          try { ancestorVariants.push(fs.realpathSync.native(cur)); } catch {}
        }
        for (const anc of ancestorVariants) {
          pushUnique(path.join(anc, ...tail));
        }
        break;
      }
    }
  }
  const allowList = (allowedSensitivePaths || []).filter(Boolean);
  if (allowList.length > 0 && candidates.every((cand) => allowList.some((allow) => isSameOrChildPath(cand, allow)))) {
    return { blocked: false, reason: null };
  }
  const { dirs, files } = buildSensitivePathRules({ userHome, dataDir, extraBlocked: blockedPaths });
  const browserDirs = buildBrowserSensitiveDirs(userHome);
  for (const cand of candidates) {
    for (const d of dirs) {
      if (isSameOrChildPath(d, cand)) {
        return { blocked: true, reason: `Directory "${cand}" contains sensitive credential directory "${d}".` };
      }
    }
    for (const f of files) {
      if (isSameOrChildPath(f, cand)) {
        return { blocked: true, reason: `Directory "${cand}" contains sensitive credential file "${f}".` };
      }
    }
    for (const b of browserDirs) {
      if (isSameOrChildPath(b, cand) || isSameOrChildPath(cand, b)) {
        return { blocked: true, reason: `Directory "${cand}" targets or contains browser credential store "${b}".` };
      }
    }
    if (BROWSER_CREDENTIAL_DIR_RE.test(cand)) {
      return { blocked: true, reason: `Directory "${cand}" targets a browser credential/profile directory blocked by Sensitive Path Guard.` };
    }
  }
  return { blocked: false, reason: null };
}

export function resolvePathWithSecurity(targetPath, {
  allowAllPaths = false,
  allowedRoots = [],
  sensitivePathGuard = true,
  userHome = os.homedir(),
  dataDir = "",
  blockedPaths = [],
  allowedSensitivePaths = []
} = {}) {
  if (!targetPath || typeof targetPath !== "string") {
    throw new Error("Path is required.");
  }
  const rawTrimmed = targetPath.trim();
  const assertSafeWinSyntax = (candidateRaw, candidateResolved) => {
    if (!IS_WIN) return;
    if (/^[\\/]{2}[?.][\\/]/.test(candidateRaw) || /^\\\\[?.]\\/.test(candidateResolved)) {
      throw new Error("Access denied (SensitivePathGuard): Windows extended-length or device namespace paths (\\\\?\\, \\\\.\\) are blocked.");
    }
    if (sensitivePathGuard && (/^[\\/]{2}[^\\/]/.test(candidateRaw) || /^\\\\[^\\]/.test(candidateResolved))) {
      throw new Error("Access denied (SensitivePathGuard): Windows UNC network paths (\\\\server\\share) are blocked to prevent credential leakage.");
    }
    if (candidateResolved.slice(2).includes(":")) {
      throw new Error("Access denied (SensitivePathGuard): Windows device paths or NTFS Alternate Data Streams (:) are blocked.");
    }
  };
  const resolved = path.resolve(rawTrimmed);
  assertSafeWinSyntax(rawTrimmed, resolved);

  const normalizedRoots = [...new Set((allowedRoots || []).flatMap((p) => {
    const abs = normPathForCompare(p);
    const out = [abs];
    const resolvedRoot = path.resolve(p);
    try {
      const real = normPathForCompare(fs.realpathSync(resolvedRoot));
      if (!out.includes(real)) out.push(real);
    } catch {}
    if (IS_WIN && typeof fs.realpathSync?.native === "function") {
      try {
        const nativeReal = normPathForCompare(fs.realpathSync.native(resolvedRoot));
        if (!out.includes(nativeReal)) out.push(nativeReal);
      } catch {}
    }
    return out;
  }))];

  const isAllowedRoot = (candidate) => {
    const c = normPathForCompare(candidate);
    return normalizedRoots.some((root) => c === root || c.startsWith(root.endsWith(path.sep) ? root : root + path.sep));
  };

  const assertNotSensitive = (candidate) => {
    if (!sensitivePathGuard) return;
    const hit = checkSensitivePath(candidate, { userHome, dataDir, blockedPaths, allowedSensitivePaths });
    if (hit.blocked) {
      throw new Error(`Access denied (SensitivePathGuard): ${hit.reason}`);
    }
  };

  if (!allowAllPaths && !isAllowedRoot(resolved)) {
    throw new Error(`Access denied: "${resolved}" outside allowedRoots`);
  }
  assertNotSensitive(resolved);

  // Inspect every existing prefix + dangling symlinks (recursively up to 16 hops) to prevent symlink escape
  const MAX_SYMLINK_HOPS = 16;
  const visitedPaths = new Set();
  const inspectSegments = (candidatePath, hopDepth = 0) => {
    if (hopDepth > MAX_SYMLINK_HOPS) {
      throw new Error(`Access denied: symlink resolution exceeded maximum hops (${MAX_SYMLINK_HOPS}) for "${resolved}"`);
    }
    const normCand = normPathForCompare(candidatePath);
    if (visitedPaths.has(normCand)) return;
    visitedPaths.add(normCand);

    const parsed = path.parse(candidatePath);
    const rel = candidatePath.slice(parsed.root.length);
    const parts = rel.split(/[\\/]+/).filter(Boolean);
    let cur = parsed.root;
    for (let i = 0; i < parts.length; i++) {
      cur = path.join(cur, parts[i]);
      let lst;
      try {
        lst = fs.lstatSync(cur);
      } catch {
        // Segment does not exist yet (e.g. new file/dir to be created)
        break;
      }
      if (lst.isSymbolicLink()) {
        let target;
        let resolvedViaReadlink = false;
        try {
          target = fs.realpathSync(cur);
        } catch {
          // Dangling symlink: resolve link target statically and verify both root + sensitive guard
          try {
            const rawLink = fs.readlinkSync(cur);
            const cleanedLink = IS_WIN ? rawLink.replace(/^\\\\\?\\/, "") : rawLink;
            target = path.resolve(path.dirname(cur), cleanedLink);
            resolvedViaReadlink = true;
          } catch {
            throw new Error(`Access denied: unreadable dangling symlink at "${cur}"`);
          }
        }
        const cleanedTarget = IS_WIN ? target.replace(/^\\\\\?\\/, "") : target;
        const tail = parts.slice(i + 1);
        const effective = tail.length ? path.join(cleanedTarget, ...tail) : cleanedTarget;
        assertSafeWinSyntax(effective, path.resolve(effective));
        if (!allowAllPaths && !isAllowedRoot(effective)) {
          throw new Error(`Access denied: "${resolved}" resolves via symlink outside allowedRoots (${effective})`);
        }
        assertNotSensitive(effective);
        if (resolvedViaReadlink) {
          inspectSegments(path.resolve(effective), hopDepth + 1);
        }
      } else if (IS_WIN && typeof fs.realpathSync?.native === "function") {
        // Canonicalize Windows 8.3 short names (e.g. ADMINI~1 -> Administrator) so short paths cannot bypass guards
        try {
          const nativeCur = fs.realpathSync.native(cur);
          const tail = parts.slice(i + 1);
          const effective = tail.length ? path.join(nativeCur, ...tail) : nativeCur;
          if (!allowAllPaths && !isAllowedRoot(effective)) {
            throw new Error(`Access denied: "${resolved}" resolves outside allowedRoots (${effective})`);
          }
          assertNotSensitive(effective);
        } catch (e) {
          if (String(e?.message || "").startsWith("Access denied")) throw e;
        }
      }
    }
  };
  inspectSegments(resolved, 0);

  return resolved;
}
