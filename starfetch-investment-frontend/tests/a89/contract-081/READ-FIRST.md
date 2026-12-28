# A8/A9 approval review contract 0.8.1-a8a9 (candidate)

Use these updated JSON/YAML files and 33 synthetic fixtures instead of the earlier 0.8.0 A8/A9 contract. The five requested approval review projections are included. Read the Checker review section of EMMANUEL_ADMIN_A8_A9_FRONTEND_HANDOFF.md, including the denied and stale examples.

Use GET /api/v1/admin/approvals/{id} with the **approval id**, not the document/download/export id. No new route or checker mutation. Review appears only in data.details.review when the server can produce an authorized review. The nine ApprovalDetail.* fixtures contain complete GET data; use standard envelope in BFF mocks. A missing, malformed, action-mismatched or stale review disables approval. For settings require viewer.canApprove, versionMatches, both current viewer checkerEligibility booleans, and standard server-side MFA/version/independent checker rules. For document review entitlement remains mandatory and file access is not granted. Do not use a live production system.

The backend candidate is being validated separately; source and schema were inspected and regenerated, but real DB, frontend and joint BFF testing remain pending. Wire isolated UI and synthetic cases now; do not release or claim live tests passed.
