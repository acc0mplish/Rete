import { isDeepStrictEqual } from 'node:util'
import { updateCampaignId, updateRowsById, updateTarget, updateTime } from './update-preview.mjs'

export function syntheticUpdateAuthority() {
  return {
    session: { id: 'prd-517-session', actor: 'prd-517-operator', revision: 1, active: true },
    approval: { id: 'prd-517-approval', campaignId: updateCampaignId, revision: 1, active: true },
  }
}

export function updateConfirmation(plan, approvedAt) {
  return { ...plan, ...syntheticUpdateAuthority(), approvedAt }
}

export function matchesUpdateConfirmation(plan, confirmation, now) {
  return updateTime(now) && isDeepStrictEqual(confirmation, updateConfirmation(plan, now))
}

export function recheckUpdateBinding(confirmation, roster, live, now) {
  const authority = syntheticUpdateAuthority()
  if (!confirmation || !updateTime(now) || now < confirmation.approvedAt ||
      live?.checkedAt !== now || !isDeepStrictEqual(confirmation.session, authority.session) ||
      !isDeepStrictEqual(confirmation.approval, authority.approval) ||
      !isDeepStrictEqual(live.session, confirmation.session) ||
      !isDeepStrictEqual(live.approval, confirmation.approval)) return false

  const candidates = roster.filter(device => device.stage !== null)
  const targets = updateRowsById(live.targets, candidates, true)
  const stage = candidates.filter(device => device.stage === confirmation.stage)
  const approved = updateRowsById(confirmation.targets, stage, confirmation.parentId === null)
  return Boolean(targets && approved?.size && candidates.every(device =>
    isDeepStrictEqual(targets.get(device.id), updateTarget(device))) &&
    stage.every(device => !approved.has(device.id) ||
      isDeepStrictEqual(approved.get(device.id), updateTarget(device))))
}
