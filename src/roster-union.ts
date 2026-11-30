/**
 * The roster a region OFFERS, as opposed to the roster ONE account can serve.
 *
 * THE DEFECT THIS MODULE EXISTS FOR. The upstream publishes a
 * different model directory per ACCOUNT CLASS, not per machine: a personal CN
 * credential's `/v3/config` answers 17 `cli` rows, an enterprise CN credential's
 * answers 38 — measured on five credentials of the same machine. The extra rows
 * are the `gpt-*` / `claude-*` / `gemini-*` families a personal user cannot
 * reach, so reading only the SELECTED account's document hid models the user's
 * own pool could serve, and pressing "refresh" re-read that same document and
 * changed nothing.
 *
 * WHAT THIS MODULE DOES, and what it deliberately does NOT do.
 *
 * It merges the rosters read from the region's other credentials over the
 * selected account's, so the OFFER is the union. Rows that only an ENTERPRISE
 * credential publishes are marked `enterpriseOnly` — the honest statement "this
 * row exists, and a personal account cannot serve it".
 *
 * ⚠️ THE MARKER IS A FACT ABOUT THE CLASS, NEVER ABOUT THE SELECTION. The first
 * version of this module marked "every row the selected account's document did
 * not carry", which is a different and WRONG question: two personal accounts and
 * one enterprise account answer three different documents, so a row absent from
 * the selected account is just as likely to belong to another personal account.
 * It also inverted whenever the selected account HAPPENED to be the enterprise
 * one — at that point the personal-only rows (`glm-5.3`, `glm-5.4`, `step-5`, …)
 * became the "missing" ones and got stamped "enterprise only", which is exactly
 * backwards. Measured on the real vault: 43 rows marked, 13 of them wrongly.
 *
 * So the inputs are tagged with the class each roster came from, and a row is
 * gated only when the enterprise side publishes it and NO personal side does.
 * When the selected account is itself enterprise, nothing is marked at all —
 * there is no class gate to warn about.
 */

import type { WorkBuddyUpstreamModel } from './upstream.ts'

/** Which side of the class gate a roster was read as. */
export type WorkBuddyAccountClass = 'personal' | 'enterprise'

/** One credential's directory, tagged with the class it answered as. */
export interface WorkBuddyRosterSource {
  readonly accountClass: WorkBuddyAccountClass
  readonly models: readonly WorkBuddyUpstreamModel[]
}

/** The union of several rosters, plus the rows it added. */
export interface WorkBuddyRosterUnion {
  readonly models: WorkBuddyUpstreamModel[]
  /** The ids `extras` contributed — in the order they were appended. */
  readonly addedIds: readonly string[]
}

/**
 * Merge `extras` into `primary` WITHOUT deciding any marker.
 *
 * ORDER: `primary` comes first and keeps ITS order — it is the account the user
 * selected, so its directory is the one the card has always shown, and a merge
 * that reshuffled it would read as a regression. Rows from `extras` are appended
 * in their own order.
 *
 * IDENTITY: `primary` wins every shared id (its capability fields, its promos).
 * `extras` is consulted only for ids `primary` does not carry.
 *
 * MARKERS ARE STRIPPED from every appended row. A source may be a saved roster
 * from an earlier session, whose flags describe whichever account was selected
 * then; letting them through would let a stale marker survive a class that no
 * longer warrants it. {@link classGate} + {@link withClassMarkers} decide the
 * markers afterwards, once, from the full picture.
 */
export function mergeRosters(
  primary: readonly WorkBuddyUpstreamModel[],
  extras: readonly WorkBuddyRosterSource[],
): WorkBuddyRosterUnion {
  const known = new Set(primary.map(model => model.id))
  const models: WorkBuddyUpstreamModel[] = [...primary]
  const addedIds: string[] = []
  for (const source of extras) {
    for (const model of source.models) {
      if (known.has(model.id)) continue
      known.add(model.id)
      const { enterpriseOnly: _ignored, ...rest } = model as WorkBuddyUpstreamModel & { enterpriseOnly?: boolean }
      models.push(rest as WorkBuddyUpstreamModel)
      addedIds.push(model.id)
    }
  }
  return { models, addedIds }
}

/**
 * The ids a PERSONAL account cannot reach: published by an enterprise roster and
 * by no personal one.
 *
 * ⚠️ THE INPUTS MUST BE RAW ANSWERS, NOT A ROSTER THAT WAS ALREADY MERGED over a
 * saved directory. A merged roster carries rows from earlier sessions, so a row
 * only an enterprise account ever published would count as "a personal account
 * publishes this" and silently lose its marker. Callers that need the gate for a
 * display roster therefore compute it from the answers and stamp it afterwards —
 * see the boot seed in `src/index.ts`.
 *
 * When `primary` is itself an enterprise answer the gate is EMPTY: that account
 * reaches every row of the union, so a warning would be noise.
 */
export function classGate(
  primary: WorkBuddyRosterSource,
  extras: readonly WorkBuddyRosterSource[],
): Set<string> {
  const gated = new Set<string>()
  if (primary.accountClass === 'enterprise') return gated
  const personal = new Set<string>()
  const enterprise = new Set<string>()
  const note = (source: WorkBuddyRosterSource): void => {
    const into = source.accountClass === 'enterprise' ? enterprise : personal
    for (const model of source.models) into.add(model.id)
  }
  note(primary)
  for (const source of extras) note(source)
  for (const id of enterprise) if (!personal.has(id)) gated.add(id)
  return gated
}

/**
 * Stamp the class marker across a WHOLE roster: `true` for the ids in `gated`,
 * and the key DELETED for everything else.
 *
 * Applied to the final roster rather than to the rows a merge appended, because
 * the id set can be unchanged while the gate moves under it — switching the
 * selected account from personal to enterprise turns the same rows from
 * "warned" to "served" — and because a saved directory carries the markers of
 * whichever class was selected when it was written.
 *
 * The key is deleted rather than set to `false` for the same reason
 * `resolveRoster` deletes `busyLevel`: an explicit `undefined` survives
 * `structuredClone` and the settings write path's strict JSON codec rejects the
 * whole save.
 */
export function withClassMarkers(
  models: readonly WorkBuddyUpstreamModel[],
  gated: ReadonlySet<string>,
): WorkBuddyUpstreamModel[] {
  return models.map((model) => {
    const shouldMark = gated.has(model.id)
    if (shouldMark) return model.enterpriseOnly === true ? model : { ...model, enterpriseOnly: true }
    if (model.enterpriseOnly !== true) return model
    const { enterpriseOnly: _stale, ...rest } = model as WorkBuddyUpstreamModel & { enterpriseOnly?: boolean }
    return rest as WorkBuddyUpstreamModel
  })
}
