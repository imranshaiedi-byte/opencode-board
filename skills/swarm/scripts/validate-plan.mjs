#!/usr/bin/env node
// Validates a Swarm plan (ownership conflicts, dependency cycles) and prints parallel waves.
// Usage: node validate-plan.mjs <swarm-plan.json | -> [--json]
import fs from "node:fs";
import process from "node:process";

const argv = process.argv.slice(2);
const asJson = argv.includes("--json");
const planArg = argv.find((a) => a !== "--json");

if (!planArg) {
  console.error("Usage: node validate-plan.mjs <swarm-plan.json | -> [--json]");
  process.exit(2);
}

function fail(errors) {
  if (asJson) {
    console.log(JSON.stringify({ valid: false, errors }, null, 2));
  } else {
    console.error("Swarm plan INVALID:");
    for (const e of errors) console.error(`- ${e}`);
  }
  process.exit(1);
}

let raw;
try {
  raw = planArg === "-" ? fs.readFileSync(0, "utf8") : fs.readFileSync(planArg, "utf8");
} catch (err) {
  fail([`Cannot read plan: ${err?.message || String(err)}`]);
}

let plan;
try {
  plan = JSON.parse(raw);
} catch {
  fail(["Plan is not valid JSON."]);
}

const errors = [];
const isNonEmptyString = (v) => typeof v === "string" && v.trim().length > 0;

if (!plan || typeof plan !== "object" || Array.isArray(plan)) {
  fail(["Plan must be a JSON object."]);
}
if (!isNonEmptyString(plan.goal)) errors.push("goal must be a non-empty string.");

const coordinatorOwns = plan.coordinatorOwns === undefined ? [] : plan.coordinatorOwns;
if (!Array.isArray(coordinatorOwns) || coordinatorOwns.some((p) => !isNonEmptyString(p))) {
  errors.push("coordinatorOwns must be an array of non-empty path/glob strings.");
}

const workstreams = plan.workstreams;
if (!Array.isArray(workstreams) || workstreams.length === 0) {
  errors.push("workstreams must be a non-empty array.");
}

const normalized = [];
const ids = new Set();
for (let i = 0; i < (Array.isArray(workstreams) ? workstreams.length : 0); i++) {
  const ws = workstreams[i];
  const at = `workstreams[${i}]`;
  if (!ws || typeof ws !== "object" || Array.isArray(ws)) {
    errors.push(`${at} must be an object.`);
    continue;
  }
  if (!isNonEmptyString(ws.id)) {
    errors.push(`${at}.id must be a non-empty string.`);
    continue;
  }
  const id = ws.id.trim();
  if (ids.has(id)) errors.push(`Duplicate workstream id: ${id}`);
  ids.add(id);
  if (!isNonEmptyString(ws.deliverable)) errors.push(`${id}: deliverable must be a non-empty string.`);
  if (!Array.isArray(ws.owns) || ws.owns.length === 0 || ws.owns.some((p) => !isNonEmptyString(p))) {
    errors.push(`${id}: owns must be a non-empty array of path/glob strings.`);
  }
  const dependsOn = ws.dependsOn === undefined ? [] : ws.dependsOn;
  if (!Array.isArray(dependsOn) || dependsOn.some((d) => !isNonEmptyString(d))) {
    errors.push(`${id}: dependsOn must be an array of workstream ids.`);
  }
  normalized.push({
    id,
    deliverable: ws.deliverable,
    owns: Array.isArray(ws.owns) ? ws.owns.filter(isNonEmptyString) : [],
    dependsOn: Array.isArray(dependsOn) ? [...new Set(dependsOn.filter(isNonEmptyString))] : [],
  });
}

function normPath(p) {
  return String(p).trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+/g, "/");
}
function normalizedPattern(p) {
  let s = normPath(p);
  while (s.length > 1 && s.endsWith("/")) s = s.slice(0, -1);
  return s.toLowerCase();
}
function hasWildcard(p) {
  return /[*?[\]{}]/.test(p);
}
function escapeRegex(s) {
  return s.replace(/[|\\{}()[\]^$+?.*]/g, "\\$&");
}
function globToRegExp(glob) {
  const g = normalizedPattern(glob);
  let out = "^";
  for (let i = 0; i < g.length; i++) {
    const c = g[i];
    if (c === "*") {
      if (g[i + 1] === "*") {
        i += 1;
        if (g[i + 1] === "/") {
          i += 1;
          out += "(?:.*/)?";
        } else {
          out += ".*";
        }
      } else {
        out += "[^/]*";
      }
    } else if (c === "?") {
      out += "[^/]";
    } else {
      out += escapeRegex(c);
    }
  }
  return new RegExp(out + "$");
}
function patternCoversPath(pattern, literalPath) {
  const re = globToRegExp(pattern);
  const p = normalizedPattern(literalPath);
  return re.test(p) || re.test(p + "/") || re.test(p + "/x");
}
function staticPrefix(p) {
  const hit = p.search(/[*?[\]{}]/);
  const base = hit === -1 ? p : p.slice(0, hit);
  return base.replace(/\/+$/, "");
}
function patternsOverlap(a, b) {
  const pa = normalizedPattern(a);
  const pb = normalizedPattern(b);
  if (pa === pb) return true;
  const wa = hasWildcard(pa);
  const wb = hasWildcard(pb);
  if (!wa && !wb) return false;
  if (!wa && wb) return patternCoversPath(pb, pa);
  if (wa && !wb) return patternCoversPath(pa, pb);
  const sa = staticPrefix(pa);
  const sb = staticPrefix(pb);
  if (!sa || !sb) return true;
  return sa === sb || sa.startsWith(sb + "/") || sb.startsWith(sa + "/");
}

// 1. Write-ownership conflicts (workers + coordinator).
const claims = [];
for (const ws of normalized) {
  for (const pattern of ws.owns) claims.push({ owner: `workstream "${ws.id}"`, pattern });
}
if (Array.isArray(coordinatorOwns)) {
  for (const pattern of coordinatorOwns.filter(isNonEmptyString)) {
    claims.push({ owner: "coordinatorOwns", pattern });
  }
}
const reportedPairs = new Set();
for (let i = 0; i < claims.length; i++) {
  for (let j = i + 1; j < claims.length; j++) {
    const a = claims[i];
    const b = claims[j];
    if (a.owner === b.owner) continue;
    if (patternsOverlap(a.pattern, b.pattern)) {
      const key = [a.owner + ":" + a.pattern, b.owner + ":" + b.pattern].sort().join(" | ");
      if (reportedPairs.has(key)) continue;
      reportedPairs.add(key);
      errors.push(
        `Ownership overlap: ${a.owner} "${a.pattern}" <-> ${b.owner} "${b.pattern}"`,
      );
    }
  }
}

// 2. Dependencies (unknown, self, cycles).
let depsResolvable = true;
for (const ws of normalized) {
  for (const dep of ws.dependsOn) {
    if (dep === ws.id) {
      errors.push(`Workstream "${ws.id}" depends on itself.`);
      depsResolvable = false;
    } else if (!ids.has(dep)) {
      errors.push(`Workstream "${ws.id}" depends on unknown id "${dep}".`);
      depsResolvable = false;
    }
  }
}

let waves = [];
if (depsResolvable && normalized.length > 0) {
  // 3. Parallel waves in topological order.
  const byId = new Map(normalized.map((ws) => [ws.id, ws]));
  const remaining = new Set(ids);
  const done = new Set();
  while (remaining.size > 0) {
    const layer = [...remaining]
      .filter((id) => byId.get(id).dependsOn.every((dep) => done.has(dep)))
      .sort();
    if (layer.length === 0) {
      errors.push(`Dependency cycle among: ${[...remaining].sort().join(", ")}`);
      waves = [];
      break;
    }
    waves.push(layer);
    for (const id of layer) {
      remaining.delete(id);
      done.add(id);
    }
  }
}

if (errors.length === 0) {
  const byId = new Map(normalized.map((ws) => [ws.id, ws]));
  if (asJson) {
    console.log(
      JSON.stringify(
        {
          valid: true,
          goal: plan.goal.trim(),
          waves: waves.map((ids, index) => ({
            wave: index + 1,
            parallel: ids,
            dependsOn: [
              ...new Set(ids.flatMap((id) => byId.get(id).dependsOn)),
            ].sort(),
          })),
          workstreams: normalized,
        },
        null,
        2,
      ),
    );
  } else {
    console.log(`Swarm plan valid: ${normalized.length} workstreams, ${waves.length} wave(s)`);
    console.log(`Goal: ${plan.goal.trim()}`);
    for (let i = 0; i < waves.length; i++) {
      const idsInWave = waves[i];
      const deps = [...new Set(idsInWave.flatMap((id) => byId.get(id).dependsOn))].sort();
      const suffix = deps.length ? ` <- ${deps.join(", ")}` : "";
      const label = i === 0 ? " (parallel)" : "";
      console.log(`Wave ${i + 1}${label}: ${idsInWave.join(", ")}${suffix}`);
    }
  }
  process.exit(0);
}

fail(errors);
