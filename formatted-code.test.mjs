// 11 DEC: Formatted code. The order's choice (os_queue.formatted_code, default
// false) rides the dispatch body only when true and is written into the
// engine's spec.json as formattedCode, beside darkMode. A database without the
// column keeps dispatching every order exactly as before.
// Run: node formatted-code.test.mjs
import { readFileSync } from "node:fs";
import { createQueueRunner, readWithOptionalColumns, isMissingFormattedCodeColumn, isMissingEngineColumn } from "./queue-runner.js";

let pass = 0, fail = 0;
function eq(name, expected, actual) {
  const e = JSON.stringify(expected), a = JSON.stringify(actual);
  if (e === a) { pass++; console.log("PASS " + name); }
  else { fail++; console.log("FAIL " + name + "\n  expected: " + e + "\n  actual:   " + a); }
}

const row = (o = {}) => ({
  id: o.id ?? "r1", order_id: o.order_id ?? "OF-1", uploaded_at: "2026-12-11T00:00:00.000Z", status: "pending",
  tat_hours: 24, manual_rank: null, effective_deadline: null, locked: false, locked_at: null, job_id: null,
  figma_url: "https://figma.com/file/x", esp: "none", dark_mode: false, lead_user_id: "lead-1", org_id: null,
  ...("engine" in o ? { engine: o.engine } : { engine: "TOPAZ" }),
  ...("formatted_code" in o ? { formatted_code: o.formatted_code } : {}),
});

// A fake database that honours the select list: a select naming a column in
// `absent` is answered as PostgREST answers it (42703, no rows).
function fakeDb(rows, absent = []) {
  const selects = [];
  function from(table) {
    const q = { op: "select", cols: "*", patch: null, filters: [] };
    const run = (single) => {
      if (q.op === "select") {
        selects.push(q.cols);
        const missing = absent.find((c) => new RegExp("\\b" + c + "\\b").test(q.cols));
        if (missing) return { data: null, error: { code: "42703", message: `column os_queue.${missing} does not exist` } };
      }
      const hit = (table === "os_queue" ? rows : []).filter((r) => q.filters.every(([op, c, v]) => op === "eq" ? r[c] === v : op === "in" ? v.includes(r[c]) : true));
      if (q.op === "update") for (const r of hit) Object.assign(r, q.patch);
      const keep = q.cols === "*" ? null : q.cols.split(",").map((c) => c.trim());
      const data = hit.map((r) => keep ? Object.fromEntries(keep.filter((k) => k in r).map((k) => [k, r[k]])) : { ...r });
      return single ? { data: data[0] ?? null, error: null } : { data, error: null };
    };
    const api = {
      select(c) { if (q.op === "select" && typeof c === "string") q.cols = c; return api; },
      update(p) { q.op = "update"; q.patch = p; return api; },
      upsert() { return Promise.resolve({ error: null }); },
      insert() { return Promise.resolve({ error: null }); },
      eq(c, v) { q.filters.push(["eq", c, v]); return api; },
      in(c, v) { q.filters.push(["in", c, v]); return api; },
      is() { return api; }, not() { return api; }, order() { return api; }, limit() { return api; }, gte() { return api; }, lte() { return api; }, lt() { return api; },
      maybeSingle() { return Promise.resolve(run(true)); },
      single() { return Promise.resolve(run(true)); },
      then(res, rej) { return Promise.resolve(run(false)).then(res, rej); },
    };
    return api;
  }
  return { db: { from }, selects };
}

async function dispatchOnce(rows, absent = []) {
  const { db, selects } = fakeDb(rows, absent);
  const logs = [];
  let body = null;
  const runner = createQueueRunner({
    supabaseAdmin: db,
    startFigmaJobAsync: async (a) => { body = a.body; return { jobId: "job-1" }; },
    log: (level, msg, meta) => logs.push({ level, msg, meta }),
    env: { RUNNER_ENABLED: "true" },
  });
  const result = await runner.tick();
  return { result, body, logs, selects };
}

// F1 to F2: the column present.
{
  const on = await dispatchOnce([row({ formatted_code: true })]);
  eq("F1 a row that asked for Formatted code dispatches formattedCode: true", true, on.body && on.body.formattedCode);
  eq("F1b the runner asks for formatted_code in its select", true, on.selects.some((c) => /\bformatted_code\b/.test(c)));
  const off = await dispatchOnce([row({ formatted_code: false })]);
  eq("F2 a row that did not ask sends no formattedCode key", false, off.body ? "formattedCode" in off.body : "no body");
  const old = await dispatchOnce([row({})]);
  eq("F2b ...and its body equals a row from before the column, key for key", JSON.stringify(old.body), JSON.stringify(off.body));
  eq("F2c the engine choice still rides as before", "TOPAZ", off.body && off.body.engine);
}

// F3 to F4: databases without the column(s) keep dispatching.
{
  const r = await dispatchOnce([row({})], ["formatted_code"]);
  eq("F3 no formatted_code column: the order still dispatches", "OF-1", r.result.dispatched);
  eq("F3b ...with no formattedCode key", false, r.body ? "formattedCode" in r.body : "no body");
  eq("F3c ...and the engine choice still rides", "TOPAZ", r.body && r.body.engine);
  eq("F3d ...and it says so once, naming formatted_code", 1, r.logs.filter((l) => /no formatted_code column/.test(l.msg)).length);
  const both = await dispatchOnce([row({})], ["formatted_code", "engine"]);
  eq("F4 neither column: the order still dispatches", "OF-1", both.result.dispatched);
  eq("F4b ...with no engine key and no formattedCode key", [false, false], both.body ? ["engine" in both.body, "formattedCode" in both.body] : "no body");
  eq("F4c ...and the run 18 warning keeps its exact words", 1, both.logs.filter((l) => /no engine column/.test(l.msg)).length);
}

// F5: readWithOptionalColumns passes a real error through untouched.
{
  const real = { code: "57014", message: "canceling statement due to statement timeout" };
  const r = await readWithOptionalColumns(async () => ({ data: null, error: real }));
  eq("F5 a real error is not mistaken for a missing column", real.message, r.error && r.error.message);
  eq("F5b ...and no column is reported missing", null, r.missing);
  eq("F5c the two column tests never confuse each other", [false, false],
    [isMissingFormattedCodeColumn({ code: "42703", message: "column os_queue.engine does not exist" }), isMissingEngineColumn({ code: "42703", message: "column os_queue.formatted_code does not exist" })]);
}

// F6: the handler writes formattedCode into the spec the engine receives.
{
  const srv = readFileSync(new URL("./server.js", import.meta.url), "utf8").replace(/\r\n/g, "\n");
  eq("F6 the handler reads formattedCode from the body", true, /const \{ figmaUrl, emailWidth, primaryFont, secondaryFont, espPlatform, darkMode, formattedCode \} = req\.body;/.test(srv));
  const dm = srv.indexOf("designSpec.darkMode = resolvedDarkMode;");
  const fc = srv.indexOf('designSpec.formattedCode = (formattedCode === true || formattedCode === "true");');
  eq("F6b designSpec.formattedCode is set, right after designSpec.darkMode", true, dm > 0 && fc > dm && fc - dm < 600);
  eq("F6c designSpec is what the engine receives as its spec", true, /\bspec: designSpec,/.test(srv));
  const resolve = (v) => (v === true || v === "true");
  eq("F6d only true or \"true\" asks for it; everything else is false", [true, true, false, false, false, false],
    [true, "true", false, undefined, "yes", 1].map(resolve));
}

console.log(`\n${pass} passed, ${fail} failed`);
if (fail) process.exit(1);
console.log("ALL PASS");
