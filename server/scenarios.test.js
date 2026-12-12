import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'

// The engine lives inline in the page, so pull the first two scripts out of it.
const html = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8')
const scripts = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1])
const load = (code) => { const c = { module: { exports: {} } }; vm.runInNewContext(code, c); return c.module.exports }
const LEAGUE = load(scripts[0])
const Engine = load(scripts[1])

function rng(a) { return () => { a |= 0; a = a + 0x6D2B79F5 | 0; let t = Math.imul(a ^ a >>> 15, 1 | a); t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t; return ((t ^ t >>> 14) >>> 0) / 4294967296 } }
const score = (r, spread) => Math.round((140 + spread * (r() + r() + r() - 1.5)) * 100) / 100

// The snapshot season with weeks 12 and 13 filled in, so only week 14 is left
function leagueBeforeFinalWeek(r) {
  const L = structuredClone(JSON.parse(JSON.stringify(LEAGUE)))
  for (const w of [12, 13]) for (const id in L.matchups[w]) L.matchups[w][id][1] = score(r, 60)
  return { ...L, lastScoredWeek: 13 }
}

function playFinalWeek(L, r, spread) {
  const ids = Engine.teamIds(L), s = Engine.stats(L, 13), wins = {}, pf = {}, won = {}
  const wk = {}
  ids.forEach((id) => { wk[id] = score(r, spread); pf[id] = s[id].pf + wk[id]; wins[id] = s[id].w })
  for (const [a, b] of Engine.pairs(L.matchups[14])) { const w = wk[a] > wk[b] ? a : b; wins[w]++; won[w] = true }
  return { pf, won, order: Array.from(Engine.seed(ids, wins, pf)) }
}

// Apply the stated conditions to a played-out week
function meets(goal, t, g) {
  const ahead = (th) => { const c = g.won[th.id] ? th.win : th.lose; return c === 'ahead' || (c === 'pts' && g.pf[th.id] > g.pf[t]) }
  if (goal.record && goal.record.threats.filter(ahead).length <= goal.record.allowed) return true
  if (!goal.points) return false
  return goal.points.threats.filter((th) => g.order.indexOf(th.id) >= 4 && g.pf[th.id] > g.pf[t]).length <= goal.points.allowed
}

test('final-week conditions match the actual seeding in every played-out week', () => {
  const r = rng(7)
  const seen = { in: 0, out: 0, open: 0 }
  for (let k = 0; k < 40; k++) {
    const L = leagueBeforeFinalWeek(r)
    const F = Engine.finalWeek(L, false)
    for (let n = 0; n < 150; n++) {
      const g = playFinalWeek(L, r, n % 2 ? 60 : 250) // ordinary and wild scores
      for (const t of Engine.teamIds(L)) {
        const f = F[t][g.won[t] ? 'win' : 'lose'], seed = g.order.indexOf(t)
        for (const [goal, made] of [[f.playoffs, seed < 6], [f.bye, seed < 2]]) {
          seen[goal.verdict]++
          if (goal.verdict !== 'open') assert.equal(goal.verdict === 'in', made)
          assert.equal(meets(goal, t, g), made)
        }
      }
    }
  }
  assert.ok(seen.in && seen.out && seen.open)
})

test('final-week scenarios only exist when one week is left', () => {
  assert.equal(Engine.finalWeek(LEAGUE, false), null)
})
