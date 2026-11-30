/**
 * The model directory answers ONE ACCOUNT CLASS at a time.
 *
 * WHAT THE REPORTER SAW. They hold both a personal and an enterprise CN account.
 * With the personal one selected, the picker offered 17 models and no `gpt-*`,
 * `claude-*` or `gemini-*` rows at all; pressing "refresh" re-read the same
 * account's document and changed nothing. Selecting the enterprise account made
 * all of them appear. The upstream publishes the directory PER CLASS — measured
 * on five credentials of the same machine: four personal ones each answer 17
 * `cli` rows, the enterprise one answers 38 — so "the model does not exist for
 * me" was really "I asked as the other class".
 *
 * WHAT WAS ASKED FOR, and what these tests pin. Showing the rows anyway is the
 * tempting fix and the wrong one: a row a personal account cannot serve would
 * fail at request time with `11158`, which is a worse experience than not
 * listing it. So the roster is the UNION over the region's local credentials,
 * and the rows a personal account cannot reach carry `enterpriseOnly` — the
 * honest statement the card and the picker can both draw.
 *
 * FOUR THINGS HAVE TO HOLD:
 *
 *   1. The marker is a fact about the CLASS, never about the selection. An id is
 *      gated iff an ENTERPRISE roster published it and NO personal roster did.
 *      The first implementation asked "was it absent from the selected account's
 *      document", which is a different question: personal accounts do not all
 *      answer the same document either, so rows belonging to another personal
 *      account got stamped enterprise-only. On the real vault that produced 43
 *      marks of which 13 were wrong (`glm-5.3`, `glm-5.4`, `step-5`, …).
 *   2. When the SELECTED account is enterprise, nothing is gated. It can reach
 *      every row of the union, so a warning would be noise — and with the old
 *      rule it inverted outright: the personal-only rows became the "missing"
 *      ones and were labelled enterprise-only, exactly backwards.
 *   3. The marker is stamped across the WHOLE roster, so a shared row loses a
 *      marker an earlier read left on it. Ids and capabilities can be identical
 *      while the gate moves under them.
 *   4. `11158` / `11102` classify as `enterprise_only`, NOT as `client`, and the
 *      pool benches the account on the SHORT clock only.
 */
import { describe, expect, it } from 'vitest'
import { catalogFingerprint, overlayLiveCapabilities } from '../src/catalog-sync.ts'
import { exclusionOf } from '../src/account-pool.ts'
import type { WorkBuddyPoolProbe } from '../src/account-pool.ts'
import { outcomeOfFailure } from '../src/probe.ts'
import { classGate, mergeRosters, withClassMarkers } from '../src/roster-union.ts'
import type { WorkBuddyRosterSource } from '../src/roster-union.ts'
import { classifyUpstreamError } from '../src/upstream.ts'
import type { WorkBuddyUpstreamModel } from '../src/upstream.ts'

function model(id: string, extra: Partial<WorkBuddyUpstreamModel> = {}): WorkBuddyUpstreamModel {
  return { id, name: id, contextWindow: 200_000, maxTokens: 32_000, ...extra }
}

const personal = (...ids: string[]): WorkBuddyRosterSource => ({
  accountClass: 'personal',
  models: ids.map(id => model(id)),
})

const enterprise = (...ids: string[]): WorkBuddyRosterSource => ({
  accountClass: 'enterprise',
  models: ids.map(id => model(id)),
})

/** The gated subset of a union, as a sorted array — the whole assertion surface. */
function gated(
  primary: WorkBuddyRosterSource,
  extras: readonly WorkBuddyRosterSource[],
): string[] {
  const union = mergeRosters(primary.models, extras)
  const stamped = withClassMarkers(union.models, classGate(primary, extras))
  return stamped.filter((entry: WorkBuddyUpstreamModel) => entry.enterpriseOnly === true)
    .map((entry: WorkBuddyUpstreamModel) => entry.id).sort()
}

describe('the roster union', () => {
  it('marks the rows only an ENTERPRISE roster published, and keeps the primary order', () => {
    const primary = personal('glm-5.3', 'deepseek-v4.1-flash')
    const extras = [enterprise('gemini-3.5-flash', 'glm-5.3', 'gpt-6-sol')]
    const union = mergeRosters(primary.models, extras)
    expect(union.models.map((entry: WorkBuddyUpstreamModel) => entry.id)).toEqual([
      'glm-5.3',
      'deepseek-v4.1-flash',
      'gemini-3.5-flash',
      'gpt-6-sol',
    ])
    // The shared id keeps the PRIMARY entry, unflagged: a personal roster
    // publishes it, so a personal account can serve it.
    expect(union.models[0]?.enterpriseOnly).toBeUndefined()
    expect([...classGate(primary, extras)].sort()).toEqual(['gemini-3.5-flash', 'gpt-6-sol'])
    expect(union.addedIds).toEqual(['gemini-3.5-flash', 'gpt-6-sol'])
  })

  it('does NOT mark a row that another PERSONAL account publishes', () => {
    // This is the direction bug, stated directly. `glm-5.4` is absent from the
    // selected account's own answer but present in a second personal account's,
    // so it is reachable by a personal credential and must never say
    // "enterprise only".
    expect(gated(personal('glm-5.3'), [personal('glm-5.4'), enterprise('gpt-6-sol')]))
      .toEqual(['gpt-6-sol'])
  })

  it('marks nothing when the SELECTED account is the enterprise one', () => {
    // The selected account can reach everything in the union, so there is no
    // gate to warn about. The old rule inverted here and stamped the
    // personal-only rows as enterprise-only.
    expect(gated(enterprise('gpt-6-sol', 'gemini-3.5-flash'), [
      personal('glm-5.3', 'glm-5.4', 'step-5'),
    ])).toEqual([])
  })

  it('marks nothing when a personal roster also publishes the row', () => {
    expect(gated(personal('glm-5.3'), [enterprise('glm-5.3')])).toEqual([])
  })

  it('is a no-op for an empty extra list', () => {
    const primary = personal('glm-5.3')
    const union = mergeRosters(primary.models, [])
    expect(union.models.map((entry: WorkBuddyUpstreamModel) => entry.id)).toEqual(['glm-5.3'])
    expect(union.addedIds).toEqual([])
    expect(classGate(primary, []).size).toBe(0)
  })

  it('ignores a marker an incoming row already carried, and decides from the class', () => {
    // A saved roster passed back in may still carry a stale `true`. The merge
    // must not trust it: the marker is derived from who published what.
    const stale = { ...model('glm-5.3'), enterpriseOnly: true }
    const primary = personal('glm-5.4')
    const extras = [{ accountClass: 'personal' as const, models: [stale] }]
    const union = mergeRosters(primary.models, extras)
    expect(union.models.find((entry: WorkBuddyUpstreamModel) => entry.id === 'glm-5.3')?.enterpriseOnly)
      .toBeUndefined()
    expect([...classGate(primary, extras)]).toEqual([])
  })

  it('keeps a row UNGATED when a personal account we did not select publishes it', () => {
    // The whole point of reading every personal roster. `glm-5.4` is missing
    // from the selected account's own answer, so a gate computed from the
    // selection alone would stamp it enterprise-only — and a personal account
    // could in fact serve it.
    expect(gated(personal('glm-5.3'), [personal('glm-5.4'), enterprise('gpt-6-sol')]))
      .toEqual(['gpt-6-sol'])
  })
})

describe('stamping the marker across the whole roster', () => {
  it('adds a marker to a row that is now gated', () => {
    const stamped = withClassMarkers([model('gpt-6-sol')], new Set(['gpt-6-sol']))
    expect(stamped[0]?.enterpriseOnly).toBe(true)
  })

  it('CLEARS a marker from a row that is no longer gated, by deleting the key', () => {
    const stamped = withClassMarkers(
      [{ ...model('gpt-6-sol'), enterpriseOnly: true }],
      new Set(),
    )
    // Deleted rather than set to `false`: an explicit `undefined` survives
    // `structuredClone` and the strict JSON codec then rejects the whole save.
    expect('enterpriseOnly' in stamped[0]!).toBe(false)
  })
})

describe('the class-gate error family', () => {
  it('classifies 11158 as enterprise_only rather than as a client error', () => {
    const body = '{"error":{"code":11158,"msg":"model [gpt-6-sol] is not allowed for user type [personal_free_user]"}}'
    expect(classifyUpstreamError(400, body)).toBe('enterprise_only')
    // The code alone is enough — the envelope spelling varies.
    expect(classifyUpstreamError(400, '{"code":11158}')).toBe('enterprise_only')
    // So is the class name on its own: `msg` is the only place some bodies carry it.
    expect(classifyUpstreamError(400, '{"msg":"not allowed for user type [personal_free_user]"}')).toBe('enterprise_only')
  })

  it('classifies 11102 as enterprise_only too — it is the same fact, spelled differently', () => {
    expect(classifyUpstreamError(400, '{"code":11102,"msg":"model [gemini-3.5-flash] service info not found"}')).toBe('enterprise_only')
  })

  it('leaves an unrelated 400 as a client error', () => {
    expect(classifyUpstreamError(400, '{"code":11133,"msg":"Invalid request parameter"}')).toBe('client')
  })

  it('maps both to the probe outcome the card renders', () => {
    expect(outcomeOfFailure(400, '{"code":11158,"msg":"not allowed for user type [personal_free_user]"}'))
      .toBe('enterprise-only')
    expect(outcomeOfFailure(400, '{"code":11102,"msg":"service info not found"}'))
      .toBe('enterprise-only')
  })
})

describe('how long a class-gate refusal benches the account', () => {
  const probe = (atMs: number, outcome: WorkBuddyPoolProbe['outcome']): WorkBuddyPoolProbe => ({
    outcome,
    atMs,
    source: 'live-request',
    modelId: 'gpt-6-sol',
  })

  it('uses the SHORT model-busy clock, not the 30-minute unknown one', () => {
    const now = 1_000_000
    const fresh = probe(now, 'enterprise-only')
    // Inside the two-minute window: the account steps aside so the request can
    // reach an enterprise member.
    expect(exclusionOf(fresh, now + 1_000)).toBe('enterprise-only')
    // Past it: the account is a candidate again. A healthy credential must not
    // stay idled for a request aimed at the wrong class.
    expect(exclusionOf(fresh, now + 2 * 60_000 + 1)).toBeUndefined()
  })

  it('does not bench it for 30 minutes the way an unknown failure would', () => {
    const now = 1_000_000
    const failure = probe(now, 'enterprise-only')
    expect(exclusionOf(failure, now + 10 * 60_000)).toBeUndefined()
  })
})

describe('how the marker survives a save and a later read', () => {
  const saved = (id: string, extra: Record<string, unknown> = {}) => ({
    id,
    name: id,
    contextWindow: 1_000_000,
    maxTokens: 64_000,
    ...extra,
  })

  it('lets the live roster CLEAR a saved marker, not just set one', () => {
    // The marker is a fact about the CLASS, so it stops being true the moment
    // the union is read with an enterprise selection. The first version of this
    // overlay copied only fields the live entry HAS, which would have left a
    // saved `true` warning about a model the new selection serves.
    const merged = overlayLiveCapabilities(
      saved('gpt-6-sol', { enterpriseOnly: true }),
      saved('gpt-6-sol'),
    )
    expect('enterpriseOnly' in merged).toBe(false)
  })

  it('applies a marker the live roster added', () => {
    const merged = overlayLiveCapabilities(
      saved('gpt-6-sol'),
      saved('gpt-6-sol', { enterpriseOnly: true }),
    )
    expect(merged.enterpriseOnly).toBe(true)
  })

  it('counts the marker in the fingerprint, so switching class writes the repair', () => {
    // Ids and capabilities can be identical while the class changes under them —
    // same rows, now served instead of warned. A fingerprint that ignored the
    // marker would read that as "no change" and leave the stale warnings on disk.
    const warned = [saved('gpt-6-sol', { enterpriseOnly: true })]
    const served = [saved('gpt-6-sol')]
    expect(catalogFingerprint(warned)).not.toBe(catalogFingerprint(served))
  })
})
