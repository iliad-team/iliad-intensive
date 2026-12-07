#!/usr/bin/env node
/**
 * schedule.mjs — read and validate schedule.yaml, the one hand-kept
 * description of the course: clusters → teaching days → worksheets, each level
 * in taught order.
 *
 * Both build steps load it through here, so there is exactly one parser and one
 * set of error messages. build-content.mjs uses it to stamp each generated page
 * with its cluster and day and to order content/index.json; build-status.mjs
 * uses it as the day roster behind /admin/status.
 *
 * Position is derived from the file's own order — cluster order, then day
 * order, then a day's worksheet order. Nothing in the repo re-sorts it, so what
 * you see in schedule.yaml is what the site presents.
 *
 * Data errors here are FATAL and always one-line fixes. A schedule that half
 * loads is worse than a red build: the site would quietly drop a day, or order
 * a cluster by accident.
 *
 * Usage: import { loadSchedule } — or run it to validate and print the order.
 * `--check` validates without printing the order: the first step of `./run.sh ci`
 * (and so of every CI build), so a bad schedule.yaml fails before anything
 * compiles, with one loud message. It also checks that tex/gen_notebooks.py's
 * own small schedule reader agrees on every worksheet's page URL (the link back
 * each Colab notebook's header carries; docs/NOTEBOOKS.md).
 */
import { readFileSync, existsSync, readdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import YAML from "yaml";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const TEX = path.join(ROOT, "tex");
export const SCHEDULE_FILE = path.join(ROOT, "schedule.yaml");

/** `lead: none` — this day has no lead because nobody teaches it. */
export const LEAD_NONE = "none";

/** Where a day's buildable source is, for a day with no worksheet yet. */
export const SOURCE_KINDS = new Set(["ready", "partial", "missing"]);

export class ScheduleError extends Error {}
const bad = (msg) => { throw new ScheduleError(msg); };

/** Worksheet folders that exist — a slug the schedule names must be one. */
function worksheetsOnDisk() {
  if (!existsSync(TEX)) return new Set();
  return new Set(readdirSync(TEX, { withFileTypes: true })
    .filter((d) => d.isDirectory()
      && (existsSync(path.join(TEX, d.name, "main.tex")) || existsSync(path.join(TEX, d.name, "main.mdx"))))
    .map((d) => d.name));
}

/**
 * @returns {{
 *   clusters: {id: string, label: string, urlSlug: string}[],
 *   days: {code: string, cluster: string, title: string, lead: string|null,
 *          doc: string|null, source: {kind: string, url: string|null, note: string|null},
 *          slidesUrl: string|null, port: "never"|null, worksheets: string[]}[],
 *   bySlug: Map<string, {slug: string, cluster: string, day: string,
 *          position: number, part: number, parts: number}>,
 *   order: string[],
 * }}
 *   `days` is in schedule order (cluster order, then within a cluster), and
 *   `order` is every scheduled slug in curriculum order. `bySlug.position` is
 *   1-based, and is what content/index.json sorts by. `part` is a worksheet's
 *   1-based place within its own day and `parts` is how many worksheets that day
 *   has, which is what lets a multi-part day read as D.3.1, D.3.2 on the site
 *   (see dayCode() in src/lib/clusters.ts). The day code itself stays plain.
 */
export function loadSchedule() {
  if (!existsSync(SCHEDULE_FILE)) {
    bad("missing schedule.yaml — the curriculum order (clusters → days → worksheets)");
  }
  let doc;
  try {
    doc = YAML.parse(readFileSync(SCHEDULE_FILE, "utf8"));
  } catch (e) {
    bad(`schedule.yaml is not valid YAML: ${String(e.message).split("\n")[0]}`);
  }
  if (!doc || !Array.isArray(doc.clusters) || doc.clusters.length === 0) {
    bad("schedule.yaml must be a `clusters:` list with at least one cluster");
  }

  const onDisk = worksheetsOnDisk();
  const clusters = [];
  const days = [];
  const bySlug = new Map();
  const order = [];
  const seenId = new Set();
  const seenUrlSlug = new Set();
  const seenCode = new Set();

  for (const [ci, c] of doc.clusters.entries()) {
    const where = `schedule.yaml: clusters[${ci}]`;
    for (const k of ["id", "label", "urlSlug"]) {
      if (!c?.[k]) bad(`${where} is missing required key \`${k}\``);
    }
    const id = String(c.id);
    const urlSlug = String(c.urlSlug);
    if (seenId.has(id)) bad(`${where}: duplicate cluster id "${id}"`);
    if (seenUrlSlug.has(urlSlug)) bad(`${where}: duplicate urlSlug "${urlSlug}" — it is a URL path segment, so it must be unique`);
    // Worksheets live at /<urlSlug>/<slug>, so a cluster called "admin" would
    // put one at /admin/status. Next resolves the static route first, meaning
    // the *worksheet* silently becomes unreachable — a confusing failure to
    // debug, and free to rule out here.
    if (urlSlug === "admin") {
      bad(`${where}: urlSlug "admin" collides with the /admin/status page — ` +
          "rename it (a worksheet under it would be unreachable)");
    }
    seenId.add(id);
    seenUrlSlug.add(urlSlug);
    clusters.push({ id, label: String(c.label), urlSlug });

    if (c.days === undefined || c.days === null) continue;
    if (!Array.isArray(c.days)) bad(`${where}: \`days\` must be a list`);
    for (const [di, d] of c.days.entries()) {
      const dWhere = `schedule.yaml: cluster ${id} days[${di}]`;
      // `port: never` marks a day that is deliberately not ported (taught from
      // the Doc / hosted PDFs), so `source` — where the buildable source for a
      // future port lives — is meaningless for it and must be absent.
      if (d?.port !== undefined && d.port !== "never") {
        bad(`${dWhere}: port: "${d.port}" — the only value is \`never\` (omit the key for a day that will be ported)`);
      }
      const neverPort = d?.port === "never";
      const required = neverPort ? ["code", "title", "lead"] : ["code", "title", "lead", "source"];
      for (const k of required) {
        if (!d?.[k]) bad(`${dWhere} is missing required key \`${k}\``);
      }
      const code = String(d.code);
      // `lead` stays required, so a day nobody teaches has to SAY so: `none`
      // is the only way to have no lead, and it reads as a decision rather
      // than an omission (day 0, the prerequisites page, is the one today).
      // A blank or missing value is still an error — it is indistinguishable
      // from having forgotten to fill it in.
      const lead = String(d.lead);
      if (seenCode.has(code)) bad(`${dWhere}: duplicate day code "${code}"`);
      seenCode.add(code);
      // The code carries the cluster, and the page groups by it — a day filed
      // under the wrong cluster would sort into the wrong block on the site.
      const implied = code.split(".")[0];
      if (implied !== id) {
        bad(`${dWhere}: day code "${code}" implies cluster "${implied}" but it is listed under cluster "${id}"`);
      }
      if (neverPort) {
        if (d.source !== undefined) {
          bad(`${dWhere}: \`source\` contradicts \`port: never\` — drop one (source says a port is awaited, port: never says none ever will be)`);
        }
        if (d.sourceUrl !== undefined) {
          bad(`${dWhere}: \`sourceUrl\` contradicts \`port: never\` — nothing is awaiting porting`);
        }
        if (Array.isArray(d.worksheets) && d.worksheets.length) {
          bad(`${dWhere}: day ${code} lists worksheets but is marked \`port: never\` — remove the flag (the day has been ported after all) or the worksheets`);
        }
      } else if (!SOURCE_KINDS.has(d.source)) {
        bad(`${dWhere}: source: "${d.source}" — must be one of ${[...SOURCE_KINDS].join(", ")}`);
      }
      let sheets = [];
      if (d.worksheets !== undefined && d.worksheets !== null) {
        if (!Array.isArray(d.worksheets)) bad(`${dWhere}: \`worksheets\` must be a list of slugs`);
        sheets = d.worksheets.map(String);
      }
      for (const [i, slug] of sheets.entries()) {
        if (!onDisk.has(slug)) {
          bad(`${dWhere}: worksheet "${slug}" has no tex/${slug}/main.tex or main.mdx — ` +
              `fix the slug, or drop it until the material is ported (worksheets present: ${[...onDisk].sort().join(", ")})`);
        }
        const already = bySlug.get(slug);
        if (already) {
          bad(`${dWhere}: worksheet "${slug}" is already listed under day ${already.day} — ` +
              "a worksheet belongs to exactly one day");
        }
        bySlug.set(slug, {
          slug, cluster: id, day: code, position: order.length + 1,
          part: i + 1, parts: sheets.length,
        });
        order.push(slug);
      }
      days.push({
        code,
        cluster: id,
        title: String(d.title),
        lead: lead === LEAD_NONE ? null : lead,
        doc: d.doc ? String(d.doc) : null,   // Mega Doc tab; optional, newer days have none
        source: { kind: neverPort ? "never" : d.source, url: d.sourceUrl ?? null, note: d.note ?? null },
        slidesUrl: d.slides ?? null,   // day-level fallback deck (hosted elsewhere)
        port: neverPort ? "never" : null,
        worksheets: sheets,
      });
    }
  }

  return { clusters, days, bySlug, order };
}

/**
 * tex/gen_notebooks.py reads schedule.yaml with a few lines of its own (it stays
 * standard-library only), to link each notebook back to its page. Compare its
 * slug → page path table with this parser's; returns the disagreements. No
 * python3 on PATH: skipped with a note (every CI runner has it).
 */
function notebookReaderDisagreements(s) {
  const r = spawnSync("python3", [path.join(ROOT, "tex", "gen_notebooks.py"), "--page-map"], { encoding: "utf8" });
  if (r.error) return { skipped: "python3 not found — notebook page-link check skipped" };
  if (r.status !== 0) return { problems: [`tex/gen_notebooks.py --page-map failed: ${(r.stderr || r.stdout).trim()}`] };
  const theirs = JSON.parse(r.stdout);
  const urlSlug = Object.fromEntries(s.clusters.map((c) => [c.id, c.urlSlug]));
  const problems = [];
  for (const [slug, v] of s.bySlug) {
    const want = `/${urlSlug[v.cluster]}/${slug}/`;
    if (theirs[slug] !== want) problems.push(`${slug}: schedule.mjs says ${want}, gen_notebooks.py says ${theirs[slug] ?? "(not found)"}`);
  }
  for (const slug of Object.keys(theirs)) if (!s.bySlug.has(slug)) problems.push(`${slug}: only gen_notebooks.py sees it`);
  return { problems };
}

// CLI: validate and print the curriculum order — what the site will present.
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--check")) {
    const loud = (lines) => {
      console.error(["", "✗✗✗ schedule.yaml check failed — nothing was built", ...lines.map((l) => `    ${l}`), ""].join("\n"));
      process.exit(1);
    };
    let s;
    try {
      s = loadSchedule();
    } catch (e) {
      loud([e instanceof ScheduleError ? e.message : String(e)]);
    }
    const nb = notebookReaderDisagreements(s);
    if (nb.problems?.length) {
      loud([
        "tex/gen_notebooks.py reads schedule.yaml differently from scripts/schedule.mjs,",
        "so a notebook's header would link the wrong page. Fix schedule_pages() there:",
        ...nb.problems,
      ]);
    }
    console.log(`✓ schedule.yaml: ${s.clusters.length} clusters, ${s.days.length} days, ${s.order.length} worksheets`
      + (nb.skipped ? ` (${nb.skipped})` : ""));
    process.exit(0);
  }
  try {
    const s = loadSchedule();
    for (const c of s.clusters) {
      console.log(`${c.label}  (/${c.urlSlug}/)`);
      for (const d of s.days.filter((d) => d.cluster === c.id)) {
        // A day taught in several parts prints each with the code the site
        // displays (D.3.1, D.3.2), so the numbering is checkable here rather
        // than only in a built page.
        const sheets = d.worksheets.length
          ? d.worksheets
              .map((w) => (d.worksheets.length > 1 ? `${d.code}.${s.bySlug.get(w).part} ${w}` : w))
              .join(d.worksheets.length > 1 ? "\n       " : ", ")
          : d.port === "never" ? "— not for porting" : `— not ported (${d.source.kind})`;
        console.log(`  ${d.code.padEnd(4)} ${d.title}\n       ${sheets}`);
      }
    }
    console.log(`\nschedule.yaml ok: ${s.clusters.length} clusters, ${s.days.length} days, ${s.order.length} worksheets`);
  } catch (e) {
    console.error(e instanceof ScheduleError ? `✗ ${e.message}` : e);
    process.exit(1);
  }
}
