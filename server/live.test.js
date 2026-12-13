import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { buildLive, gameLeft } from './live.js'

test('gameLeft follows the game clock', () => {
  assert.equal(gameLeft({ type: { state: 'pre' } }), 1)
  assert.equal(gameLeft({ type: { state: 'post' } }), 0)
  assert.equal(gameLeft({ type: { state: 'in' }, period: 2, clock: 0 }), 0.5) // halftime
  assert.equal(gameLeft({ type: { state: 'in' }, period: 3, clock: 450 }), 0.375)
})

test('buildLive weighs each starter by projection and how much of his game is left', async () => {
  const api = {
    state: async () => ({ season: '2026' }),
    userLeagues: async () => [{ name: 'The last league', league_id: 'L1' }],
    league: async () => ({ season: '2026', settings: { playoff_week_start: 15, last_scored_leg: 13 }, scoring_settings: { pass_td: 5 } }),
    matchups: async () => [
      { roster_id: 1, matchup_id: 1, points: 30, starters: ['a', 'b', '0'] },
      { roster_id: 2, matchup_id: 1, points: 12, starters: ['c', 'BUF'] },
    ],
  }
  const row = (id, team, td) => ({ player_id: id, team, stats: { pass_td: td } })
  const proj = { week: async () => [row('a', 'KC', 4), row('b', 'NE', 2), row('c', 'KC', 2), row('BUF', 'BUF', 2)] }
  const games = async () => ({ left: { KC: 0, NE: 0.5, BUF: 1 }, kickoffs: ['2026-12-13T18:00:00.000Z'] })
  const s = await buildLive({ api, proj, games, env: {} })
  assert.equal(s.week, 14)
  assert.equal(s.status, 'live')
  assert.deepEqual(s.kickoffs, ['2026-12-13T18:00:00.000Z'])
  assert.deepEqual(s.teams[1], { pts: 30, frac: 0.167, left: 5 }) // 5 of 30 projected points left
  assert.deepEqual(s.teams[2], { pts: 12, frac: 0.5, left: 10 })
})

test('a team with every starter finished cannot move in the live simulation', () => {
  const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
  const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
  const load = (code) => { const c = { module: { exports: {} } }; vm.runInNewContext(code, c); return c.module.exports }
  const L = JSON.parse(JSON.stringify(load(scripts[0])))
  for (const w of [12, 13]) for (const id in L.matchups[w]) L.matchups[w][id][1] = 120 + Number(id)
  const Engine = load(scripts[1])
  const base = { ...L, lastScoredWeek: 13 }
  const teams = {}
  Engine.teamIds(base).forEach((id) => { teams[id] = { pts: 100, frac: 0 } })
  const [a, b] = Engine.pairs(base.matchups[14])[0]
  teams[a] = { pts: 150, frac: 0 }
  const live = { ...base, liveWeek: { week: 14, teams } }
  const g = Engine.liveGame(live, Engine.model(base), a, b)
  assert.equal(g.pa, 1)
  const R = Engine.simulate(live, 2000)
  assert.ok(Math.abs(R.teams[a].projWins - (Engine.stats(base, 13)[a].w + 1)) < 1e-9) // always wins its game
})
