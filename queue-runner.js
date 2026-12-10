/**
 * queue-runner.js — server-side headless queue runner (Railway).
 * -----------------------------------------------------------------------------
 * Moves the /os OsShell.tsx browser runner into the always-on backend. Drains
 * os_queue one order at a time, using supabaseAdmin (SERVICE_ROLE, bypasses RLS)
 * and the SAME priority engine the UI uses (queue-priority.js).
 *
 * ★ THAT ENGINE IS NOW FIFO. The order queued first is dispatched first;
 * `manual_rank` is the one human override; a row already `processing` holds
 * position one. Buffered deadlines, the fairness lock and the §3b barrier are
 * gone from BOTH copies — see the header of queue-priority.js for why. This file
 * changed in exactly two ways: it stopped passing a `newlyLocking` array into the
 * plan, and it stopped persisting `locked`/`locked_at` back to os_queue. No
 * column was dropped and the claim/dispatch/settle path is untouched.
 *
 * SHIPPED DARK: nothing runs unless RUNNER_ENABLED === "true". createQueueRunner
 * is always constructed (so the /runner/status + /queue/run-next routes have an
 * object to talk to), but start() no-ops when disabled — behaviour is unchanged.
 *
 * Does NOT touch the bridge, cc-runner, the PDF pipeline, figma-parser, or the
 * generation logic. It only ORCHESTRATES: pick → atomic-claim → dispatch (via the
 * existing async path, in-process) → watch maveloper_jobs → settle os_queue.
 *
 * Status vocabulary map (maveloper_jobs → os_queue):
 *   running   → processing
 *   completed → delivered
 *   failed    → failed
 *   pending   → (still pending/processing; leave in flight)
 */

import { timingSafeEqual } from 'node:crypto';
import { computeQueuePlan } from './queue-priority.js';
// ★ The org-id normaliser lives WITH the resolver that consumes it, not as a
// second copy here. One regex in four places is the defect asset-refs.js was
// written to end, and an org-id rule that drifts between the producer and the
// consumer reintroduces the "null" string bug on whichever side falls behind.
import { normalisedOrgId as normaliseOrgId } from './figma-credential.js';
import { normalisedUserId } from './figma-oauth.js';
// RUN 17: what a client reads on a failed order, in one place (order-words.js).
import { plainReason, tookTooLong, ENGINE_LOST } from './order-words.js';

// ── RUN 19: AN ORDER THAT MEETS AN ENGINE UPDATE IS SENT AGAIN ───────────────
// The TOPAZ-3 engine drains when Cloud Run stops an instance, and says so in two
// ways (bridge-server.mjs, topaz3-sp cd03753f):
//   S-DRAIN  a POST /generate after SIGTERM is answered 503, Retry-After: 5,
//            {"status":"draining",...,"engineDraining":true}; nothing is built.
//   S-STOP   a build that cannot finish in the drain window gets ONE callback
//            { error, exitCode:null, signal:"SIGTERM", engineStopped:true, ... }.
// The bounds live HERE, read once from the environment (server.js imports them).
export function engineUpdateLimits(env = {}) {
  const int = (v, d) => {
    if (v === undefined || v === null || String(v).trim() === '') return d;
    const n = Number(v);
    return Number.isInteger(n) && n >= 0 ? n : d;
  };
  return {
    drainResendMax: int(env.DRAIN_RESEND_MAX, 3),       // D2: re-sends per dispatch after S-DRAIN
    stopRedispatchMax: int(env.STOP_REDISPATCH_MAX, 2), // D4: re-sends per order after S-STOP
  };
}

/** D1: S-DRAIN is a 503 whose JSON body says engineDraining true (or status "draining"). Nothing else is. */
export function isDrainAnswer(status, text) {
  if (status !== 503) return false;
  try {
    const b = JSON.parse(String(text || ''));
    return Boolean(b && typeof b === 'object' && (b.engineDraining === true || b.status === 'draining'));
  } catch {
    return false;
  }
}

/** D2: an integer Retry-After in seconds; absent, unreadable or below 1 means 5; above 30 means 30. */
export function retryAfterSeconds(header) {
  const s = String(header ?? '').trim();
  if (!/^\d+$/.test(s)) return 5;
  const n = Number(s);
  if (n < 1) return 5;
  return Math.min(n, 30);
}

// The active rows' columns, as they have always been. RUN 18 asks for `engine`
// on top of them (section C), and falls back to exactly this list on a
// database without that column.
const ACTIVE_COLUMNS = 'id,order_id,org_id,tat_hours,uploaded_at,status,lead_user_id,manual_rank,effective_deadline,locked,locked_at,figma_url,esp,dark_mode,job_id';
// Undefined column (42703), named as os_queue.engine. Anything else is a real
// failure and keeps today's handling.
export function isMissingEngineColumn(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  return (err.code === '42703' || /does not exist|could not find/i.test(msg)) && /\bengine\b/.test(msg);
}

// 11 DEC: `formatted_code` (the order's Formatted code choice) is read on top of
// `engine`, the same way: a database without the column answers 42703 naming
// it, and the read falls back to the list without it, so no order ever stops
// dispatching because the column is missing. Named on its own so a missing
// `engine` is never mistaken for a missing `formatted_code` or the reverse.
export function isMissingFormattedCodeColumn(err) {
  if (!err) return false;
  const msg = String(err.message || '');
  return (err.code === '42703' || /does not exist|could not find/i.test(msg)) && /\bformatted_code\b/.test(msg);
}

// The richest select the database answers: engine and formatted_code, then
// engine alone, then the base list. `read(cols)` runs one select. Returns the
// first answer that is not a missing-column error for an optional column, and
// which optional column (if any) was missing, so the caller can say so once.
export async function readWithOptionalColumns(read) {
  let missing = null;
  let res = await read(`${ACTIVE_COLUMNS},engine,formatted_code`);
  if (res.error && isMissingFormattedCodeColumn(res.error)) {
    missing = 'formatted_code';
    res = await read(`${ACTIVE_COLUMNS},engine`);
  }
  if (res.error && isMissingEngineColumn(res.error)) {
    missing = missing ? 'engine,formatted_code' : 'engine';
    res = await read(ACTIVE_COLUMNS);
  }
  return { ...res, missing };
}

// ── RUN 20: THE SHARED SECRET WITH THE ENGINE, AND ITS ROTATION WINDOW ───────
// The engine reads BRIDGE_SECRET and, during a rotation, BRIDGE_SECRET_NEXT: it
// accepts either on what we send it, and its callbacks carry BRIDGE_SECRET only.
// So for a window the backend accepts two values on /bridge-callback and chooses
// which one it sends, and every backend step of a rotation is a variable:
//   MAC_BRIDGE_SECRET       the current value, sent and accepted (as always)
//   MAC_BRIDGE_SECRET_NEXT  optional; when set and not empty, ALSO accepted
//   MAC_BRIDGE_SECRET_SEND  exactly "next" sends NEXT (when NEXT is set); anything
//                           else, or "next" without NEXT, sends the current value
// Read HERE only (server.js imports it). No value, length or part of one is ever
// logged: the boot line carries the two words of bridgeSecretBootFields.
export function bridgeSecretConfig(env = {}) {
  const current = env.MAC_BRIDGE_SECRET || 'change-me-in-env';
  const next = typeof env.MAC_BRIDGE_SECRET_NEXT === 'string' && env.MAC_BRIDGE_SECRET_NEXT !== '' ? env.MAC_BRIDGE_SECRET_NEXT : null;
  const wantNext = env.MAC_BRIDGE_SECRET_SEND === 'next';
  const sendNext = wantNext && next !== null;
  return {
    current,
    next,
    sendValue: sendNext ? next : current,
    secretNextSet: next !== null,
    secretSend: sendNext ? 'next' : 'current',
    sendNextWithoutNext: wantNext && next === null,
  };
}

/** A3: the only view of the secrets that is ever printed (the boot line). */
export function bridgeSecretBootFields(cfg) {
  return { secretNextSet: cfg.secretNextSet, secretSend: cfg.secretSend };
}

/** A2: a callback's X-Bridge-Secret is the current value or, when set, NEXT. Constant time; a length mismatch is a refusal. */
export function bridgeSecretAccepts(header, cfg) {
  if (typeof header !== 'string' || header === '') return false;
  const same = (want) => {
    const a = Buffer.from(header, 'utf8');
    const b = Buffer.from(want, 'utf8');
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const okCurrent = same(cfg.current);
  const okNext = cfg.next !== null && same(cfg.next);
  return okCurrent || okNext;
}

/**
 * RUN 17 HOOKS, all optional so an older caller keeps today's behaviour:
 *   probeEngineJob(bridgeJobId) -> 'known' | 'unknown' | 'unreachable' | 'unsupported'
 *       asks the engine whether it still holds the job (L1). Used only when
 *       ENGINE_JOB_PROBE=true, because the engine at 217a3bb has no such route
 *       (bridge-server.mjs:491-492); see the run 17 engine spec.
 *   isLocalJob(jobId) -> boolean
 *       whether THIS process started the job (L5): a running job with no bridge
 *       record that this process did not start was being prepared by a process
 *       that is gone, so nothing will ever dispatch it.
 *   stage(name, fields) - one timing line per backend stage (T4).
 */
/**
 * ★ 19 NOV: WHEN A HEARTBEAT MAY ASK THE ENGINE /health. Pure, so it is tested
 * on its own (heartbeat-probe.test.mjs).
 *
 * Probe ONLY when the queue was read, nothing is processing, and something is
 * pending: the engine is about to be woken for that order anyway.
 *
 *   nothing pending or processing  no probe (1434d1d): a probe would wake the
 *                                  idle engine and bill it for ~15 minutes.
 *   an order processing            no probe (engine chat, 19 NOV): the engine
 *                                  runs containerConcurrency 1, so a /health
 *                                  sent to the busy instance makes Cloud Run
 *                                  start a SECOND instance just to answer it
 *                                  (cold start ~30 to 40 s, at least one billed
 *                                  minute, up to 15 idle minutes), and the
 *                                  answer comes from an instance that is not
 *                                  building. The order's own progress updates
 *                                  already prove the engine is alive.
 *   counts unknown                 no probe. Before 19 NOV an unknown count
 *                                  probed, so an outage would be seen; but the
 *                                  count is unknown only when Supabase did not
 *                                  answer, and the probe's result is written to
 *                                  that same Supabase, so it could not reach
 *                                  the console either. Not probing cannot start
 *                                  a second instance mid-build.
 *
 * engine_online is then written NULL ("not asked"), which the console reads as
 * IDLE or BUSY from the queue, never as ENGINE OFFLINE (console b105dff).
 * HEARTBEAT_ALWAYS=1 still restores probing on every beat.
 */
export function heartbeatProbeDecision(c) {
  const p = c ? c.pending : null;
  const q = c ? c.processing : null;
  const known = (v) => v !== null && v !== undefined && Number.isFinite(Number(v));
  if (!known(p) || !known(q)) {
    return { probe: false, note: "not probed - the queue counts could not be read" };
  }
  if (Number(q) > 0) {
    return { probe: false, note: "building - not probed (an order is processing; its progress shows the engine is alive)" };
  }
  if (Number(p) === 0) {
    return { probe: false, note: "idle - not probed (no pending or processing orders)" };
  }
  return { probe: true, note: null };
}

export function createQueueRunner({ supabaseAdmin, startFigmaJobAsync, log, env, probeEngineJob = null, isLocalJob = null, stage = null }) {
  const cfg = {
    enabled: env.RUNNER_ENABLED === 'true',
    pollMs: Number(env.RUNNER_POLL_MS) || 10000,
    maxJobMs: Number(env.MAX_JOB_MS) || 35 * 60 * 1000,   // 2,100,000
    orphanMs: Number(env.ORPHAN_MS) || 5 * 60 * 1000,     //   300,000
    stuckMs: Number(env.STUCK_MS) || 60 * 60 * 1000,      // 3,600,000
    heartbeatMs: Number(env.HEARTBEAT_MS) || 30000,
    // PER-SPACE QUEUES. Owner's rule: every space builds one email at a time,
    // immediately, always; a space's second email waits for its own first; no
    // space ever waits for another space. Unset (the default) keeps the single
    // global lock this runner has always used.
    perSpaceQueue: String(env.PER_SPACE_QUEUE || '').toLowerCase() === 'true',
    // Dispatch ceiling per tick. A cost and blast-radius guard only. It cannot
    // make one space wait for another by more than a single poll interval.
    maxDispatchPerTick: Number(env.MAX_DISPATCH_PER_TICK) || 10,
    bridgeUrl: env.MAC_BRIDGE_URL || null,
    // RUN 17 L1: ask the engine whether it still holds an in-flight job. OFF by
    // default until the engine answers GET /jobs/:bridgeJobId (run 17 engine
    // spec). Against an engine without the route it is inert: only an explicit
    // { known: false } counts, never a 404 page.
    engineProbe: String(env.ENGINE_JOB_PROBE || '').toLowerCase() === 'true',
    engineProbeMs: Number(env.ENGINE_JOB_PROBE_MS) || 45000,
    engineLostAfter: Number(env.ENGINE_JOB_LOST_AFTER) || 2,
    // RUN 19 D2/D4/D6: the engine-update bounds (shown on the boot line).
    ...engineUpdateLimits(env),
  };
  // RUN 20: the secret's two boot words; the values themselves never enter cfg.
  const secretCfg = bridgeSecretConfig(env);
  Object.assign(cfg, bridgeSecretBootFields(secretCfg));
  const probeState = new Map(); // jobId -> { lastAt, unknown, unreachable }
  const timeStage = (name, fields) => { try { if (stage) stage(name, fields); } catch { /* never fails a tick */ } };

  let isTicking = false;
  let started = false;
  let pollTimer = null;
  let heartbeatTimer = null;
  let runnerReqCounter = 0;
  let engineColumnWarned = false; // RUN 18: said once per process, see section C
  let formattedCodeColumnWarned = false; // 11 DEC: said once per process, see section C

  const state = {
    runnerLastSeen: null,
    engineOnline: null,
    engineLastOk: null,
    engineError: null,
  };

  // ---- os_queue write helpers (mirror the client's persistTerminal: awaited, one retry) ----

  async function updateRow(id, patch) {
    const { error } = await supabaseAdmin.from('os_queue').update(patch).eq('id', id);
    if (error) {
      log('warn', 'Runner: os_queue update failed', { id, error: error.message });
      return false;
    }
    return true;
  }

  // §4 DELIVERED — status, finished_at, html_content, html_bytes (do NOT rewrite started_at).
  async function settleDelivered(id, resultHtml, meta = {}) {
    const t0 = Date.now();
    const html = String(resultHtml || '');
    const patch = {
      status: 'delivered',
      finished_at: new Date().toISOString(),
      html_content: html,
      html_bytes: html.length,
    };
    let ok = await updateRow(id, patch);
    if (!ok) ok = await updateRow(id, patch); // one retry
    timeStage('settle', { ms: Date.now() - t0, outcome: 'delivered', ok, ...meta });
    return ok;
  }

  // §5 FAILED: every failure leaves a re-dispatchable row.
  // RUN 17 T2: error_text is what a client reads, so it goes through plainReason;
  // the raw reason stays in maveloper_jobs.error_message and in the log.
  // ★ 19 NOV: THE FAILURE TIME AND THE START ARE KEPT. Both were wiped here, so
  // every failed order read "failed, time not recorded" and the screen could not
  // say when it failed (HAMILTON, 19 NOV). Nothing re-dispatches a failed row
  // except Retry, which clears both itself (order-actions.js doRetry).
  // ★ job_id IS STILL CLEARED, ON PURPOSE: a console tab still polling this job
  // writes to os_queue BY job_id (OsShell persistTerminal, and the queued ->
  // processing write), so a failed row that kept its job_id could be flipped
  // back to processing or delivered by a browser. Keeping it needs those writes
  // guarded first; until then the build is found by order_id and time.
  async function settleFailed(id, reason, meta = {}) {
    const t0 = Date.now();
    const patch = {
      status: 'failed',
      error_text: plainReason(reason),
      job_id: null,
      finished_at: new Date().toISOString(),
    };
    let ok = await updateRow(id, patch);
    if (!ok) ok = await updateRow(id, patch); // one retry
    timeStage('settle', { ms: Date.now() - t0, outcome: 'failed', ok, ...meta });
    return ok;
  }

  /** L1/L5: fail the job row too, so nothing waits on it. Its bridge record stays. */
  async function failJobRow(jobId, why) {
    const { error } = await supabaseAdmin
      .from('maveloper_jobs')
      .update({ status: 'failed', error_message: why, completed_at: new Date().toISOString(), updated_at: new Date().toISOString() })
      .eq('id', jobId)
      .in('status', ['pending', 'running']);
    if (error) log('warn', 'Runner: job row fail write failed', { jobId, error: error.message });
  }

  /** The bridge record a dispatch leaves on the job row (run 17), or the older tag. */
  function bridgeJobIdOf(job) {
    const dm = job && job.delivery_meta && typeof job.delivery_meta === 'object' ? job.delivery_meta : null;
    if (dm && dm.bridge && dm.bridge.bridgeJobId) return String(dm.bridge.bridgeJobId);
    const tag = String((job && job.error_message) || '');
    return tag.startsWith('__BRIDGE__:') ? tag.slice('__BRIDGE__:'.length) : null;
  }

  /**
   * RUN 19 D6: the engine stopped this order's build (S-STOP) while no process
   * held the order's wait (this backend had restarted). /bridge-callback failed
   * that job row, recorded the stop in delivery_meta.engineStops and marked it
   * engineStopResend 'runner'. The order is still `processing`, so it keeps its
   * row and its place; here it is sent again through the same path a claim
   * uses (a new job row, so a new bridgeJobId), at most stopRedispatchMax times
   * per order (the new job carries the stop list). Returns true when it handled
   * the row; false leaves today's failed-job handling untouched.
   */
  async function resendAfterEngineStop(r, job) {
    const dm = job && job.delivery_meta && typeof job.delivery_meta === 'object' ? job.delivery_meta : null;
    if (!dm || dm.engineStopResend !== 'runner' || !Array.isArray(dm.engineStops)) return false;
    const stops = dm.engineStops;
    const last = stops[stops.length - 1] || {};
    if (stops.length > cfg.stopRedispatchMax) {
      await settleFailed(r.id, `engine stopped: the engine was stopped for an update ${stops.length} times while building this order (engineStopped); not sent again`, { orderId: r.order_id, why: 'engine-stopped' });
      log('warn', 'Runner: engine stopped the order more often than it is sent again → failed', { id: r.id, order: r.order_id, stops: stops.length, max: cfg.stopRedispatchMax });
      return true;
    }
    // One re-send per stop, even across two ticks or two processes: the mark is
    // taken with a guarded update, like the claim.
    const { data: took, error: takeErr } = await supabaseAdmin
      .from('maveloper_jobs')
      .update({ delivery_meta: { ...dm, engineStopResend: 'sent' } })
      .eq('id', job.id)
      .eq('delivery_meta->>engineStopResend', 'runner')
      .select('id');
    if (takeErr) {
      log('warn', 'Runner: engine-stop re-send mark failed', { id: r.id, order: r.order_id, error: takeErr.message });
      return true; // try again next tick
    }
    if (!took || took.length === 0) return true;
    let { data: row, error: rowErr } = await readWithOptionalColumns((cols) => supabaseAdmin.from('os_queue').select(cols).eq('id', r.id).maybeSingle());
    if (rowErr || !row || row.status !== 'processing') {
      log('warn', 'Runner: engine-stop re-send found no processing row; nothing sent', { id: r.id, order: r.order_id, error: rowErr ? rowErr.message : null });
      return true;
    }
    const requestId = `runner_${Date.now()}_${runnerReqCounter++}`;
    log('warn', 'Engine stopped: the order is sent again', { requestId, orderId: r.order_id, stoppedBridgeJobId: last.bridgeJobId || null, stop: stops.length, elapsedSeconds: last.elapsedSeconds ?? null, via: 'runner' });
    timeStage('engine-stop', { stop: stops.length, bridgeJobId: last.bridgeJobId || null, elapsedSeconds: last.elapsedSeconds ?? null, orderId: r.order_id, requestId, via: 'runner' });
    let jobId;
    try {
      const result = await startFigmaJobAsync({ body: dispatchBodyOf(row), requestId, user: null, headers: {}, engineStops: stops });
      if (result && result.error) throw new Error(`${result.error}${result.details ? `: ${result.details}` : ''}`);
      jobId = result && result.jobId;
      if (!jobId) throw new Error('async path returned no jobId');
    } catch (err) {
      await settleFailed(r.id, `Runner dispatch failed: ${err.message}`, { orderId: r.order_id });
      log('error', 'Runner: engine-stop re-send failed', { id: r.id, order: r.order_id, error: err.message });
      return true;
    }
    await updateRow(r.id, { job_id: jobId });
    log('info', 'Runner: dispatched order again after an engine stop', { id: r.id, order: r.order_id, jobId, requestId });
    return true;
  }

  // ---- the tick ----

  // F. THE DISPATCH BODY of one queue row (RUN 19: one function, so the claim and
  // the re-send after an engine stop (D6) send exactly the same body).
  function dispatchBodyOf(pick) {
    const jobBody = {
      figmaUrl: pick.figma_url,
      darkMode: pick.dark_mode,
      orderId: pick.order_id,
      tatHours: Number(pick.tat_hours),
    };
    if (pick.esp && pick.esp !== 'none') jobBody.espPlatform = pick.esp;
    // RUN 18 V4: the row's engine choice travels as it is stored. A row with
    // no choice (null, every row from before run 18) adds nothing, so its
    // body is exactly today's; callClaudeCodeBridge decides what reaches the
    // engine (only the exact "TOPAZ" or "DIAMOND").
    if (pick.engine !== null && pick.engine !== undefined) jobBody.engine = pick.engine;
    // 11 DEC: Formatted code. Sent only when the row says true, so every order
    // that did not ask for it dispatches exactly the body it did before; the
    // handler reads an absent field as false.
    if (pick.formatted_code === true) jobBody.formattedCode = true;

    // ── ★★ THE JOIN. THE ONE LINE THAT MAKES AN ORDER USE ITS OWN SPACE'S
    //    FIGMA CREDENTIAL. ────────────────────────────────────────────────
    // `org_id` has been in the select list at the active-rows query all along
    // (see section C). It simply never entered the dispatch body, so every
    // order reached generation with no idea which space it belonged to and
    // generation had no choice but the one global Mavlers token.
    //
    // ★ WHY normaliseOrgId AND NOT `String(pick.org_id ?? 'null')`.
    // THAT EXACT SHAPE IS THE PER-SPACE LOCK BUG. Stringifying a null id
    // turned every orgKey into the literal text "null", the lock silently
    // never matched, and FOUR THEORIES WERE CHECKED AND ALL FOUR WERE WRONG
    // before anyone read the select list. A literal "null" is truthy, so it
    // sails past every `if (!orgId)` guard downstream and then matches no row
    // - which resolves to the global token and is INDISTINGUISHABLE from a
    // space that simply has no credential stored.
    //
    // So: set the key ONLY when there is a real id. Historical rows have a
    // null org_id (they have a null user_id already), and for those the key is
    // ABSENT rather than present-and-garbage. resolveFigmaToken then takes its
    // `no-org-id` branch and returns the GLOBAL TOKEN WITHOUT THROWING, which
    // is exactly today's behaviour for every order that predates this feature.
    const orgId = normaliseOrgId(pick.org_id);
    if (orgId !== null) jobBody.orgId = orgId;

    // ── WHO ORDERED IT. The person whose own Figma connection in this space,
    // if they made one, reads the design. lead_user_id is already in
    // ACTIVE_COLUMNS, so no select changes. Same rule as orgId: the key is set
    // only for a real id, and an order without one reads with the space's
    // account exactly as before.
    const leadUserId = normalisedUserId(pick.lead_user_id);
    if (orgId !== null && leadUserId !== null) jobBody.leadUserId = leadUserId;
    return jobBody;
  }

  // CLAIM + DISPATCH for ONE queue row. Sections E and F were moved here
  // unchanged so the global path and the per-space path share one
  // implementation. Returns the same shape tick() has always returned.
  async function claimAndDispatch(pick, now) {
      // E. ATOMIC CLAIM — the .eq(status,pending).is(job_id,null) guards ARE the lock.
      const tClaim = Date.now();
      const { data: claimed, error: claimErr } = await supabaseAdmin
        .from('os_queue')
        .update({ status: 'processing', started_at: new Date().toISOString() })
        .eq('id', pick.id)
        .eq('status', 'pending')
        .is('job_id', null)
        .select();
      if (claimErr) {
        log('warn', 'Runner: claim update errored', { id: pick.id, error: claimErr.message });
        return { dispatched: null, reason: `claim errored: ${claimErr.message}` };
      }
      if (!claimed || claimed.length === 0) {
        return { dispatched: null, reason: 'claim lost (raced)' };
      }
      timeStage('claim', { ms: Date.now() - tClaim, orderId: pick.order_id, waitedMs: Date.now() - Date.parse(pick.uploaded_at) });

      // F. DISPATCH — reuse the existing async path IN-PROCESS. Exactly the 5 client fields.
      const jobBody = dispatchBodyOf(pick);

      const requestId = `runner_${now}_${runnerReqCounter++}`;
      let jobId;
      try {
        const result = await startFigmaJobAsync({ body: jobBody, requestId, user: null, headers: {} });
        if (result && result.error) {
          throw new Error(`${result.error}${result.details ? `: ${result.details}` : ''}`);
        }
        jobId = result && result.jobId;
        if (!jobId) throw new Error('async path returned no jobId');
      } catch (err) {
        const msg = `Runner dispatch failed: ${err.message}`;
        await settleFailed(pick.id, msg, { orderId: pick.order_id });
        log('error', 'Runner: dispatch failed', { id: pick.id, order: pick.order_id, error: err.message });
        return { dispatched: null, reason: msg };
      }

      // On success → persist job_id onto the os_queue row (the poller/adopt watches it).
      await updateRow(pick.id, { job_id: jobId });
      log('info', 'Runner: dispatched order', { id: pick.id, order: pick.order_id, jobId, requestId });
      return { dispatched: pick.order_id, reason: 'dispatched', jobId };
  }

  async function tick() {
    if (isTicking) return { dispatched: null, reason: 'tick already in progress' };
    isTicking = true;
    try {
      state.runnerLastSeen = new Date().toISOString();
      const now = Date.now();

      // A. BOOT-RECOVERY / ADOPT + self-heal (§2A, §3 timeout, §6).
      const { data: procRows, error: procErr } = await supabaseAdmin
        .from('os_queue')
        .select('id,order_id,job_id,started_at')
        .eq('status', 'processing');
      if (procErr) {
        log('warn', 'Runner: processing-scan failed', { error: procErr.message });
        return { dispatched: null, reason: `scan failed: ${procErr.message}` };
      }

      for (const r of (procRows ?? [])) {
        const startedMs = r.started_at ? new Date(r.started_at).getTime() : null;
        const age = startedMs != null ? now - startedMs : null;

        if (r.job_id) {
          const { data: job } = await supabaseAdmin
            .from('maveloper_jobs')
            .select('id,status,result_html,error_message,delivery_meta,created_at,completed_at')
            .eq('id', r.job_id)
            .maybeSingle();

          if (!job) {
            // MISSING JOB (§6) — processing with a job_id but no maveloper_jobs row.
            await settleFailed(r.id, 'Auto-cleared: processing job row missing', { orderId: r.order_id });
            log('warn', 'Runner: settled row with missing maveloper_jobs row', { id: r.id, order: r.order_id, jobId: r.job_id });
            continue;
          }

          const js = String(job.status || '').toLowerCase();
          if (js === 'completed') {
            if (job.result_html) {
              const doneMs = job.completed_at ? Date.parse(job.completed_at) : NaN;
              await settleDelivered(r.id, job.result_html, { orderId: r.order_id, sinceCompleteMs: Number.isFinite(doneMs) ? Date.now() - doneMs : null });
              log('info', 'Runner: settled delivered', { id: r.id, order: r.order_id, bytes: String(job.result_html).length });
            } else {
              await settleFailed(r.id, 'Job completed but no HTML returned', { orderId: r.order_id });
              log('warn', 'Runner: completed with no HTML → failed', { id: r.id, order: r.order_id });
            }
            continue;
          }
          if (js === 'failed' && await resendAfterEngineStop(r, job)) continue;
          if (js === 'failed') {
            // v9.8.0: surface the REAL cause. maveloper_jobs.error_message holds the
            // honest reason — the bridge/engine error, or the cc-runner quality-gate
            // stderr (e.g. "QUALITY GATE FAILED (v2.7.13): IMAGE PARITY … · STRUCTURAL
            // COLLAPSE …"). Copy it into os_queue.error_text (trimmed) so a lead can
            // tell a design-quality failure from a bad-link/engine failure instead of
            // seeing the useless generic string. The full text stays in maveloper_jobs.
            // Guard: the __BRIDGE__:<id> dispatch tag is a side-channel, not a reason.
            const rawReason = String(job.error_message || '').trim();
            const meaningful = rawReason && !rawReason.startsWith('__BRIDGE__:') ? rawReason : '';
            // ★ 19 NOV: the WHOLE reason reaches plainReason. It was cut at 500
            // characters, which left HAMILTON's "429" out and its "THE COMPILER
            // REFUSED" banner in, so a Figma rate limit read as a quality check.
            // plainReason returns one fixed sentence, never the raw text, so the
            // length of what goes in is never what is stored.
            const reason = meaningful || 'Bridge/generation failed, no detail returned';
            await settleFailed(r.id, reason, { orderId: r.order_id });
            log('warn', 'Runner: settled failed (maveloper_jobs failed)', { id: r.id, order: r.order_id, reason: reason.slice(0, 160) });
            continue;
          }
          // still running/pending → in flight.
          const bj = bridgeJobIdOf(job);
          // RUN 17 L5: a job with no bridge record that THIS process did not
          // start was being prepared by a process that is gone (a restart). Its
          // dispatch will never happen, so it fails now, in plain words, instead
          // of waiting out MAX_JOB_MS. (One backend process is assumed, as the
          // in-memory PENDING_BRIDGE_JOBS map already assumes.)
          if (!bj && isLocalJob && !isLocalJob(r.job_id)) {
            await failJobRow(r.job_id, 'engine lost the job: the backend restarted before dispatch');
            await settleFailed(r.id, ENGINE_LOST, { orderId: r.order_id, why: 'restart-before-dispatch' });
            log('warn', 'Runner: in-flight job prepared by a process that is gone → failed', { id: r.id, order: r.order_id, jobId: r.job_id });
            continue;
          }
          // RUN 17 L1: ask the engine whether it still holds the job.
          if (bj && cfg.engineProbe && probeEngineJob) {
            const ps = probeState.get(r.job_id) || { lastAt: 0, unknown: 0, unreachable: 0 };
            if (now - ps.lastAt >= cfg.engineProbeMs) {
              ps.lastAt = now;
              const said = await probeEngineJob(bj).catch(() => 'unreachable');
              if (said === 'unknown') ps.unknown += 1;
              else if (said === 'unreachable') ps.unreachable += 1;
              else { ps.unknown = 0; ps.unreachable = 0; }
              probeState.set(r.job_id, ps);
              log('info', 'Runner: engine job probe', { order: r.order_id, bridgeJobId: bj, said, unknown: ps.unknown, unreachable: ps.unreachable });
              if (ps.unknown >= cfg.engineLostAfter || ps.unreachable >= cfg.engineLostAfter + 1) {
                probeState.delete(r.job_id);
                await failJobRow(r.job_id, `engine lost the job (probe: ${said})`);
                await settleFailed(r.id, ENGINE_LOST, { orderId: r.order_id, why: 'engine-lost' });
                log('warn', 'Runner: engine no longer holds the job → failed', { id: r.id, order: r.order_id, bridgeJobId: bj });
                continue;
              }
            }
          }
          // The last resort (§3), its value unchanged: MAX_JOB_MS, default 35 min.
          if (age != null && age > cfg.maxJobMs) {
            await failJobRow(r.job_id, `timed out after ${Math.round(cfg.maxJobMs / 60000)} min`);
            await settleFailed(r.id, tookTooLong(cfg.maxJobMs / 60000), { orderId: r.order_id });
            log('warn', 'Runner: in-flight job exceeded MAX_JOB_MS → failed', { id: r.id, order: r.order_id, ageMs: age });
          }
        } else {
          // processing with NO job_id → orphan tiers (§6).
          if (age != null && age > cfg.stuckMs) {
            await settleFailed(r.id, 'Auto-failed: stuck in processing > 60 min (self-heal)', { orderId: r.order_id });
            log('warn', 'Runner: self-heal freed stuck row (>60m)', { id: r.id, order: r.order_id });
          } else if (age != null && age > cfg.orphanMs) {
            await settleFailed(r.id, 'Auto-cleared: processing with no job', { orderId: r.order_id });
            log('warn', 'Runner: auto-cleared orphan (>5m, no job_id)', { id: r.id, order: r.order_id });
          }
          // age == null (no started_at) → cannot age it; leave for a later tick / manual.
        }
      }

      // §6 STALE PENDING — pending WITH a non-null job_id. Should never happen once the
      // client runner is off (it was BUG 5). Do NOT auto-clear; log it so we see it.
      const { data: stalePending } = await supabaseAdmin
        .from('os_queue')
        .select('id,order_id,job_id')
        .eq('status', 'pending')
        .not('job_id', 'is', null);
      if (stalePending && stalePending.length > 0) {
        log('warn', 'Runner: stale pending rows with non-null job_id (investigate)', {
          count: stalePending.length,
          orders: stalePending.map((x) => x.order_id),
        });
      }

      // B. CONCURRENCY GUARD - re-read processing AFTER section A settled the
      //    finished ones.
      //
      //    WITH PER_SPACE_QUEUE THE GUARD IS PER SPACE, NOT GLOBAL. The select
      //    also reads org_id so a space is judged busy on its OWN rows alone.
      //    With the flag unset the early return below is the original global
      //    lock, unchanged: one processing row anywhere holds the whole runner.
      // THE SECOND SCAN READS ITS ERROR TOO. The scan at line 165 already does,
      // and fails closed; this one destructured data alone and threw the error
      // away, so a failure here left busyOrgs EMPTY and every space read as idle.
      // On 31 Aug two orders in the SAME space overlapped by eighty seconds
      // because of it. A guard that fails open does the wrong thing quietly.
      const { data: stillProc, error: stillErr } = await supabaseAdmin
        .from('os_queue')
        .select('id,org_id')
        .eq('status', 'processing');
      if (stillErr) {
        log('warn', 'Runner: per-space busy scan failed - dispatching nothing this tick', { error: stillErr.message });
        return { dispatched: null, reason: 'cannot read which spaces are busy' };
      }
      const busyOrgs = new Set((stillProc ?? []).map((r) => String(r.org_id ?? 'null')));
      if (!cfg.perSpaceQueue && stillProc && stillProc.length > 0) {
        return { dispatched: null, reason: 'engine busy (row processing)' };
      }

      // C. PLAN. Ordering only — this section no longer WRITES anything.
      //
      // ★ THE SELECT LIST IS UNCHANGED ON PURPOSE. `effective_deadline`, `locked`
      // and `locked_at` are no longer read by the plan, and `tat_hours` is read
      // only to build the dispatch body below (never to order). They stay
      // selected because the columns keep their history and this row shape is
      // what the rest of the tick passes around; narrowing the select would be a
      // second, unrelated change riding along with the ordering one.
      //
      // RUN 18: `engine` (the DIAMOND / TOPAZ choice, os_queue.engine) is read
      // here and nowhere else in the runner. PostgREST answers a select naming a
      // column the database does not have with 42703 and NO rows, so on a
      // database without the run 18 migration every tick would end below and no
      // order would ever dispatch. That case reads the list without `engine`
      // (every row then dispatches as a row with no choice, i.e. DIAMOND), says
      // so once, and asks with `engine` again on the next tick.
      const readActive = (cols) => supabaseAdmin
        .from('os_queue')
        .select(cols)
        .in('status', ['pending', 'processing']);
      let { data: activeRows, error: activeErr, missing: missingCols } = await readWithOptionalColumns(readActive);
      if (missingCols && /\bengine\b/.test(missingCols) && !engineColumnWarned) {
        engineColumnWarned = true;
        log('warn', 'Runner: os_queue has no engine column (run 18 migration not applied); dispatching every order with no engine choice', { error: 'column os_queue.engine does not exist' });
      }
      if (missingCols && /formatted_code/.test(missingCols) && !formattedCodeColumnWarned) {
        formattedCodeColumnWarned = true;
        log('warn', 'Runner: os_queue has no formatted_code column (11 DEC migration not applied); dispatching every order as compact code', {});
      }
      if (activeErr) {
        log('warn', 'Runner: active-rows load failed', { error: activeErr.message });
        return { dispatched: null, reason: `active load failed: ${activeErr.message}` };
      }
      const rows = activeRows ?? [];
      const plan = computeQueuePlan(rows, Date.now());

      // ★ THE LOCK PERSIST THAT USED TO LIVE HERE IS DELETED. It read the plan's
      // `newlyLocking` / `p.locked` and fired an `UPDATE os_queue SET locked,
      // locked_at` on every row the deadline engine decided had run out of slack.
      // Nothing has read those two columns since the console dropped its own copy
      // of the lock, so this was a write-only side effect inside a poll loop: it
      // stamped rows on a schedule and no screen or query ever looked. FIFO has no
      // lock to persist. The columns keep every value they already hold.

      // D-PER-SPACE - one dispatch per IDLE space, up to the per-tick ceiling.
      //    A space with a row already processing is skipped. Every other space
      //    dispatches its own next order in this same tick. Ordering WITHIN a
      //    space is computeQueuePlan(), unchanged, now called once per space.
      if (cfg.perSpaceQueue) {
        const byOrg = new Map();
        for (const r of rows) {
          const k = String(r.org_id ?? 'null');
          if (!byOrg.has(k)) byOrg.set(k, []);
          byOrg.get(k).push(r);
        }

        const sent = [];
        for (const [orgKey, orgRows] of byOrg) {
          if (sent.length >= cfg.maxDispatchPerTick) break;
        // THE PER-SPACE LOCK, and it is the whole rule: a space never builds two
        // orders at once, and never waits for another space.
        //
        // It did not hold until 01 Sep because org_id was missing from the plan's
        // select list above, so every row's key came out as the string 'null' and
        // matched nothing in busyOrgs. The guard was correct; the data reaching it
        // was empty. The diagnosis, and the log line that found it in one tick,
        // are in MAVLOPER_PER_SPACE_LOCK_DIAGNOSIS_01SEP2026.md.
        if (busyOrgs.has(orgKey)) continue;
          const orgDispatchable = orgRows.filter((r) => r.status === 'pending' && !r.job_id);
          if (orgDispatchable.length === 0) continue;
          const orgPlan = computeQueuePlan(orgRows, Date.now());
          const top = orgPlan.pending.find((p) => orgDispatchable.some((d) => d.id === p.row.id));
          if (!top) continue;
          const orgPick = orgDispatchable.find((d) => d.id === top.row.id);
          if (!orgPick) continue;
          const res = await claimAndDispatch(orgPick, now);
          if (res && res.dispatched) sent.push(res.dispatched);
        }
        if (sent.length === 0) {
          return { dispatched: null, reason: 'no idle space with dispatchable pending' };
        }
        log('info', 'Runner: per-space tick dispatched', { count: sent.length, orders: sent });
        return { dispatched: sent.join(','), reason: 'dispatched (per-space)', count: sent.length };
      }

      // D. PICK — first plan.pending row that is pending AND has no job_id.
      const dispatchable = rows.filter((r) => r.status === 'pending' && !r.job_id);
      if (dispatchable.length === 0) return { dispatched: null, reason: 'no dispatchable pending' };
      const topPending = plan.pending.find((p) => dispatchable.some((d) => d.id === p.row.id));
      if (!topPending) return { dispatched: null, reason: 'no dispatchable pending' };
      const pick = dispatchable.find((d) => d.id === topPending.row.id);
      if (!pick) return { dispatched: null, reason: 'no dispatchable pending' };

      return await claimAndDispatch(pick, now);

    } catch (err) {
      log('error', 'Runner: tick crashed', { error: err.message, stack: err.stack?.substring(0, 600) });
      return { dispatched: null, reason: `tick crashed: ${err.message}` };
    } finally {
      isTicking = false;
    }
  }

  // ---- heartbeat: probe the Mac bridge and persist runner_status ----

  // DO NOT WAKE THE ENGINE WHEN THERE IS NOTHING TO DO. MEASURED 07-08 SEP:
  //   GET /health every 60 seconds is 1,440 requests a day, and EVERY REQUEST RESETS
  //   CLOUD RUN IS IDLE-SHUTDOWN TIMER while instance-based billing charges the whole
  //   instance lifetime. 42 orders x 6 minutes = 4.2 hours of real build time against
  //   720 hours billed - 99.4 percent idle, Rs 88.67 per email of which about Rs 2 is
  //   compute. Widening the interval to 30 minutes HALVED it and could never do more:
  //   Cloud Run keeps an instance warm about 15 minutes after a request, so a 30-minute
  //   poll leaves the container awake HALF of every hour, forever. The owner watched the
  //   bill move Rs 6 in minutes with no order running and was right.
  //   engine_online is written to runner_status and READ BY NOTHING IN THIS BACKEND -
  //   git grep confirms it. Its only consumer is the status light in the console. So a
  //   stale light while the queue is empty costs nothing, and the moment an order
  //   arrives the dispatch tick (a SEPARATE timer at RUNNER_POLL_MS, which never calls
  //   /health) wakes the engine anyway and the next heartbeat reports the truth.
  //   GENERATION SPEED IS UNAFFECTED: dispatch does not depend on engine_online.
  //   counts() is the same Supabase query the status route already makes; Supabase is
  //   not billed per request and never touches Cloud Run.
  // ★ 19 NOV: AND NOT WHILE AN ORDER IS PROCESSING, OR WHEN THE QUEUE CANNOT BE READ.
  //   See heartbeatProbeDecision. With the probe confined to "something pending,
  //   nothing processing", the beat itself is one Supabase upsert, so HEARTBEAT_MS
  //   can go back to 30 seconds and the console's 90-second stale rule (three missed
  //   beats) is true again. Measured 19 NOV: production beat roughly every 30 minutes,
  //   and Admin read ENGINE OFFLINE with nothing wrong.
  async function heartbeat() {
    state.runnerLastSeen = new Date().toISOString();
    if (!(Number(env.HEARTBEAT_ALWAYS) === 1)) {
      let decision;
      try {
        decision = heartbeatProbeDecision(await counts());
      } catch (e) {
        decision = heartbeatProbeDecision({ processing: null, pending: null });
        log("warn", "Runner: queue count failed, not probing", { error: e.message });
      }
      if (!decision.probe) {
        state.engineOnline = null;
        state.engineError = decision.note;
        try {
          await supabaseAdmin.from("runner_status").upsert({
            id: "singleton",
            runner_last_seen: state.runnerLastSeen,
            engine_online: null,
            engine_last_ok: state.engineLastOk,
            engine_error: state.engineError,
            updated_at: new Date().toISOString(),
          });
        } catch (e) { log("warn", "Runner: unprobed runner_status upsert threw", { error: e.message }); }
        return;
      }
    }
    let online = false;
    let err = null;
    if (cfg.bridgeUrl) {
      try {
        const resp = await fetch(`${cfg.bridgeUrl}/health`, {
          method: 'GET',
          headers: { 'ngrok-skip-browser-warning': 'true' },
          signal: AbortSignal.timeout(Number(env.BRIDGE_PROBE_TIMEOUT_MS) || 15000),
        });
        online = resp.ok;
        if (!resp.ok) err = `bridge /health returned ${resp.status}`;
      } catch (e) {
        online = false;
        err = e.message;
      }
    } else {
      err = 'MAC_BRIDGE_URL not set';
    }
    if (online) state.engineLastOk = new Date().toISOString();
    state.engineOnline = online;
    state.engineError = err;

    try {
      const { error } = await supabaseAdmin.from('runner_status').upsert({
        id: 'singleton',
        runner_last_seen: state.runnerLastSeen,
        engine_online: online,
        engine_last_ok: state.engineLastOk,
        engine_error: err,
        updated_at: new Date().toISOString(),
      });
      if (error) log('warn', 'Runner: runner_status upsert failed (has the table been created?)', { error: error.message });
    } catch (e) {
      log('warn', 'Runner: runner_status upsert threw', { error: e.message });
    }
  }

  // ---- lifecycle + introspection ----

  function start() {
    log('info', `Queue runner boot: ${cfg.enabled ? 'ENABLED' : 'DISABLED'}`, {
      enabled: cfg.enabled,
      pollMs: cfg.pollMs,
      engineProbe: cfg.engineProbe,
      engineProbeMs: cfg.engineProbeMs,
      maxJobMs: cfg.maxJobMs,
      orphanMs: cfg.orphanMs,
      stuckMs: cfg.stuckMs,
      heartbeatMs: cfg.heartbeatMs,
      perSpaceQueue: cfg.perSpaceQueue,
      maxDispatchPerTick: cfg.maxDispatchPerTick,
      drainResendMax: cfg.drainResendMax,
      stopRedispatchMax: cfg.stopRedispatchMax,
      secretNextSet: cfg.secretNextSet,
      secretSend: cfg.secretSend,
      supabase: !!supabaseAdmin,
    });
    if (secretCfg.sendNextWithoutNext) log('warn', 'MAC_BRIDGE_SECRET_SEND=next but MAC_BRIDGE_SECRET_NEXT is not set');
    if (!cfg.enabled) return;
    if (!supabaseAdmin) {
      log('warn', 'Queue runner: RUNNER_ENABLED=true but Supabase not configured — not starting');
      return;
    }
    if (started) return;
    started = true;

    pollTimer = setInterval(() => {
      tick().catch((e) => log('error', 'Runner: unhandled tick error', { error: e.message }));
    }, cfg.pollMs);
    if (pollTimer.unref) pollTimer.unref();

    heartbeatTimer = setInterval(() => {
      heartbeat().catch((e) => log('warn', 'Runner: unhandled heartbeat error', { error: e.message }));
    }, cfg.heartbeatMs);
    if (heartbeatTimer.unref) heartbeatTimer.unref();

    // Kick off immediately.
    tick().catch(() => {});
    heartbeat().catch(() => {});
  }

  function stop() {
    if (pollTimer) clearInterval(pollTimer);
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    pollTimer = null;
    heartbeatTimer = null;
    started = false;
  }

  async function counts() {
    if (!supabaseAdmin) return { processing: null, pending: null };
    try {
      const [{ count: processing }, { count: pending }] = await Promise.all([
        supabaseAdmin.from('os_queue').select('id', { count: 'exact', head: true }).eq('status', 'processing'),
        supabaseAdmin.from('os_queue').select('id', { count: 'exact', head: true }).eq('status', 'pending'),
      ]);
      return { processing: processing ?? null, pending: pending ?? null };
    } catch {
      return { processing: null, pending: null };
    }
  }

  async function status() {
    const c = await counts();
    return {
      runnerEnabled: cfg.enabled,
      runnerLastSeen: state.runnerLastSeen,
      engineOnline: state.engineOnline,
      engineLastOk: state.engineLastOk,
      engineError: state.engineError,
      processing: c.processing,
      pending: c.pending,
    };
  }

  return { cfg, state, start, stop, tick, heartbeat, status };
}
