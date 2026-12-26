/**
 * 用量 (Usage) — host half.
 *
 * Three authenticated read-only routes on the connection's shared `/api`
 * channel, all answered as HTTP 200 with an `ok` discriminator so a provider
 * failure can never be mistaken for the channel's own session authentication:
 *
 *   GET /api/usage/usage    — token usage from the local ledger (local, milliseconds).
 *   GET /api/usage/quota    — provider quota snapshot alone (remote, seconds).
 *   GET /api/usage/report   — both, for a single-call consumer.
 *
 * The split exists because the two halves have wildly different costs: folding
 * this machine's session logs measures in tens of milliseconds, while one
 * provider round trip measures in seconds. The panel therefore never waits for
 * the network to show the numbers it already has, and a stale quota answer is
 * served immediately and revalidated in the background.
 *
 * Everything privileged stays on this side: session logs are read through the
 * Host's own `sessionPersistence` service (never by re-implementing the
 * compressed on-disk format), and provider API keys are resolved from the
 * harness credential store and never cross to the browser — only the normalized
 * usage figures and status reach the panel.
 *
 * Token accounting mirrors `@deepseek-ai/dsh-token-meter`: a billed attempt's
 * `inputTokens` is its UNCACHED prompt, so the total is
 * `input + cacheRead + cacheWrite + output`.
 *
 * The cumulative figures come from `lib/ledger.js`, not from a fold of whatever
 * session logs happen to exist: the ledger remembers each session's contribution
 * and its log position, so a session that is deleted stops being read but never
 * stops being counted. A log that merely grew costs one tail read.
 *
 * That ledger lives in the per-user data directory, not under `$DSH_HOME` and not
 * beside the plugin: uninstalling the plugin or the Harness must not delete the
 * usage history, and the next install has to inherit it. A 1.5.x ledger left in
 * `$DSH_HOME/usage-ledger` is merged once on load (see
 * `loadLedgerWithInheritance`) and left in place.
 *
 * @module @local/dsh-usage
 */

import { discoverProviders } from './lib/providers.js'
import {
  emptyBucket,
  emptyLedger,
  ledgerView,
  loadLedgerWithInheritance,
  localDateKey,
  markDeleted,
  normalizeLedger,
  resolveLedgerPath,
  saveLedgerMerged,
  syncLedger,
} from './lib/ledger.js'

/** Cordis plugin name. */
export const name = 'dsh-usage'

/**
 * The connection service owns the `/api` channel these routes register on, so
 * trust checks and browser-session authentication are applied by that channel
 * before any handler here runs.
 */
export const inject = ['connection']

/**
 * Upstream deadline for one provider attempt.
 *
 * This machine's path to api.commandcode.ai is normally 230-900 ms, but it was
 * measured at 10.5 s (a connect timeout) and 9.4 s in the same afternoon — both
 * past the 8 s this used to allow, which is what turned the card into 读取失败.
 * The panel is off the critical path (it paints from cache and revalidates
 * behind the response), so a longer deadline costs the reader nothing.
 */
const UPSTREAM_TIMEOUT_MS = 20_000

/** Attempts per provider read: a timeout or a dropped socket gets one retry. */
const UPSTREAM_ATTEMPTS = 2

/** How long a usage answer is reused before the ledger is advanced again. */
const USAGE_TTL_MS = 15_000

/**
 * How long a provider quota answer is served without revalidating.
 *
 * Quota numbers are minute-scale facts while a provider round trip from this
 * machine measures in seconds, so a cached answer is always preferred and
 * refreshed in the background rather than waited on.
 */
const QUOTA_FRESH_MS = 90_000

/** Background revalidation cadence, which keeps the panel warm after boot. */
const QUOTA_BACKGROUND_MS = 5 * 60_000

/** Delay before the activation warm-up runs, so it never competes with boot. */
const WARMUP_DELAY_MS = 2_500

/**
 * How often the ledger is advanced in the background.
 *
 * The sync only reads sessions whose change token moved, so ten minutes of
 * idling costs one directory listing (tens of milliseconds). Ten minutes is the
 * cadence the operator asked for: fine-grained enough that "today" is never far
 * behind, rare enough to be invisible.
 */
const LEDGER_SYNC_MS = 10 * 60_000

/** Floor for a configured cadence, so a typo cannot turn into a log storm. */
const LEDGER_SYNC_MIN_MS = 60_000

/** Monthly credit allowance per Command Code plan id (public pricing table). */
const COMMANDCODE_PLAN_TOTALS = {
  'individual-go': 10,
  'individual-goat': 70,
  'individual-pro': 30,
  'individual-pro-v1': 80,
  'individual-provider': 15,
  'individual-max': 150,
  'individual-ultra': 300,
  'teams-pro': 40,
}

/** Display name per Command Code plan id. */
const COMMANDCODE_PLAN_LABELS = {
  'individual-go': 'Go',
  'individual-goat': 'GOAT',
  'individual-pro': 'Pro',
  'individual-pro-v1': 'Pro',
  'individual-provider': 'Provider',
  'individual-max': 'Max',
  'individual-ultra': 'Ultra',
  'teams-pro': 'Teams Pro',
}

// ---------------------------------------------------------------------------
// Usage as the panel sees it
// ---------------------------------------------------------------------------

/**
 * Folded per-day usage for one session, keyed by local date.
 *
 * @typedef {object} DayBucket
 * @property {string} date            local `YYYY-MM-DD`
 * @property {number} input           uncached prompt tokens
 * @property {number} output          completion tokens
 * @property {number} cacheRead       cache-hit (cache read) tokens
 * @property {number} cacheWrite      cache write tokens
 * @property {number} total           input + cacheRead + cacheWrite + output
 * @property {number} requests        billed attempts observed
 * @property {Record<string, DayBucket>} providers per-provider split
 */

/**
 * One runtime per Cordis mount. The ledger file is durable, while in-flight
 * provider requests, credentials and responses belong to this host alone.
 */
function createRuntime(host) {
  return {
    get persistence() { return host.get('sessionPersistence') },
    host,
    ledgerRuntime: {
      path: undefined, ledger: undefined, warnings: [], syncedAt: 0,
      inFlight: undefined, tail: Promise.resolve(), last: undefined, view: { at: -1, value: undefined },
    },
    quotaCache: { entries: new Map(), discovery: Promise.resolve() },
  }
}

// A deletion queued during a periodic scan must read again after that scan.
// Joining it could miss the very last append.
function queueLedger(runtime, task) {
  const run = runtime.tail.then(task)
  runtime.tail = run.catch(() => {})
  return run
}

function loadRuntime(runtime) {
  if (runtime.ledger !== undefined) return
  runtime.path = resolveLedgerPath()
  const loaded = loadLedgerWithInheritance(runtime.path)
  runtime.ledger = loaded.ledger
  runtime.warnings = loaded.warnings.slice()
}

function commitLedger(runtime, ledger) {
  runtime.ledger = saveLedgerMerged(runtime.path, ledger)
  runtime.view.at = -1
}

/** Local Cordis service. Callers hold the session stable until removal. */
function deletionAccounting(ctx) {
  const runtime = ctx.ledgerRuntime
  return {
    beforeDelete(ids) {
      return queueLedger(runtime, async () => {
        if (!Array.isArray(ids) || !ids.length || ids.some((id) => typeof id !== 'string' || !id)) {
          throw new Error('未指定待记账的会话')
        }
        const persistence = ctx.persistence
        if (!persistence) throw new Error('会话存储不可用')
        loadRuntime(runtime)
        const next = normalizeLedger(runtime.ledger)
        const result = await syncLedger(persistence, next, { beforeDelete: ids })
        if (result.warnings.length || result.read !== new Set(ids).size) {
          runtime.warnings = runtime.warnings.concat(result.warnings).slice(-20)
          runtime.view.at = -1
          throw new Error('无法完整读取待删除会话的用量，请稍后重试')
        }
        // A rejected write must abort the caller's deletion.
        commitLedger(runtime, next)
      })
    },
    afterDelete(ids) {
      return queueLedger(runtime, () => {
        loadRuntime(runtime)
        const next = normalizeLedger(runtime.ledger)
        markDeleted(next, ids)
        commitLedger(runtime, next)
      })
    },
  }
}

/**
 * Advance the ledger by one sync, joining a run already in flight.
 *
 * Every caller — the background timer, the activation warm-up and a panel
 * request — shares one promise, so a burst of reads can never fold the logs
 * twice or write the file twice at the same moment.
 *
 * @param {any} ledgerRuntime state owned by this mount.
 * @param {any} persistence the sessionPersistence service.
 * @returns {Promise<any>} the ledger document after the sync.
 */
function ensureLedgerSynced(ledgerRuntime, persistence) {
  if (ledgerRuntime.inFlight !== undefined) return ledgerRuntime.inFlight
  const run = queueLedger(ledgerRuntime, async () => {
    loadRuntime(ledgerRuntime)
    const ledger = ledgerRuntime.ledger
    const result = await syncLedger(persistence, ledger)
    ledgerRuntime.last = result
    ledgerRuntime.warnings = ledgerRuntime.warnings.concat(result.warnings).slice(-20)
    if (result.incomplete) {
      ledgerRuntime.view.at = -1
      return ledger
    }
    // Merge with whatever another Host process wrote rather than overwriting it:
    // two windows sharing one home must never rewind each other's position.
    ledgerRuntime.dirty = true
    commitLedger(ledgerRuntime, ledger)
    ledgerRuntime.dirty = false
    ledgerRuntime.syncedAt = Date.now()
    return ledgerRuntime.ledger
  }).finally(() => {
    if (ledgerRuntime.inFlight === run) ledgerRuntime.inFlight = undefined
  })
  ledgerRuntime.inFlight = run
  return run
}

/**
 * The usage payload for a Host with no session persistence to read.
 *
 * @param {string} [reason]
 * @returns {any}
 */
function unavailableUsage(reason = '本组合未挂载 sessionPersistence。') {
  const day = localDateKey(Date.now())
  return {
    available: false,
    today: emptyBucket(day),
    totals: emptyBucket('total'),
    days: [],
    scan: { sessions: 0, gone: 0, rescanned: 0, skipped: 0, tookMs: 0, warnings: [reason], source: 'none' },
  }
}

/**
 * The panel's usage payload, derived from the ledger alone.
 *
 * Memoized on the ledger's own `updatedAt`: one sync window, one merge. A sync
 * always stamps a new `updatedAt`, so the very next read reflects it.
 *
 * @returns {any}
 */
function ledgerReport(ledgerRuntime) {
  const ledger = ledgerRuntime.ledger ?? emptyLedger()
  if (ledgerRuntime.view.at === ledger.updatedAt && ledgerRuntime.view.value !== undefined) {
    return ledgerRuntime.view.value
  }
  const view = ledgerView(ledger)
  const rows = Object.values(ledger.sessions ?? {})
  const last = ledgerRuntime.last
  const value = {
    available: true,
    today: view.today,
    totals: view.totals,
    days: view.days,
    scan: {
      sessions: rows.length,
      gone: rows.filter((row) => row.goneAt !== null).length,
      rescanned: last?.read ?? 0,
      skipped: last?.skipped ?? 0,
      tookMs: last?.tookMs ?? 0,
      firstDay: view.days.length > 0 ? view.days[0].date : undefined,
      lastDay: view.days.length > 0 ? view.days[view.days.length - 1].date : undefined,
      warnings: ledgerRuntime.warnings.slice(),
      source: 'ledger',
      ledgerPath: ledgerRuntime.path,
      since: ledger.createdAt,
      updatedAt: ledger.updatedAt,
      live: view.live,
    },
  }
  ledgerRuntime.view = { at: ledger.updatedAt, value }
  return value
}

/**
 * Fold usage, reusing the last answer for a short window unless forced.
 *
 * `force` is the panel's Refresh button and advances the ledger synchronously. A
 * plain read advances it only when the last sync is older than `USAGE_TTL_MS`,
 * which keeps the old "never fold more than once per 15 s" budget while the
 * numbers themselves come from the ledger.
 *
 * @param {any} ctx
 * @param {boolean} force
 * @returns {Promise<any>}
 */
async function usageReport(ctx, force) {
  const { persistence, ledgerRuntime } = ctx
  if (persistence === undefined) return unavailableUsage()
  const stale = ledgerRuntime.syncedAt === 0 || Date.now() - ledgerRuntime.syncedAt >= USAGE_TTL_MS
  if (force || stale) {
    try {
      await ensureLedgerSynced(ledgerRuntime, persistence)
    } catch (error) {
      ledgerRuntime.warnings = ledgerRuntime.warnings
        .concat(`账本同步失败：${String(error?.message ?? error)}`)
        .slice(-20)
    }
  }
  if (ledgerRuntime.ledger === undefined) return unavailableUsage('账本尚未建立，且会话日志无法读取。')
  return ledgerReport(ledgerRuntime)
}

// ---------------------------------------------------------------------------
// Provider quotas
// ---------------------------------------------------------------------------

/**
 * One authenticated JSON GET against a provider API.
 *
 * @param {string} url
 * @param {string} key
 * @param {AbortSignal} signal
 * @returns {Promise<{ ok: true, body: any } | { ok: false, code: string, message?: string, status?: number }>}
 */
async function getJson(url, key, signal) {
  let response, text
  try {
    response = await fetch(url, {
      headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
      redirect: 'error',
      signal,
    })
    if (response.ok) text = await response.text()
    else await response.body?.cancel().catch(() => {})
  } catch (error) {
    const name = error?.name
    if (name === 'AbortError' || name === 'TimeoutError') {
      return { ok: false, code: 'TIMEOUT', message: '提供方未在时限内应答。' }
    }
    return { ok: false, code: 'NETWORK', message: '提供方暂时无法连接。' }
  }
  if (!response.ok) {
    const status = response.status
    const code = [401, 403].includes(status) ? 'AUTH'
      : status === 402 ? 'INACTIVE'
        : status === 429 ? 'RATE_LIMIT'
          : status >= 500 ? 'SERVER' : 'UPSTREAM'
    return { ok: false, code, status, message: 'HTTP ' + status }
  }
  let body
  try { body = JSON.parse(text) } catch { return { ok: false, code: 'FORMAT' } }
  if (!body || typeof body !== 'object') return { ok: false, code: 'FORMAT' }
  return { ok: true, body }
}

/**
 * @param {unknown} value
 * @returns {number|undefined}
 */
function finite(value) {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string' && value.trim() !== '') {
    const parsed = Number(value)
    return Number.isFinite(parsed) ? parsed : undefined
  }
  return undefined
}

/**
 * The spent share of a metered window, as a 0-1 ratio.
 *
 * Command Code meters its windows in money, but the balance it reports is not
 * comparable across models: each model is capped at its own dollar figure, so
 * the same "US$48 left" buys a different amount of work per model, and the
 * window caps the API returns are account-wide sums of those per-model limits.
 * The share already spent is the invariant, so that is what gets reported.
 *
 * @param {unknown} used
 * @param {unknown} cap
 * @returns {number|undefined} 0-1, or undefined when no ratio is derivable.
 */
function share(used, cap) {
  if (used === undefined || cap === undefined || cap <= 0) return undefined
  return Math.max(0, used / cap)
}

/**
 * @param {unknown} value an ISO timestamp.
 * @returns {number|undefined} epoch milliseconds.
 */
function instant(value) {
  if (typeof value !== 'string' || value === '') return undefined
  const at = Date.parse(value)
  return Number.isNaN(at) ? undefined : at
}

/**
 * Map a Kimi `TIME_UNIT_*` window onto a label.
 *
 * @param {any} window
 * @returns {{ id: string, label: string }}
 */
function kimiWindowLabel(window) {
  const duration = finite(window?.duration) ?? 0
  const unit = String(window?.timeUnit ?? '')
  if (unit === 'TIME_UNIT_MINUTE') {
    if (duration === 300) return { id: '5h', label: '五小时窗口' }
    if (duration === 10080) return { id: '7d', label: '每周窗口' }
    if (duration <= 60) return { id: `m${String(duration)}`, label: `${String(duration)} 分钟窗口` }
    return { id: `m${String(duration)}`, label: `${String(Math.round(duration / 60))} 小时窗口` }
  }
  if (unit === 'TIME_UNIT_HOUR') return { id: `h${String(duration)}`, label: `${String(duration)} 小时窗口` }
  if (unit === 'TIME_UNIT_DAY') return { id: `d${String(duration)}`, label: `${String(duration)} 天窗口` }
  return { id: 'window', label: '额度窗口' }
}

/**
 * Parse the Kimi for Coding `/usages` payload.
 *
 * The `usages.limit_*` block is what the vendor CLI's own `/usage` meters read;
 * the sibling `limits[]` array is only a fallback for a plan that reports no
 * ratio entry.
 *
 * @param {any} body
 * @returns {{ windows: any[], extras: any[] }}
 */
function parseKimiUsage(body) {
  const usages = body?.usages ?? {}
  const windows = []
  /**
   * @param {string} key
   * @param {string} id
   * @param {string} label
   * @param {string} [note]
   */
  const ratioWindow = (key, id, label, note) => {
    const entry = usages[key]
    const used = finite(entry?.used_ratio)
    if (used === undefined) return
    windows.push({
      id,
      label,
      note,
      unit: 'percent',
      used,
      cap: 1,
      resetAt: instant(entry?.reset_time),
    })
  }
  ratioWindow('limit_5h', '5h', '五小时窗口')
  ratioWindow('limit_7d', '7d', '每周窗口')
  // The monthly code allowance is a per-model slice of the monthly total, and
  // the two report the same ratio on a plan that spends them together: shown
  // twice it reads as two different limits, so it is kept only when it differs.
  ratioWindow('limit_month_code', 'monthCode', '月度 Code 额度', '按模型分档')
  ratioWindow('limit_month_total', 'monthTotal', '总额度（本计费周期）')
  const codeWindow = windows.find((entry) => entry.id === 'monthCode')
  const totalWindow = windows.find((entry) => entry.id === 'monthTotal')
  if (codeWindow !== undefined && totalWindow !== undefined && codeWindow.used === totalWindow.used) {
    windows.splice(windows.indexOf(codeWindow), 1)
  }

  if (windows.length === 0 && Array.isArray(body?.limits)) {
    for (const entry of body.limits) {
      const { id, label } = kimiWindowLabel(entry?.window)
      const cap = finite(entry?.detail?.limit)
      const remaining = finite(entry?.detail?.remaining)
      if (cap === undefined || remaining === undefined) continue
      windows.push({
        id,
        label,
        note: '剩余请求数',
        unit: 'count',
        used: Math.max(0, cap - remaining),
        cap,
        resetAt: instant(entry?.detail?.resetTime),
      })
    }
  }

  const extras = []
  const wallet = body?.booster_wallet
  const balance = finite(wallet?.balance?.amountLeft) ?? finite(wallet?.balance?.amount)
  if (wallet !== undefined && balance !== undefined) {
    extras.push({ label: '加量包余额', value: balance / 100, unit: 'money' })
  }
  return { windows, extras }
}

/**
 * Parse the Command Code billing + subscription + usage-summary payloads.
 *
 * @param {any} credits `/alpha/billing/credits`
 * @param {any} subscription `/alpha/billing/subscriptions`
 * @param {any} summary `/alpha/usage/summary`
 * @returns {{ windows: any[], extras: any[], plan: string|undefined, planName: string|undefined }}
 */
function parseCommandCode(credits, subscription, summary) {
  const limits = credits?.windowLimits ?? {}
  const windows = []
  /**
   * @param {any} entry
   * @param {string} id
   * @param {string} label
   */
  const window = (entry, id, label) => {
    const used = finite(entry?.used)
    const cap = finite(entry?.cap)
    const spent = share(used, cap)
    if (spent === undefined) return
    windows.push({
      id,
      label,
      unit: 'percent',
      used: spent,
      cap: 1,
      resetAt: finite(entry?.resetAt),
      exceeded: entry?.exceeded === true,
    })
  }
  window(limits.fiveHour, '5h', '五小时窗口')
  window(limits.weekly, '7d', '每周窗口')

  const planId = typeof subscription?.planId === 'string' && Object.hasOwn(COMMANDCODE_PLAN_LABELS, subscription?.planId) ? subscription.planId : undefined
  const planCap = planId === undefined ? undefined : COMMANDCODE_PLAN_TOTALS[planId]
  const periodUsed = finite(summary?.totalMonthlyCredits)
  const remaining = finite(credits?.credits?.monthlyCredits)
  // The plan's own allowance is whatever has been spent plus whatever is left of
  // it, which holds for every plan and needs no price table; the published total
  // is only a fallback for a payload that withholds the remaining figure.
  const allowance =
    periodUsed !== undefined && remaining !== undefined ? periodUsed + remaining : planCap
  const spent = periodUsed ?? (allowance === undefined || remaining === undefined ? undefined : allowance - remaining)
  const spentShare = share(spent, allowance)
  if (spentShare !== undefined) {
    windows.push({
      id: 'monthTotal',
      label: '总额度（本计费周期）',
      unit: 'percent',
      used: spentShare,
      cap: 1,
      resetAt: instant(subscription?.currentPeriodEnd),
      exceeded: credits?.credits?.belowThreshold === true && remaining === 0,
    })
  }

  const extras = []
  const leftShare = share(remaining, allowance)
  if (leftShare !== undefined) extras.push({ label: '本周期剩余', value: leftShare, unit: 'percent' })
  const purchased = finite(credits?.credits?.purchasedCredits)
  if (purchased !== undefined) {
    const purchasedShare = share(purchased, allowance)
    if (purchasedShare !== undefined) extras.push({ label: '加量额度', value: purchasedShare, unit: 'percent' })
  }
  if (finite(summary?.totalTokensIn) !== undefined) {
    extras.push({ label: '输入 token', value: finite(summary.totalTokensIn), unit: 'tokens' })
  }
  if (finite(summary?.totalTokensOut) !== undefined) {
    extras.push({ label: '输出 token', value: finite(summary.totalTokensOut), unit: 'tokens' })
  }
  if (finite(summary?.totalCount) !== undefined) {
    extras.push({ label: '请求数', value: finite(summary.totalCount), unit: 'count' })
  }

  return {
    windows,
    extras,
    plan: planId,
    planName: planId === undefined ? undefined : (COMMANDCODE_PLAN_LABELS[planId] ?? planId),
  }
}

/**
 * Parse the OpenCode Go `/zen/go/v1/usage` payload.
 *
 * The answer is `usage.{rolling,weekly,monthly}`, each a window with the share
 * already spent (`percent`, 0-100) and an ISO `resetsAt`. The plan's own split
 * is five-hour = 20% of the monthly limit, weekly = 50%, monthly = 100%, so the
 * ids here line up with the cards beside it and the reported shares are used
 * as they come.
 *
 * @param {any} body `/zen/go/v1/usage`
 * @returns {{ windows: any[], plan: string|undefined }}
 */
function parseOpenCodeGo(body) {
  const usage = body?.usage ?? {}
  /** @param {string} key @param {string} id @param {string} label */
  const window = (key, id, label) => {
    const entry = usage[key]
    if (entry === undefined || entry === null) return
    const percent = finite(entry?.percent)
    if (percent === undefined) return
    // `status` is "ok" on a healthy window; a non-ok status means the window is
    // at its limit, which is the state the commandcode card calls `exceeded`.
    const status = typeof entry?.status === 'string' ? entry.status : 'ok'
    return {
      id,
      label,
      unit: 'percent',
      used: share(percent, 100),
      cap: 1,
      resetAt: instant(entry?.resetsAt),
      exceeded: status !== 'ok',
    }
  }
  const windows = [
    window('rolling', '5h', '五小时窗口'),
    window('weekly', '7d', '每周窗口'),
    window('monthly', 'monthTotal', '总额度（本计费周期）'),
  ].filter((entry) => entry !== undefined)
  return { windows, plan: undefined }
}

/**
 * One provider read, retried once when the attempt timed out or the socket died.
 *
 * Each attempt gets its own deadline: sharing one signal would spend the second
 * attempt on an already-expired signal. All reads here are idempotent GETs.
 *
 * @param {() => Promise<any>} read
 * @returns {Promise<any>}
 */
async function readWithRetry(read) {
  let result
  for (let attempt = 1; attempt <= UPSTREAM_ATTEMPTS; attempt += 1) {
    result = await read()
    if (result === undefined || result.ok === true) break
    if (result.code !== 'TIMEOUT' && result.code !== 'NETWORK') break
  }
  return result
}

/**
 * One authenticated read with a fresh deadline per attempt.
 *
 * @param {string} url
 * @param {string} key
 * @returns {Promise<any>}
 */
function readJson(url, key) {
  return readWithRetry(() => getJson(url, key, AbortSignal.timeout(UPSTREAM_TIMEOUT_MS)))
}

function expiresAt(value) {
  const numeric = finite(value)
  if (numeric === undefined) return instant(value)
  if (numeric > 0) return numeric < 1e12 ? numeric * 1000 : numeric
}

function canceled(plan) {
  return ['canceled', 'cancelled'].includes(String(plan?.status ?? '').toLowerCase())
}

function inactive(plan) {
  const status = String(plan?.status ?? '').toLowerCase()
  if (['inactive', 'disabled', 'expired', 'revoked', 'terminated', 'suspended'].includes(status)) return true
  if (plan?.active === false || plan?.isValid === false) return true
  if (expiresAt(plan?.expires_at ?? plan?.expiresAt) <= Date.now()) return true
  return canceled(plan) && !(expiresAt(plan.currentPeriodEnd) > Date.now())
}

// Sub2API and New API use different units. Only calculate a ratio when the
// same response supplies both operands. A wallet balance is not a plan limit.
const RATE_WINDOWS = new Map([['5h', '五小时窗口'], ['1d', '每日窗口'], ['7d', '每周窗口']])

function parseGateway(body) {
  const windows = []
  const add = (id, label, used, cap, resetAt) => {
    const ratio = share(finite(used), finite(cap))
    if (ratio !== undefined) {
      windows.push({ id, label, unit: 'percent', used: ratio, cap: 1, resetAt: instant(resetAt), exceeded: ratio >= 1 })
    }
  }
  const extras = []
  const token = body.data
  if (token?.object === 'token_usage' || (token?.total_granted != null && token?.total_used != null)) {
    if (inactive(token)) return { status: 'inactive' }
    if (token.unlimited_quota !== true) add('token', '密钥额度', token.total_used, token.total_granted)
    const left = finite(token.user_quota?.total_available)
    if (left !== undefined) extras.push({ label: '账户剩余（平台单位）', labelKey: 'accountBalance', value: left, unit: 'count' })
    return { windows, extras, expiresAt: expiresAt(token.expires_at) }
  }
  const sub = body.subscription
  add('keyQuota', '密钥额度', body.quota?.used, body.quota?.limit)
  if (Array.isArray(body.rate_limits)) {
    for (const limit of body.rate_limits) {
      const label = RATE_WINDOWS.get(limit?.window)
      if (label) add('rate-' + limit.window, label, limit.used, limit.limit, limit.reset_at)
    }
  }
  add('daily', '订阅日额度', sub?.daily_usage_usd, sub?.daily_limit_usd)
  add('weekly', '订阅周额度', sub?.weekly_usage_usd, sub?.weekly_limit_usd)
  add('monthly', '订阅月额度', sub?.monthly_usage_usd, sub?.monthly_limit_usd)
  const balance = finite(body.balance)
  if (body.unit === 'USD' && balance !== undefined) extras.push({ label: '账户余额 (USD)', labelKey: 'usdBalance', value: balance, unit: 'money' })
  return { windows, extras, expiresAt: expiresAt(sub?.expires_at ?? body.expires_at) }
}

function failure(result, previous) {
  const { code, message } = result
  if (code === 'AUTH' || code === 'INACTIVE') return { status: 'inactive', code }
  if (!['TIMEOUT', 'NETWORK', 'SERVER', 'RATE_LIMIT'].includes(code)) return { status: 'unsupported' }
  if (previous?.status === 'ok') return { ...previous, stale: true, code, message }
  return { status: 'unavailable', code, message }
}

// Some providers report authorization and subscription failures in a 200 body.
function rejection(body) {
  const code = String(body?.error?.code ?? body?.error?.type ?? body?.code ?? '').toLowerCase()
  if (['401', '403', 'invalid_api_key', 'unauthorized', 'authentication_error'].includes(code)) {
    return { status: 'inactive', code: 'AUTH' }
  }
  if (['402', 'subscription_expired', 'no_subscription', 'subscription_inactive'].includes(code) ||
      inactive(body) || inactive(body?.subscription)) return { status: 'inactive' }
}

function parsedQuota(parsed) {
  if (parsed.status === 'inactive') return parsed
  if (!parsed.windows?.length && !parsed.extras?.length) return { status: 'unsupported' }
  return { ...parsed, status: 'ok', fetchedAt: Date.now() }
}

async function fetchProvider(source, entry) {
  const { adapter: { kind, url }, key } = source
  if (kind === 'commandcode') {
    const [credits, subscription, summary] = await Promise.all([
      readJson(url + '/alpha/billing/credits', key),
      readJson(url + '/alpha/billing/subscriptions', key),
      readJson(url + '/alpha/usage/summary', key),
    ])
    const plan = subscription.body?.data
    const denied = [credits, subscription].find(item => ['AUTH', 'INACTIVE'].includes(item.code))
    if (denied) return failure(denied, entry.value)
    const rejected = rejection(subscription.body) ?? rejection(credits.body) ?? rejection(plan)
    if (rejected) return rejected
    if (subscription.body?.success === true && plan === null) return { status: 'inactive' }
    if (!credits.ok) return failure(credits, entry.value)
    if (credits.body.error || credits.body.success === false) return { status: 'unsupported' }
    // Summary and plan metadata are optional. A missing summary must not
    // suppress usable rolling limits from the primary billing API.
    return parsedQuota({
      ...parseCommandCode(credits.body, plan, summary.body),
      expiresAt: expiresAt(plan?.expiresAt ?? plan?.expires_at ?? (canceled(plan) ? plan.currentPeriodEnd : undefined)),
    })
  }
  let result
  let path
  if (kind === 'gateway') {
    path = entry.path ?? '/v1/usage'
    result = await readJson(url + path, key)
    if (!entry.path && ([404, 405].includes(result.status) || result.code === 'FORMAT')) {
      path = '/api/usage/token/'
      result = await readJson(url + path, key)
    }
  } else {
    result = await readJson(url, key)
  }
  if (!result.ok) return failure(result, entry.value)
  const body = result.body
  const rejected = rejection(body)
  if (rejected) return rejected
  if (body.error || body.success === false) return { status: 'unsupported' }
  const parsed = kind === 'gateway' ? parseGateway(body)
    : kind === 'kimi-coding' ? parseKimiUsage(body) : parseOpenCodeGo(body)
  const value = parsedQuota(parsed)
  if (value.status === 'ok') {
    entry.path = path
    value.expiresAt ??= expiresAt(body.subscription?.expires_at ?? body.subscription?.expiresAt ?? body.expires_at ?? body.expiresAt)
  }
  return value
}

// Keep each credential's result and request together. Replacing the map drops
// removed routes immediately. A late response can only update its old entry.
async function refreshSources(ctx, options) {
  const cache = ctx.quotaCache
  const sources = await discoverProviders(ctx.host)
  const next = new Map()
  for (const source of sources) {
    const { identity, card, key, adapter } = source
    const entry = cache.entries.get(identity) ?? { at: 0 }
    next.set(identity, entry)
    entry.card = card
    const check = card.canCheck && options.check === card.id
    if (!adapter.url) {
      entry.value = { status: 'local' }
      continue
    }
    if (!key) {
      entry.value = { status: 'no-key' }
      continue
    }
    if (entry.value?.expiresAt <= Date.now()) entry.value = { status: 'inactive' }
    if (entry.pending) continue
    if (!check) {
      if (adapter.kind === 'gateway' && !entry.path) {
        entry.value ??= { status: 'local' }
        continue
      }
      if (!options.force && (['inactive', 'unsupported'].includes(entry.value?.status) ||
          Date.now() - entry.at < QUOTA_FRESH_MS)) continue
    }
    if (check) entry.value = undefined
    entry.pending = fetchProvider(source, entry)
      .catch(() => ({ status: 'unavailable' }))
      .then(value => {
        entry.value = value
        entry.at = Date.now()
        entry.pending = undefined
      })
  }
  cache.entries = next
}

/** Re-read the configured routes and credential identities even on cache hits.
 * Serialize only discovery, so slow upstreams cannot delay an account switch. */
async function collectQuota(ctx, options = {}) {
  const startedAt = Date.now()
  const cache = ctx.quotaCache
  const discovery = cache.discovery.then(() => refreshSources(ctx, options))
  cache.discovery = discovery.catch(() => { cache.entries.clear() })
  await discovery
  const entries = [...cache.entries.values()]
  if (options.wait || (!options.async && entries.some(entry => !entry.value))) {
    await Promise.all(entries.map(entry => entry.pending))
  }
  const current = [...cache.entries.values()]
  return {
    providers: current.map(entry => ({
      ...entry.card, windows: [], extras: [], ...(entry.value ?? { status: 'loading' }),
    })),
    fetchedAt: Math.max(0, ...current.map(entry => entry.at)) || Date.now(),
    durationMs: Date.now() - startedAt,
    refreshing: current.some(entry => !!entry.pending),
  }
}

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * @param {unknown} payload
 * @param {number} [status]
 * @returns {Response}
 */
function json(payload, status = 200) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' },
  })
}

/**
 * Handler for `GET /api/usage/report`.
 *
 * Kept as the one-call shape for an external consumer: it blocks for a provider
 * round trip when asked to force, and otherwise answers from cache while the
 * providers are revalidated behind the response. The panel itself uses the two
 * split routes so its local half never waits on the remote one.
 *
 * @param {any} ctx
 * @param {Request} request
 * @returns {Promise<Response>}
 */
async function handleReport(ctx, request) {
  const force = request.headers.get('x-usage-force') === '1'
  try {
    const usage = await usageReport(ctx, force)
    const quota = await collectQuota(ctx, { force, wait: force })
    return json({
      ok: true,
      generatedAt: Date.now(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      usage,
      quota,
    })
  } catch {
    return json({ ok: false, code: 'INTERNAL', message: '暂时无法读取用量报告。' })
  }
}

/**
 * Handler for `GET /api/usage/usage` — the local half.
 *
 * @param {any} ctx
 * @param {Request} request
 * @returns {Promise<Response>}
 */
async function handleUsage(ctx, request) {
  const force = request.headers.get('x-usage-force') === '1'
  try {
    const usage = await usageReport(ctx, force)
    return json({
      ok: true,
      generatedAt: Date.now(),
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      usage,
    })
  } catch (error) {
    return json({ ok: false, code: 'INTERNAL', message: String(error?.message ?? error) })
  }
}

/**
 * Handler for `GET /api/usage/quota` — the remote half.
 *
 * `x-usage-force: 1` revalidates synchronously (the panel's Refresh button);
 * a plain GET answers from cache and revalidates in the background.
 * The panel also sends x-usage-async to receive individual updates as they
 * arrive. x-usage-check names one configured gateway for an opt-in check.
 *
 * @param {any} ctx
 * @param {Request} request
 * @returns {Promise<Response>}
 */
async function handleQuota(ctx, request) {
  const force = request.headers.get('x-usage-force') === '1'
  try {
    const background = request.headers.get('x-usage-async') === '1'
    const check = request.headers.get('x-usage-check')
    const quota = await collectQuota(ctx, {
      force, wait: force && !background, async: background, check: check ? decodeURIComponent(check) : undefined,
    })
    return json({ ok: true, generatedAt: Date.now(), quota })
  } catch {
    return json({ ok: false, code: 'INTERNAL', message: '暂时无法读取服务配置。' })
  }
}

/**
 * Register the plugin's three routes on the shared `/api` channel, and warm the
 * caches so the panel's first open is a cache hit.
 *
 * The warm-up is why opening Settings → 用量 is instant even on a fresh boot:
 * the panel's own numbers are folded here, and the provider round trip that used
 * to block the first render has already happened by the time a human clicks.
 * The interval keeps that true without hammering the providers.
 *
 * @param {any} host
 */
export function apply(host, config = {}) {
  const ctx = createRuntime(host)
  const { ledgerRuntime } = ctx
  host.provide?.('dshUsageLedger', deletionAccounting(ctx))
  const configured = config?.syncIntervalMs
  const syncIntervalMs =
    typeof configured === 'number' && Number.isFinite(configured) && configured >= LEDGER_SYNC_MIN_MS
      ? Math.round(configured)
      : LEDGER_SYNC_MS
  for (const [path, handler, label] of [
    ['/api/usage/usage', handleUsage, 'usage route'],
    ['/api/usage/quota', handleQuota, 'quota route'],
    ['/api/usage/report', handleReport, 'report route'],
  ]) {
    host.effect(
      () =>
        host.connection.fetch.register({
          path,
          methods: ['GET'],
          requestBody: 'buffered',
          fetch: (request) => handler(ctx, request),
        }),
      `dsh-usage: ${label}`,
    )
  }

  host.effect(() => {
    let stopped = false
    /** Advance the ledger, ignoring a failure: the next tick retries. */
    const advance = () => {
      const { persistence } = ctx
      if (persistence === undefined) return
      ensureLedgerSynced(ledgerRuntime, persistence).catch(() => {
        /* a sync failure is surfaced in the payload's warnings, not thrown here */
      })
    }
    const warm = async () => {
      try {
        await usageReport(ctx, true)
      } catch {
        /* a warm-up failure is not a request failure */
      }
      try {
        if (!stopped) await collectQuota(ctx, { async: true })
      } catch {
        /* ditto */
      }
    }
    const initial = setTimeout(() => {
      if (!stopped) void warm()
    }, WARMUP_DELAY_MS)
    // No timer may hold the Host process open on its own.
    if (typeof initial.unref === 'function') initial.unref()
    const quota = setInterval(() => {
      if (!stopped) void collectQuota(ctx, { async: true }).catch(() => {})
    }, QUOTA_BACKGROUND_MS)
    if (typeof quota.unref === 'function') quota.unref()
    // The ledger's own cadence, independent of the provider cadence: usage is a
    // local fact and must keep advancing even when every provider is unreachable.
    const ledger = setInterval(() => {
      if (!stopped) advance()
    }, syncIntervalMs)
    if (typeof ledger.unref === 'function') ledger.unref()
    return () => {
      stopped = true
      clearTimeout(initial)
      clearInterval(quota)
      clearInterval(ledger)
      // A shutdown must not drop the tick that just landed in memory.
      if (ledgerRuntime.dirty && ledgerRuntime.ledger !== undefined && ledgerRuntime.path !== undefined) {
        try {
          ledgerRuntime.ledger = saveLedgerMerged(ledgerRuntime.path, ledgerRuntime.ledger)
        } catch {
          /* the previous successful write stands */
        }
      }
    }
  }, 'dsh-usage: cache warm-up')
}
