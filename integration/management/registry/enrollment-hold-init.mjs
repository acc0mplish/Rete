import { createEnrollmentCode } from './enrollment-code.mjs'
import { createEnrollmentProof, reconcileEnrollmentProof } from './enrollment-proof.mjs'
import { createEnrollmentReview, createEnrollmentReviewReader } from './enrollment-review.mjs'

// Called within the startup reconciliation transaction, after candidate tables exist.
export function initializeEnrollmentOperations({
  db, organizationId, store, bindings, plannedAssets, enrollmentCandidates, enabled, members, scope, transact,
}) {
  reconcileEnrollmentProof(db)
  const reviewEnrollment = createEnrollmentReview(db, organizationId, bindings, plannedAssets, store)
  const readEnrollmentReviews = createEnrollmentReviewReader(db, organizationId, bindings, enrollmentCandidates)
  const enrollmentProof = createEnrollmentProof(db, reviewEnrollment, transact, scope)
  const enrollmentCodes = createEnrollmentCode({
    db, enabled, members, reviewEnrollment, scope, transact, store,
    organizationId, plannedAssets, readEnrollmentReviews,
  })
  return { reviewEnrollment, readEnrollmentReviews, enrollmentProof, enrollmentCodes }
}
