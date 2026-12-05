// Vendor review: new reps (identity) and new vendor companies.
//
// New vendors can check in while they are under review (setting "under_review_checkin"); each such visit is
// flagged with what was still under review. HQ (DSD ops) approves or rejects in Admin > Vendor review.
//
// Every decision goes through approve/reject below with a `method`. Reviews are manual today; an automated
// reviewer (ID-document check, domain or vendor-master lookup) can call the same functions with method 'auto'
// and reviewer null, so the queue, audit trail, alerts and reports work the same either way.
const db = require('./db');
const alerts = require('./alerts');
const { audit } = require('./audit');
const { REVIEW_FLAGS } = require('./constants');

const FLAG_LABELS = REVIEW_FLAGS;

async function setting(key, fallback) {
  const r = await db.one('SELECT value FROM settings WHERE key = $1', [key]);
  return r ? r.value : fallback;
}

async function policy() {
  const allow = (await setting('under_review_checkin', true)) !== false;
  const ins = await setting('under_review_insurance', 'submitted');
  return { allowCheckIn: allow, insurance: ['verified', 'submitted', 'none'].includes(ins) ? ins : 'submitted' };
}

const userUnderReview = (u) => u.status === 'identity_review';
const companyUnderReview = (c) => Boolean(c) && c.status === 'pending';

// ---------- Rep identity ----------
async function approveIdentity(req, userId, { reviewerId = null, method = 'manual' } = {}) {
  const r = await db.one(
    `UPDATE users SET status = 'active', identity_verified_at = now(), identity_verified_by = $2, identity_reject_reason = NULL,
            identity_review_method = $3
      WHERE id = $1 AND status = 'identity_review' RETURNING id, email, status, vendor_company_id`,
    [userId, reviewerId, method]);
  if (!r) return null;
  await audit(req, { action: 'identity.approved', entity: 'user', entityId: userId, after: { ...r, method } });
  await alerts.raise({ kind: 'identity_result', userId, audience: [], message: 'Your identity is verified.',
    dedupeKey: `idres:${userId}:${Date.now()}`, email: [r.email] });
  return r;
}

// outcome 'retake': the rep must submit new photos (blocked until they do). 'suspend': account is suspended.
async function rejectIdentity(req, userId, { reviewerId = null, method = 'manual', reason, outcome = 'retake' } = {}) {
  const why = reason || (outcome === 'suspend' ? 'Not approved for store access.' : 'Photos could not be matched. Please retake them.');
  const r = await db.one(
    outcome === 'suspend'
      ? `UPDATE users SET status = 'suspended', identity_reject_reason = $2, identity_review_method = $3
          WHERE id = $1 AND status = 'identity_review' RETURNING id, email, status`
      : `UPDATE users SET status = 'pending_identity', identity_reject_reason = $2, identity_review_method = $3, id_photo = NULL, selfie = NULL
          WHERE id = $1 AND status = 'identity_review' RETURNING id, email, status`,
    [userId, why, method]);
  if (!r) return null;
  await audit(req, { action: outcome === 'suspend' ? 'identity.rejected_suspended' : 'identity.rejected', entity: 'user', entityId: userId,
    after: { ...r, reason: why, method, reviewer: reviewerId } });
  await alerts.raise({ kind: 'identity_result', userId, audience: [], message: `Identity not verified: ${why}`,
    dedupeKey: `idres:${userId}:${Date.now()}`, email: [r.email] });
  return r;
}

// ---------- Vendor company ----------
// A new company's admin is often still in identity review, so include them too.
async function vendorAdminEmails(companyId) {
  const rows = await db.many(`SELECT email FROM users WHERE vendor_company_id = $1 AND is_vendor_admin AND status IN ('active','identity_review')`, [companyId]);
  return rows.map((r) => r.email);
}

async function approveCompany(req, companyId, { reviewerId = null, method = 'manual', note = null } = {}) {
  const before = await db.one('SELECT * FROM vendor_companies WHERE id = $1', [companyId]);
  if (!before || before.status !== 'pending') return null;
  const after = await db.one(
    `UPDATE vendor_companies SET status = 'active', reviewed_at = now(), reviewed_by = $2, review_method = $3, review_note = $4
      WHERE id = $1 RETURNING *`, [companyId, reviewerId, method, note]);
  await audit(req, { action: 'vendor_company.approved', entity: 'vendor_company', entityId: companyId, before, after });
  const emails = await vendorAdminEmails(companyId);
  await alerts.raise({ kind: 'vendor_activated', vendorCompanyId: companyId, audience: ['vendor_admin'],
    message: `${before.name} is approved for store access.`, dedupeKey: `vact:${companyId}`, email: emails });
  return after;
}

async function rejectCompany(req, companyId, { reviewerId = null, method = 'manual', note = null } = {}) {
  const before = await db.one('SELECT * FROM vendor_companies WHERE id = $1', [companyId]);
  if (!before || before.status !== 'pending') return null;
  const after = await db.one(
    `UPDATE vendor_companies SET status = 'suspended', reviewed_at = now(), reviewed_by = $2, review_method = $3, review_note = $4
      WHERE id = $1 RETURNING *`, [companyId, reviewerId, method, note || 'Not approved for store access.']);
  await audit(req, { action: 'vendor_company.rejected', entity: 'vendor_company', entityId: companyId, before, after });
  const emails = await vendorAdminEmails(companyId);
  await alerts.raise({ kind: 'vendor_rejected', vendorCompanyId: companyId, audience: ['vendor_admin'],
    message: `${before.name} was not approved for store access.${note ? ' ' + note : ''}`, dedupeKey: `vrej:${companyId}`, email: emails });
  return after;
}

// ---------- Queue (Admin > Vendor review) ----------
async function queue() {
  const companies = await db.many(`
    SELECT c.*,
      (SELECT count(*) FROM users u WHERE u.vendor_company_id = c.id AND u.status NOT IN ('removed'))::int AS reps,
      (SELECT count(*) FROM visits v WHERE v.vendor_company_id = c.id AND v.status <> 'blocked' AND cardinality(v.review_flags) > 0)::int AS visits,
      (SELECT count(DISTINCT v.store_id) FROM visits v WHERE v.vendor_company_id = c.id AND v.status <> 'blocked' AND cardinality(v.review_flags) > 0)::int AS stores,
      (SELECT max(v.check_in_at) FROM visits v WHERE v.vendor_company_id = c.id) AS last_visit,
      (SELECT count(*) FROM insurance_policies p WHERE p.vendor_company_id = c.id AND p.status = 'submitted')::int AS cois_submitted,
      (SELECT count(*) FROM insurance_policies p WHERE p.vendor_company_id = c.id AND p.status = 'verified' AND p.expiry_date >= current_date)::int AS cois_verified
      FROM vendor_companies c WHERE c.status = 'pending' ORDER BY c.created_at`);
  const people = await db.many(`
    SELECT u.id, u.name, u.email, u.phone, u.role, u.identity_submitted_at, u.created_at, c.name AS company, c.status AS company_status,
      (SELECT count(*) FROM visits v WHERE v.user_id = u.id AND v.status <> 'blocked' AND 'identity' = ANY(v.review_flags))::int AS visits,
      (SELECT max(v.check_in_at) FROM visits v WHERE v.user_id = u.id) AS last_visit
      FROM users u LEFT JOIN vendor_companies c ON c.id = u.vendor_company_id
     WHERE u.status = 'identity_review' ORDER BY u.identity_submitted_at`);
  const recent = await db.many(`
    SELECT v.id, v.store_id, v.status, v.check_in_at, v.requested_at, v.review_flags, s.store_number, s.name AS store_name, s.timezone,
           u.name AS rep, c.name AS company
      FROM visits v JOIN stores s ON s.id = v.store_id JOIN users u ON u.id = v.user_id LEFT JOIN vendor_companies c ON c.id = v.vendor_company_id
     WHERE cardinality(v.review_flags) > 0 AND v.status <> 'blocked'
       AND (u.status = 'identity_review' OR c.status = 'pending')
     ORDER BY v.requested_at DESC LIMIT 50`);
  return { companies, people, recent };
}

async function counts() {
  return db.one(`SELECT
      (SELECT count(*) FROM users WHERE status = 'identity_review')::int AS people,
      (SELECT count(*) FROM vendor_companies WHERE status = 'pending')::int AS companies`);
}

module.exports = {
  FLAG_LABELS, policy, userUnderReview, companyUnderReview,
  approveIdentity, rejectIdentity, approveCompany, rejectCompany, queue, counts,
};
