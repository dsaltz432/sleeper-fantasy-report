import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'
import { sleeper as defaultApi, projections as defaultProj } from './sleeper.js'
import { resolveLeagueId, score } from './projections.js'

// Live mode: where every team stands in the week being played, and how much of
// its lineup is still to play. Scores come from Sleeper, game clocks from ESPN's
// public scoreboard. The page turns this into live odds; the server keeps a
// checkpoint every 30 minutes so the page can show how the odds moved.

const ESPN = 'https://site.api.espn.com/apis/site/v2/sports/football/nfl/scoreboard'
const ESPN_TO_SLEEPER = { WSH: 'WAS' }
const QUARTER = 15 * 60

/** Share of an NFL game still to play: 1 before kickoff, 0 once it's final. */
export function gameLeft(status) {
  const state = status?.type?.state
  if (state === 'pre') return 1
  if (state !== 'in') return 0
  const period = Number(status.period) || 1
  if (period > 4) return 0.02 // overtime: next to nothing left
  return Math.min(1, Math.max(0, ((4 - period) * QUARTER + (Number(status.clock) || 0)) / (4 * QUARTER)))
}

/**
 * One NFL week: left = { NFL team (Sleeper abbreviation): share of its game still to play },
 * kickoffs = every game's start time (ISO), earliest first.
 */
export async function nflGames(season, week, { fetchJson = defaultFetchJson } = {}) {
  const d = await fetchJson(`${ESPN}?seasontype=2&week=${week}&dates=${season}`)
  const left = {}, kickoffs = new Set()
  for (const e of d?.events ?? []) {
    const c = e.competitions?.[0]
    const share = gameLeft(c?.status ?? e.status)
    const at = Date.parse(c?.date ?? e.date)
    if (at) kickoffs.add(new Date(at).toISOString())
    for (const t of c?.competitors ?? []) {
      const ab = t.team?.abbreviation
      if (ab) left[ESPN_TO_SLEEPER[ab] ?? ab] = share
    }
  }
  if (!Object.keys(left).length) throw new Error(`no NFL games found for week ${week}`)
  return { left, kickoffs: [...kickoffs].sort() }
}

async function defaultFetchJson(url) {
  const res = await fetch(url, { signal: AbortSignal.timeout(30_000) })
  if (!res.ok) throw new Error(`${url} -> ${res.status}`)
  return res.json()
}

/**
 * The week in progress, in the shape the page reads (L.liveWeek):
 * { week, status: 'pre' | 'live' | 'final', teams: { rosterId: { pts, frac, left } }, kickoffs: [ISO time] }
 * pts is the score so far; frac is the share of the team's projected starting
 * lineup still to play (1 before any of its players kick off, 0 when all are done).
 * Returns { status: 'off' } outside the regular season.
 */
export async function buildLive({ api = defaultApi, proj = defaultProj, games = nflGames, env = process.env, now = new Date(), cache = {} } = {}) {
  const leagueId = await resolveLeagueId(api, env)
  const league = await api.league(leagueId)
  if (!league) throw new Error(`league ${leagueId} not found`)
  const st = league.settings ?? {}
  const regSeasonWeeks = (Number(st.playoff_week_start) || 15) - 1
  const week = Number(st.last_scored_leg ?? 0) + 1
  const base = { leagueId, week, updatedAt: now.toISOString() }
  if (week > regSeasonWeeks) return { ...base, status: 'off' }

  // Player projections change slowly; reuse them for an hour
  const key = `${league.season}:${week}`
  if (!cache.proj || cache.proj.key !== key || now - cache.proj.at > 60 * 60 * 1000) {
    const rows = await proj.week(league.season, week)
    const pts = {}, team = {}
    for (const r of rows) {
      pts[r.player_id] = Math.max(pts[r.player_id] ?? 0, score(r.stats ?? {}, league.scoring_settings ?? {}))
      team[r.player_id] ??= r.team ?? r.player?.team
    }
    cache.proj = { key, at: now, pts, team }
  }
  const [matchups, { left, kickoffs }] = await Promise.all([api.matchups(leagueId, week), games(league.season, week)])
  const { pts: projPts, team } = cache.proj

  const teams = {}
  for (const m of matchups) {
    let full = 0, rest = 0
    for (const pid of m.starters ?? []) {
      if (!pid || pid === '0') continue
      const p = projPts[pid] ?? 0
      const nfl = team[pid] ?? (left[pid] != null ? pid : null) // team defenses are keyed by team
      const l = nfl && left[nfl] != null ? left[nfl] : 0 // no game this week: nothing left
      full += p; rest += p * l
    }
    teams[m.roster_id] = { pts: round2(m.points ?? 0), frac: full > 0 ? round3(rest / full) : 0, left: round1(rest) }
  }
  const shares = Object.values(left)
  const status = shares.every((x) => x === 1) ? 'pre' : shares.every((x) => x === 0) ? 'final' : 'live'
  return { ...base, status, teams, kickoffs }
}

const round1 = (v) => Math.round(v * 10) / 10
const round2 = (v) => Math.round(v * 100) / 100
const round3 = (v) => Math.round(v * 1000) / 1000

/**
 * Keep the live state fresh. A checkpoint is saved every intervalMs (default
 * 30 minutes, on the hour and half hour) while the week is under way and
 * something changed; checkpoints are kept in `file` so a restart doesn't lose
 * them. get() rebuilds on request if the copy is over a minute old, so a page
 * refresh always sees the latest scores.
 */
export function startLiveTracking({
  build = buildLive,
  intervalMs = Number(process.env.LIVE_INTERVAL_MS) || 30 * 60 * 1000,
  file = process.env.LIVE_HISTORY_FILE || new URL('../data/live-history.json', import.meta.url).pathname,
  maxAgeMs = 60 * 1000,
  timers = true,
} = {}) {
  const cache = {}
  let current = null
  let pending = null
  let history = { week: null, leagueId: null, checkpoints: [] }
  const loaded = readFile(file, 'utf8').then((t) => { history = JSON.parse(t) }).catch(() => {})

  const refresh = () => {
    pending ??= build({ cache })
      .then((s) => { current = s; return s })
      .finally(() => { pending = null })
    return pending
  }

  async function checkpoint() {
    await loaded
    let s
    try { s = await refresh() } catch (e) { console.error('[live] refresh failed:', e.message); return }
    if (s.status === 'off' || s.status === 'pre') return
    if (history.week !== s.week || history.leagueId !== s.leagueId) history = { week: s.week, leagueId: s.leagueId, checkpoints: [] }
    const last = history.checkpoints.at(-1)
    if (last && JSON.stringify(last.teams) === JSON.stringify(s.teams)) return
    history.checkpoints.push({ at: s.updatedAt, teams: s.teams })
    console.log(`[live] checkpoint ${history.checkpoints.length} for week ${s.week}`)
    try {
      await mkdir(dirname(file), { recursive: true })
      await writeFile(file, JSON.stringify(history))
    } catch (e) { console.error('[live] could not save checkpoints:', e.message) }
  }

  if (timers) {
    checkpoint()
    // Line up with the clock (:00 and :30), then every intervalMs
    const wait = intervalMs - (Date.now() % intervalMs)
    setTimeout(() => { checkpoint(); setInterval(checkpoint, intervalMs).unref() }, wait).unref()
  }

  return {
    checkpoint,
    async get() {
      await loaded
      if (!current || Date.now() - Date.parse(current.updatedAt) > maxAgeMs) {
        try { await refresh() } catch (e) { if (!current) throw e; console.error('[live] refresh failed:', e.message) }
      }
      const same = history.week === current.week && history.leagueId === current.leagueId
      return { ...current, intervalMs, checkpoints: same ? history.checkpoints : [] }
    },
  }
}
