import { beforeEach, expect, test, vi } from "vitest";

// In-memory stand-in for the one Supabase table.
let rows, beforeUpdate, deletes, clock;
const iso = () => "2026-11-24T14:00:" + String(clock++).padStart(2, "0") + "+00:00";
function from() {
  const f = []; let op = "select", body;
  const hit = (r) => f.every((t) => t(r));
  const exec = async () => {
    if (op === "update" && beforeUpdate) { const h = beforeUpdate; beforeUpdate = null; h(); }
    if (op === "delete") { deletes++; return { data: [], error: null }; } // blocked, like production
    if (op === "upsert" || op === "insert") {
      if (op === "insert" && rows.some((r) => r.id === body.id)) return { error: { code: "23505", message: "dup" } };
      const old = rows.find((r) => r.id === body.id);
      const r = old ? Object.assign(old, body) : (rows.push({ ...body }), rows[rows.length - 1]);
      return { data: [{ ...r }], error: null };
    }
    const m = rows.filter(hit);
    if (op === "update") m.forEach((r) => Object.assign(r, body));
    return { data: m.map((r) => ({ ...r })), error: null };
  };
  const q = {
    select: () => q, limit: () => q,
    update: (b) => { op = "update"; body = b; return q; }, upsert: (b) => { op = "upsert"; body = b; return q; },
    insert: (b) => { op = "insert"; body = b; return q; }, delete: () => { op = "delete"; return q; },
    eq: (c, v) => { f.push((r) => r[c] === v); return q; }, is: (c) => { f.push((r) => r[c] == null); return q; },
    like: (c, v) => { f.push((r) => r[c].startsWith(v.replace("%", ""))); return q; },
    maybeSingle: async () => { const r = await exec(); return { ...r, data: r.data[0] || null }; },
    then: (a, b) => exec().then(a, b),
  };
  return q;
}
vi.mock("@supabase/supabase-js", () => ({ createClient: () => ({ from }) }));

const mk = (v) => ({ properties: { soma: { monthly: { "2026-11": { gross: v } } } } });
const main = () => rows.find((r) => r.id === "shp-main");
const gross = () => JSON.parse(main().model).properties.soma.monthly["2026-11"].gross;
const pyWrite = (v) => { main().model = JSON.stringify(mk(v)); main().updated_at = iso(); };
let st;
beforeEach(async () => {
  vi.stubEnv("VITE_SUPABASE_URL", "http://x"); vi.stubEnv("VITE_SUPABASE_ANON_KEY", "k"); vi.stubEnv("VITE_MODEL_ROW", "");
  vi.resetModules(); clock = 10; beforeUpdate = null; deletes = 0;
  rows = [{ id: "shp-main", model: JSON.stringify(mk(1)), updated_at: iso() }];
  st = await import("./storage");
});

test("opening the page writes nothing", async () => {
  const m = await st.loadModel();
  expect((await st.saveModel(m)).unchanged).toBe(true);
  expect(rows.length).toBe(1);
});
test("edits save, back to back", async () => {
  await st.loadModel();
  const r = await Promise.all([st.saveModel(mk(2)), st.saveModel(mk(3))]);
  expect(r.every((x) => x.ok)).toBe(true);
  expect(gross()).toBe(3);
  expect(await st.hasNewerData()).toBe(false);
});
test("a stale tab cannot overwrite the daily write, now or later", async () => {
  await st.loadModel(); pyWrite(116602);
  expect((await st.saveModel(mk(2))).reason).toBe("stale");
  expect((await st.saveModel(mk(3))).reason).toBe("stale");
  expect(gross()).toBe(116602);
});
test("the daily write landing mid-save wins (the 2026-11-24 race)", async () => {
  await st.loadModel(); beforeUpdate = () => pyWrite(116602);
  expect((await st.saveModel(mk(2))).reason).toBe("stale");
  expect(gross()).toBe(116602);
});
test("focus check notices newer data", async () => {
  await st.loadModel(); pyWrite(5);
  expect(await st.hasNewerData()).toBe(true);
});
test("unlocking editing on a stale tab does not report it as current", async () => {
  const m = await st.loadModel(); pyWrite(5); await st.hasNewerData();
  expect((await st.saveModel(m)).stale).toBe(true);
});
test("restore works from a stale tab and edits save afterwards", async () => {
  rows.push({ id: "backup-1", model: JSON.stringify(mk(9)) });
  await st.loadModel(); pyWrite(5); await st.hasNewerData();
  const m = await st.restoreBackup("backup-1");
  expect(gross()).toBe(9);
  expect((await st.saveModel(m)).unchanged).toBe(true);
  expect((await st.saveModel(mk(10))).ok).toBe(true);
});
test("empty model still cannot wipe data", async () => {
  await st.loadModel();
  expect((await st.saveModel({ properties: {} })).reason).toBe("blocked-empty-overwrite");
});
test("first ever save creates the record", async () => {
  rows = [{ id: "backup-0", model: "{}" }]; // another row, so the column can be detected
  expect(await st.loadModel()).toBe(null);
  expect((await st.saveModel(mk(1))).ok).toBe(true);
  expect(gross()).toBe(1);
});
test("cleanup gives up after one delete that does nothing", async () => {
  for (let i = 0; i < 50; i++) rows.push({ id: "backup-" + (1000 + i), model: "{}" });
  await st.loadModel(); await st.saveModel(mk(2)); await new Promise((r) => setTimeout(r, 20));
  expect(deletes).toBe(1);
});
