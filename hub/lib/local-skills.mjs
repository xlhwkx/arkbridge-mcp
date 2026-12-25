import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const CACHE_TTL_MS = 10_000;
const FRONTMATTER_READ_BYTES = 4096;
const MAX_COMPANION_FILES = 30;
const MAX_COMPANION_DEPTH = 2;

const skillsCache = new Map();

function isSensitiveResult(isSensitivePathSafe, targetPath) {
  if (typeof isSensitivePathSafe !== "function") return false;
  try {
    const res = isSensitivePathSafe(targetPath);
    if (typeof res === "boolean") return res;
    if (res && typeof res === "object") return Boolean(res.blocked);
    return false;
  } catch {
    return true;
  }
}

function isPathContainedInDir(targetPath, parentDir) {
  try {
    const realParent = fs.realpathSync(parentDir);
    const realTarget = fs.realpathSync(targetPath);
    const isCaseInsens = process.platform === "win32" || process.platform === "darwin";
    const pNorm = isCaseInsens ? realParent.toLowerCase() : realParent;
    const tNorm = isCaseInsens ? realTarget.toLowerCase() : realTarget;
    return tNorm === pNorm || tNorm.startsWith(pNorm.endsWith(path.sep) ? pNorm : pNorm + path.sep);
  } catch {
    return false;
  }
}

function readHeadUtf8(filePath, maxBytes = FRONTMATTER_READ_BYTES) {
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const buf = Buffer.allocUnsafe(maxBytes);
    const n = fs.readSync(fd, buf, 0, maxBytes, 0);
    return buf.subarray(0, n).toString("utf8").replace(/^\uFEFF/, "");
  } catch {
    return "";
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function parseFrontmatter(head, fallbackName) {
  let name = fallbackName;
  let description = "";
  const fm = head.match(/^---\s*\r?\n([\s\S]*?)\r?\n---/);
  if (fm) {
    const nm = fm[1].match(/^name:\s*(.+)$/m);
    if (nm) name = nm[1].trim().replace(/^["']|["']$/g, "");
    const lines = fm[1].split(/\r?\n/);
    const di = lines.findIndex((l) => /^description:/.test(l));
    if (di >= 0) {
      const buf = [lines[di].replace(/^description:\s*(>-?|\|-?)?\s*/, "")];
      for (let j = di + 1; j < lines.length && /^\s+/.test(lines[j]); j++) {
        buf.push(lines[j].trim());
      }
      description = buf.join(" ").replace(/\s+/g, " ").trim().replace(/^["']|["']$/g, "");
    }
  }
  return { name: name || fallbackName, description: description.slice(0, 240) };
}

function deriveCustomSourceLabel(dirPath) {
  const norm = String(dirPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
  const parts = norm.split("/").filter(Boolean);
  if (parts.length >= 2 && parts[parts.length - 1].toLowerCase() === "skills") {
    return parts[parts.length - 2] || "custom";
  }
  return parts[parts.length - 1] || "custom";
}

function buildSkillRoots(liveCfg = {}, userHome = os.homedir()) {
  const roots = [];
  const seenDirs = new Set();
  const addRoot = (dirPath, sourceLabel) => {
    if (!dirPath) return;
    const resolved = path.resolve(String(dirPath));
    const key = process.platform === "win32" || process.platform === "darwin"
      ? resolved.toLowerCase()
      : resolved;
    if (seenDirs.has(key)) return;
    seenDirs.add(key);
    roots.push({ dir: resolved, sourceLabel });
  };

  const custom = Array.isArray(liveCfg?.skillDirs) ? liveCfg.skillDirs : [];
  for (const d of custom) {
    if (d && typeof d === "string" && d.trim()) {
      addRoot(d.trim(), deriveCustomSourceLabel(d.trim()));
    }
  }

  if (userHome) {
    const orderedBuiltIns = [
      [[".gemini", "config", "skills"], "gemini-personal"],
      [[".config", "magpie", "library", "skills"], "magpie"],
      [[".agents", "skills"], "agents"],
      [[".claude", "skills"], "claude"],
      [[".codex", "skills"], "codex"],
      [[".dsh", "skills"], "dsh"],
      [[".gemini", "skills"], "gemini"],
      [[".gemini", "antigravity", "skills"], "antigravity"]
    ];
    for (const [segs, label] of orderedBuiltIns) {
      addRoot(path.join(userHome, ...segs), label);
    }
    const pluginRoot = path.join(userHome, ".gemini", "config", "plugins");
    try {
      for (const p of fs.readdirSync(pluginRoot, { withFileTypes: true })) {
        if (p.isDirectory() && !p.name.startsWith(".")) {
          addRoot(path.join(pluginRoot, p.name, "skills"), `plugin:${p.name}`);
        }
      }
    } catch {}
  }

  return roots;
}

export function clearLocalSkillsCache() {
  skillsCache.clear();
}

export function collectLocalSkills({
  liveCfg = {},
  userHome = os.homedir(),
  isSensitivePathSafe = null,
  forceRefresh = false
} = {}) {
  const cacheKey = `${userHome || ""}|${JSON.stringify(Array.isArray(liveCfg?.skillDirs) ? liveCfg.skillDirs : [])}`;
  const now = Date.now();
  if (!forceRefresh) {
    const cached = skillsCache.get(cacheKey);
    if (cached && now - cached.at < CACHE_TTL_MS) {
      return cached.skills;
    }
  }

  const roots = buildSkillRoots(liveCfg, userHome);
  const skills = [];
  const seenRealFiles = new Set();

  for (const { dir, sourceLabel } of roots) {
    let entries = [];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const e of entries) {
      if (e.name.startsWith(".") || (!e.isDirectory() && !e.isSymbolicLink())) continue;
      const full = path.join(dir, e.name);
      if (e.isSymbolicLink()) {
        try {
          if (!fs.statSync(full).isDirectory()) continue;
        } catch {
          continue;
        }
      }
      const skillFile = path.join(full, "SKILL.md");
      if (!fs.existsSync(skillFile)) continue;

      let realSkill = "";
      try {
        if (fs.lstatSync(skillFile).isSymbolicLink()) continue;
        realSkill = fs.realpathSync(skillFile);
        if (path.basename(realSkill).toLowerCase() !== "skill.md") continue;
        if (isSensitiveResult(isSensitivePathSafe, realSkill)) continue;
      } catch {
        continue;
      }

      const realKey = (process.platform === "win32" || process.platform === "darwin")
        ? realSkill.toLowerCase()
        : realSkill;
      if (seenRealFiles.has(realKey)) continue;
      seenRealFiles.add(realKey);

      const head = readHeadUtf8(realSkill, FRONTMATTER_READ_BYTES);
      const { name, description } = parseFrontmatter(head, e.name);
      skills.push({
        id: `${sourceLabel}/${name}`,
        name,
        description,
        source: dir,
        sourceLabel,
        dir: full,
        path: skillFile
      });
    }
  }

  if (skillsCache.size >= 16) {
    const oldest = skillsCache.keys().next().value;
    if (oldest !== undefined) skillsCache.delete(oldest);
  }
  skillsCache.set(cacheKey, { at: now, skills });
  return skills;
}

function tokenizeQuery(query) {
  return String(query || "")
    .trim()
    .toLowerCase()
    .split(/[\s/_-]+/)
    .filter(Boolean);
}

export function searchLocalSkills({ skills = [], query = "", source = "", limit = 20 } = {}) {
  const cap = Math.max(1, Math.min(60, Number(limit) || 20));
  const srcFilter = String(source || "").trim().toLowerCase();
  const pool = srcFilter
    ? skills.filter((s) => {
        const lbl = String(s.sourceLabel || "").toLowerCase();
        const dir = String(s.source || "").toLowerCase();
        return lbl === srcFilter || lbl.includes(srcFilter) || dir.includes(srcFilter);
      })
    : skills;

  const tokens = tokenizeQuery(query);
  const rawQuery = String(query || "").trim().toLowerCase();

  // Group duplicates by canonical name (preserving root priority order in `pool`)
  const byName = new Map();
  for (const s of pool) {
    const nk = String(s.name || "").toLowerCase();
    if (!byName.has(nk)) byName.set(nk, []);
    byName.get(nk).push(s);
  }

  if (tokens.length === 0) {
    const deduped = [];
    for (const group of byName.values()) {
      const primary = group[0];
      const alsoIn = group.slice(1).map((x) => x.sourceLabel);
      deduped.push({
        id: primary.id,
        name: primary.name,
        source: primary.sourceLabel,
        description: primary.description,
        ...(alsoIn.length ? { alsoIn } : {})
      });
    }
    deduped.sort((a, b) => a.name.localeCompare(b.name));
    return {
      totalIndexed: skills.length,
      uniqueSkills: deduped.length,
      count: Math.min(cap, deduped.length),
      skills: deduped.slice(0, cap)
    };
  }

  const scored = [];
  for (const group of byName.values()) {
    let best = null;
    for (const s of group) {
      const nameLow = String(s.name || "").toLowerCase();
      const idLow = String(s.id || "").toLowerCase();
      const descLow = String(s.description || "").toLowerCase();
      const hay = `${idLow} ${nameLow} ${descLow}`;
      if (!tokens.every((t) => hay.includes(t))) continue;

      let score = 0;
      if (nameLow === rawQuery || idLow === rawQuery) score += 100;
      else if (nameLow.startsWith(rawQuery)) score += 40;
      for (const t of tokens) {
        if (nameLow.includes(t)) score += 20;
        if (descLow.includes(t)) score += 5;
      }
      if (!best || score > best.score) {
        best = { skill: s, score };
      }
    }
    if (best) {
      const alsoIn = group.filter((x) => x !== best.skill).map((x) => x.sourceLabel);
      scored.push({
        score: best.score,
        item: {
          id: best.skill.id,
          name: best.skill.name,
          source: best.skill.sourceLabel,
          description: best.skill.description,
          ...(alsoIn.length ? { alsoIn } : {})
        }
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || a.item.name.localeCompare(b.item.name));
  const sliced = scored.slice(0, cap).map((x) => x.item);
  return {
    totalIndexed: skills.length,
    matchedCount: scored.length,
    count: sliced.length,
    skills: sliced
  };
}

function listCompanionFiles(realSkillDir) {
  const out = [];
  const walk = (curDir, relPrefix, depth) => {
    if (out.length >= MAX_COMPANION_FILES || depth > MAX_COMPANION_DEPTH) return;
    let entries = [];
    try {
      entries = fs.readdirSync(curDir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const e of entries) {
      if (out.length >= MAX_COMPANION_FILES) break;
      if (e.name.startsWith(".") || e.name === "node_modules" || e.isSymbolicLink()) continue;
      const full = path.join(curDir, e.name);
      const relPosix = relPrefix ? `${relPrefix}/${e.name}` : e.name;
      if (e.isDirectory()) {
        walk(full, relPosix, depth + 1);
      } else if (e.isFile()) {
        if (depth === 0 && e.name.toLowerCase() === "skill.md") continue;
        out.push(relPosix);
      }
    }
  };
  walk(realSkillDir, "", 0);
  return out;
}

function readTextFileCapped(filePath, maxChars) {
  const byteCap = Math.min(maxChars * 4, 256 * 1024) + 1024;
  let fd;
  try {
    fd = fs.openSync(filePath, "r");
    const stat = fs.fstatSync(fd);
    const readLen = Math.min(stat.size, byteCap);
    const buf = Buffer.allocUnsafe(readLen);
    let offset = 0;
    while (offset < readLen) {
      const n = fs.readSync(fd, buf, offset, readLen - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = buf.subarray(0, offset);
    const probeLen = Math.min(slice.length, 4096);
    for (let i = 0; i < probeLen; i++) {
      if (slice[i] === 0) {
        return { binary: true, text: "", truncatedByBytes: false };
      }
    }
    return {
      binary: false,
      text: slice.toString("utf8").replace(/^\uFEFF/, ""),
      truncatedByBytes: stat.size > offset
    };
  } finally {
    if (fd !== undefined) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

export function readLocalSkill({
  skills = [],
  name = "",
  file = "",
  maxChars = 16000,
  isSensitivePathSafe = null,
  redactText = (s) => s
} = {}) {
  const wantedRaw = String(name || "").trim();
  if (!wantedRaw) {
    return { ok: false, error: "Skill 'name' is required for action='read'." };
  }
  const wanted = wantedRaw.toLowerCase();
  const wantedSlash = wanted.replace(":", "/");

  const exactNameMatches = skills.filter((s) => String(s.name || "").toLowerCase() === wanted);
  const hit =
    skills.find((s) => String(s.id || "").toLowerCase() === wanted || String(s.id || "").toLowerCase() === wantedSlash) ||
    exactNameMatches[0] ||
    skills.find((s) => String(s.id || "").toLowerCase().includes(wanted) || String(s.name || "").toLowerCase().includes(wanted)) ||
    null;

  if (!hit) {
    const suggestions = searchLocalSkills({ skills, query: wantedRaw, limit: 5 }).skills.map((s) => s.id);
    return {
      ok: false,
      error: `Skill "${wantedRaw}" not found.`,
      ...(suggestions.length ? { suggestions } : {})
    };
  }

  let realSkillDir;
  try {
    realSkillDir = fs.realpathSync(path.dirname(hit.path));
  } catch (err) {
    return { ok: false, error: `Skill directory unreadable: ${err?.message || err}` };
  }

  const relFileRaw = String(file || "").trim();
  const isDefaultSkillMd = !relFileRaw || relFileRaw.toLowerCase() === "skill.md";
  let targetPath = hit.path;
  let effectiveRelFile = "SKILL.md";

  if (!isDefaultSkillMd) {
    if (
      relFileRaw.includes("\0") ||
      relFileRaw.startsWith("/") ||
      relFileRaw.startsWith("\\") ||
      relFileRaw.includes(":") ||
      path.isAbsolute(relFileRaw)
    ) {
      return { ok: false, error: `Access denied: invalid companion file path "${relFileRaw}".` };
    }
    const segs = relFileRaw.split(/[\\/]+/);
    if (segs.some((seg) => seg === "..")) {
      return { ok: false, error: `Access denied: path traversal ("..") is not allowed in "${relFileRaw}".` };
    }
    const candidate = path.resolve(realSkillDir, relFileRaw);
    if (!fs.existsSync(candidate)) {
      return { ok: false, error: `Companion file not found inside skill "${hit.id}": ${relFileRaw}` };
    }
    targetPath = candidate;
    effectiveRelFile = segs.filter(Boolean).join("/");
  }

  let realTarget;
  try {
    const lst = fs.lstatSync(targetPath);
    if (lst.isSymbolicLink()) {
      return { ok: false, error: `Access denied: refusing to read symbolic link "${effectiveRelFile}".` };
    }
    if (!lst.isFile()) {
      return { ok: false, error: `Target is not a regular file: "${effectiveRelFile}".` };
    }
    if (!isPathContainedInDir(targetPath, realSkillDir)) {
      return { ok: false, error: `Access denied: target escapes skill directory "${hit.id}".` };
    }
    realTarget = fs.realpathSync(targetPath);
    if (isDefaultSkillMd && path.basename(realTarget).toLowerCase() !== "skill.md") {
      return { ok: false, error: "Invalid SKILL.md target." };
    }
    if (isSensitiveResult(isSensitivePathSafe, realTarget)) {
      return { ok: false, error: "Access denied: file is inside a blocked sensitive path." };
    }
  } catch (err) {
    return { ok: false, error: `Skill file unreadable: ${err?.message || err}` };
  }

  const cap = Math.max(1000, Math.min(32000, Number(maxChars) || 16000));
  let readRes;
  try {
    readRes = readTextFileCapped(realTarget, cap);
  } catch (err) {
    return { ok: false, error: `Failed to read skill file: ${err?.message || err}` };
  }
  if (readRes.binary) {
    return { ok: false, error: `Refusing to read binary file "${effectiveRelFile}" inside skill "${hit.id}".` };
  }

  const sanitized = typeof redactText === "function" ? redactText(readRes.text) : readRes.text;
  const truncated = readRes.truncatedByBytes || sanitized.length > cap;
  const content = sanitized.length > cap
    ? `${sanitized.slice(0, cap)}\n...[truncated at ${cap} chars]`
    : (readRes.truncatedByBytes ? `${sanitized}\n...[truncated]` : sanitized);

  const companionFiles = listCompanionFiles(realSkillDir);
  const otherSources = exactNameMatches
    .filter((s) => s !== hit)
    .map((s) => s.id);

  return {
    ok: true,
    id: hit.id,
    name: hit.name,
    source: hit.sourceLabel,
    file: effectiveRelFile,
    companionFiles,
    ...(otherSources.length ? { otherSources } : {}),
    truncated,
    content
  };
}
