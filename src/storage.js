// SHP Dashboard — shared storage (Supabase), with safety rails.
//
// SAFETY HISTORY (do not simplify):
//  - The original version could destroy the shared dataset: if loadModel() failed for any reason,
//    the app kept its EMPTY starting model, marked itself "loaded", and then saved that empty model
//    over everyone's real data. One failed read = total data loss.
//  - A later version hardcoded the JSON column as "payload" and broke on tables using another name.
// So: the JSON column is DISCOVERED at runtime, reads throw loudly instead of returning null, and
// an empty model can never overwrite a populated record.

import { createClient } from "@supabase/supabase-js";

const URL = import.meta.env.VITE_SUPABASE_URL;
const KEY = import.meta.env.VITE_SUPABASE_ANON_KEY;
const TABLE = "dashboard_state";
// VITE_MODEL_ROW points a local preview at the 'shp-test' scratch row the Python writer fills.
// Any row other than shp-main is READ-ONLY: a preview must never save, back up or prune backups.
const MAIN_ID = import.meta.env.VITE_MODEL_ROW || "shp-main";
const PREVIEW = MAIN_ID !== "shp-main";
const MAX_BACKUPS = 12;

// Column names seen across setups; the real one is detected on first use.
const CANDIDATES = ["payload", "state", "data", "model", "json", "content", "value", "doc"];
const META_COLS = ["id", "created_at", "updated_at", "inserted_at"];

const client = (URL && KEY) ? createClient(URL, KEY) : null;
export const isConfigured = () => !!client;

let COL = null;
/** Find which column actually holds the JSON, so we never depend on one hardcoded name. */
async function detectColumn() {
  if (COL) return COL;
  if (!client) throw new Error("Supabase not configured");
  // 1) Read a row and look at its keys — most reliable.
  const probe = await client.from(TABLE).select("*").limit(1);
  if (!probe.error && probe.data && probe.data.length) {
    const keys = Object.keys(probe.data[0]).filter((k) => !META_COLS.includes(k));
    if (keys.length) { COL = keys[0]; return COL; }
  }
  // 2) Table empty (or select * blocked): try each candidate until one doesn't error.
  for (const c of CANDIDATES) {
    const t = await client.from(TABLE).select(`id, ${c}`).limit(1);
    if (!t.error) { COL = c; return COL; }
  }
  throw new Error(`Could not find the JSON column on "${TABLE}". Columns tried: ${CANDIDATES.join(", ")}`);
}
export async function detectedColumn() { try { return await detectColumn(); } catch { return null; } }

const parse = (v) => { if (v == null) return null; try { return typeof v === "string" ? JSON.parse(v) : v; } catch { throw new Error("stored payload was unreadable"); } };

/** Does this model actually contain anything worth keeping? */
export function modelHasData(m) {
  if (!m || typeof m !== "object") return false;
  for (const p of Object.values(m.properties || {})) {
    if (!p) continue;
    if (Object.keys(p.monthly || {}).length) return true;
    if (Object.keys(p.channelMonthly || {}).length) return true;
    if (p.snapshot) return true;
  }
  if ((m.events || []).length) return true;
  if (Object.keys(m.ads || {}).length) return true;
  if (m.roster && Object.keys(m.roster).length) return true;
  return false;
}

// --- stale-save protection ---------------------------------------------------------------
// On 2026-11-24 a tab holding yesterday's model saved it over the daily Python write. So a save only
// lands if the record's updated_at is still the one this tab last read or wrote. The check is part of
// the UPDATE itself: reading first and writing after would leave the same gap open.
// Every writer must therefore bump updated_at (the Python writer already does).
let version;              // updated_at this tab is based on; undefined = no record when we loaded
let stale = false;        // once true, this tab never saves again until reloaded
let queue = Promise.resolve();
const synced = new WeakSet(); // model objects that came straight from the database: nothing to save

const now = () => new Date().toISOString();
const sameVersion = (q, v) => (v === null ? q.is("updated_at", null) : q.eq("updated_at", v));
const enqueue = (fn) => { const run = queue.then(fn, fn); queue = run.catch(() => {}); return run; };

async function readMain(col) {
  const { data, error } = await client.from(TABLE).select(`id, updated_at, ${col}`).eq("id", MAIN_ID).maybeSingle();
  if (error) throw new Error("loadModel failed: " + error.message);
  return data;
}

/**
 * Returns the stored model, or null if no record exists yet.
 * THROWS if the database can't be reached — callers must treat that as "unknown", never "empty".
 */
export async function loadModel() {
  if (!client) return null; // not configured: browser-only mode
  const col = await detectColumn();
  const data = await readMain(col);
  if (!data) return null; // genuinely no record yet
  const model = parse(data[col]);
  version = data.updated_at ?? null;
  if (model && typeof model === "object") synced.add(model);
  return model;
}

/** True if someone else has saved since this tab last read or wrote. Queued behind our own saves. */
export function hasNewerData() {
  return enqueue(async () => {
    if (!client || PREVIEW || version === undefined) return false;
    const { data, error } = await client.from(TABLE).select("updated_at").eq("id", MAIN_ID).maybeSingle();
    if (error || !data) return false;
    if ((data.updated_at ?? null) !== version) stale = true;
    return stale;
  });
}

/** Save the model, one save at a time. Refuses to wipe good data or to overwrite newer data. */
export async function saveModel(model, opts = {}) {
  if (!client) return { ok: false, reason: "not-configured" };
  if (PREVIEW) return { ok: false, reason: "preview-read-only" };
  if (synced.has(model)) return { ok: true, unchanged: true, stale }; // just loaded or restored, not an edit
  return enqueue(() => doSave(model, opts));
}

async function doSave(model, opts) {
  if (stale) return { ok: false, reason: "stale" };
  let col, current;
  try { col = await detectColumn(); current = await readMain(col); } catch (e) { return { ok: false, reason: e.message }; }

  if (current && (current.updated_at ?? null) !== version) { stale = true; return { ok: false, reason: "stale" }; }
  if (!current && version !== undefined) { stale = true; return { ok: false, reason: "stale" }; }

  if (!modelHasData(model) && !opts.allowEmpty) {
    let existing = null;
    try { existing = current && parse(current[col]); } catch { return { ok: false, reason: "guard-load-failed" }; }
    if (modelHasData(existing)) {
      console.warn("saveModel BLOCKED: refusing to overwrite existing data with an empty model.");
      return { ok: false, reason: "blocked-empty-overwrite" };
    }
  }

  if (current && modelHasData(model)) { try { await writeBackup(col, current); } catch { /* best effort */ } }

  const row = { updated_at: now() };
  row[col] = JSON.stringify({ ...model, lastUpdated: now() });
  const res = current
    ? await sameVersion(client.from(TABLE).update(row).eq("id", MAIN_ID), version).select("updated_at")
    : await client.from(TABLE).insert({ id: MAIN_ID, ...row }).select("updated_at");
  // 23505: another tab created the record first
  if (res.error) { if (res.error.code === "23505") { stale = true; return { ok: false, reason: "stale" }; } return { ok: false, reason: res.error.message }; }
  if (!res.data || !res.data.length) { stale = true; return { ok: false, reason: "stale" }; }
  version = res.data[0].updated_at ?? null;
  pruneBackups().catch(() => {}); // never hold a save open for cleanup
  return { ok: true };
}

async function writeBackup(col, data) {
  if (data[col] == null) return;
  let cur; try { cur = parse(data[col]); } catch { return; }
  if (!modelHasData(cur)) return;
  const row = { id: "backup-" + now().replace(/[:.]/g, "-") };
  row[col] = JSON.stringify(cur);
  await client.from(TABLE).upsert(row, { onConflict: "id" });
}

export async function listBackups() {
  if (!client) return [];
  const { data, error } = await client.from(TABLE).select("id").like("id", "backup-%");
  if (error || !data) return [];
  return data.map((r) => r.id).sort().reverse();
}

async function pruneBackups() {
  const ids = await listBackups();
  for (const id of ids.slice(MAX_BACKUPS)) {
    const { data, error } = await client.from(TABLE).delete().eq("id", id).select("id");
    if (error || !data || !data.length) return; // deletes are not taking effect; don't send hundreds more
  }
}

/** Deliberate replace of the shared record, so it is not subject to the stale check. */
export async function restoreBackup(id) {
  if (!client) throw new Error("not configured");
  if (PREVIEW) throw new Error("preview is read-only");
  return enqueue(async () => {
    const col = await detectColumn();
    const { data, error } = await client.from(TABLE).select(`id, ${col}`).eq("id", id).maybeSingle();
    if (error || !data) throw new Error("backup not found");
    const model = parse(data[col]);
    const row = { id: MAIN_ID, updated_at: now() }; row[col] = JSON.stringify(model);
    const up = await client.from(TABLE).upsert(row, { onConflict: "id" }).select("updated_at");
    if (up.error) throw new Error(up.error.message);
    version = up.data?.[0]?.updated_at ?? row.updated_at;
    stale = false;
    if (model && typeof model === "object") synced.add(model);
    return model;
  });
}
