#!/usr/bin/env python3
"""Generates docs/admin/ADMIN_A2_GOVERNANCE_OPENAPI.yaml from one table of the 30 implemented governance operations
(A2 + correction A2-IR: POST /staff/{staffId}/recovery-authorization).
Kept in sync with the controller by src/modules/admin/governance/admin-a2-openapi-parity.spec.ts (unit test)."""
import sys, yaml

OUT = sys.argv[1]

H = {  # reusable header parameter refs
    'idem': {'$ref': '#/components/parameters/IdempotencyKey'},
    'ifm': {'$ref': '#/components/parameters/IfMatch'},
    'stepup': {'$ref': '#/components/parameters/StepUp'},
    'csrf': {'$ref': '#/components/parameters/CsrfToken'},
    'staffId': {'$ref': '#/components/parameters/StaffId'},
    'approvalId': {'$ref': '#/components/parameters/ApprovalId'},
    'roleKey': {'$ref': '#/components/parameters/RoleKey'},
    'page': {'$ref': '#/components/parameters/Page'},
    'pageSize': {'$ref': '#/components/parameters/PageSize'},
}
E = lambda *codes: {str(c): {'$ref': f'#/components/responses/E{c}'} for c in codes}

def ok(schema_ref, desc='OK', status='200', etag=False):
    r = {'description': desc, 'content': {'application/json': {'schema': {
        'type': 'object', 'required': ['data', 'meta'],
        'properties': {'data': {'$ref': f'#/components/schemas/{schema_ref}'}, 'meta': {'$ref': '#/components/schemas/Meta'}}}}}}
    return {status: r}

def body(schema_ref):
    return {'required': True, 'content': {'application/json': {'schema': {'$ref': f'#/components/schemas/{schema_ref}'}}}}

def get(tag, summary, perm, data, params=(), extra_desc=''):
    return {'tags': [tag], 'summary': summary, 'operationId': None,
            'description': (f'Requires permission `{perm}`.' if perm else 'Any signed-in staff member (self-service).') + extra_desc,
            'security': [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}],
            'x-starfetch-permission': perm or 'SELF_SERVICE',
            'parameters': list(params),
            'responses': {**ok(data), **E(400, 401, 403, 404, 422, 503)}}

def maker(tag, summary, perm, action, req_schema, params=(), ifmatch=True, extra=''):
    p = list(params) + [H['csrf'], H['idem']] + ([H['ifm']] if ifmatch else []) + [H['stepup']]
    return {'tags': [tag], 'summary': summary, 'operationId': None,
            'description': (f'Maker request for `{action}` (requires `{perm}`; the action has a separate checker permission). '
                            f'Creates a PENDING approval request and returns **202**. Under the management-approved '
                            f'SA-FULL-AUTHORITY-V1 release gate, an eligible ACTIVE Super Admin request is signed as '
                            f'`SUPER_ADMIN_SINGLE_ACTOR_V1` and may be decided by that same actor; otherwise an eligible '
                            f'independent checker with the action\'s checker permission is required. Step-up operation '
                            f'`governance.request.{action}`, bound to the target, its version and the SHA-256 of these exact body '
                            f'bytes. Same maker + same Idempotency-Key + same body → the original request (202); different body → '
                            f'422 IDEMPOTENCY_KEY_REUSED. ' + extra),
            'security': [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}],
            'x-starfetch-permission': perm, 'x-starfetch-approval-action': action,
            'parameters': p, 'requestBody': body(req_schema),
            'responses': {**ok('ApprovalRequest', 'Accepted — PENDING approval request created (or idempotent replay)', '202'),
                          **E(400, 401, 403, 404, 409, 422, 428, 503)}}

def decide(summary, kind):
    stepup = kind in ('approve', 'reject')
    p = [H['approvalId'], H['csrf']] + ([H['idem']] if stepup else []) + [H['ifm']] + ([H['stepup']] if stepup else [])
    desc = {
        'approve': 'Approval requires the action\'s checker permission (see `requiredCheckerPermission`) and must not decide a request affecting the caller. Standard requests require a checker other than the maker; only a request explicitly signed as `SUPER_ADMIN_SINGLE_ACTOR_V1` may be decided by its same eligible ACTIVE Super Admin maker while SA-FULL-AUTHORITY-V1 is released. For ROLE_DEFINITION_CHANGE that adds permissions, the checker must not hold the role being widened, except for the built-in SUPER_ADMIN authority path. Step-up operation `governance.approve` is bound to the request id and version. The effect is executed in the same transaction; a target whose version moved since the request was made turns the request STALE (409 RESOURCE_VERSION_STALE). Emergency requests cannot be approved through the API (only by an offline recovery authority via the operator CLI).',
        'reject': 'Rejection uses the same actor eligibility as approval, with step-up `governance.reject`.',
        'cancel': 'The maker withdraws their own PENDING request. No step-up or Idempotency-Key required (cancelling reduces risk). The reason is optional; send an empty JSON object if omitted. Repeating a closed cancellation returns 409 APPROVAL_NOT_PENDING; refetch rather than blindly retry.',
    }[kind]
    return {'tags': ['Approval Center'], 'summary': summary, 'operationId': None,
            'description': desc + ' Requires `approvals.read`; If-Match = the request version (`etag`). Stale request version returns 409 RESOURCE_VERSION_STALE; missing or unparsable If-Match returns 428 PRECONDITION_REQUIRED.' + (' If a still-PENDING request has expired, it is closed as EXPIRED and returns 409 APPROVAL_EXPIRED; an already closed request returns 409 APPROVAL_NOT_PENDING (except exact decision replay).' if stepup else ''),
            'security': [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}],
            'x-starfetch-permission': 'approvals.read',
            'parameters': p, 'requestBody': body('ApproveBody' if kind == 'approve' else 'CancelBody' if kind == 'cancel' else 'ReasonBody'),
            'responses': {**ok('ApprovalRequest'), **E(400, 401, 403, 404, 409, 422, 428, 503)}}

paths = {
    '/governance/capabilities': {'get': get('Governance', 'Feature state and the caller\'s governance capabilities', None, 'Capabilities',
        extra_desc=' Always available (even with governance disabled) so the UI can render UNAVAILABLE states.')},
    '/governance/step-up': {'post': {
        'tags': ['Governance'], 'summary': 'Start a governance step-up bound to an operation, target, version and body digest',
        'operationId': None, 'description': 'Self-service. Then verify with POST /auth/step-up/verify (A1) and send the returned token as `X-SF-Step-Up` on the protected request. The target version is re-read under lock; a mismatch is 409 RESOURCE_VERSION_STALE.',
        'security': [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}], 'x-starfetch-permission': 'SELF_SERVICE',
        'parameters': [H['csrf']], 'requestBody': body('GovernanceStepUpStart'),
        'responses': {**ok('StepUpChallenge'), **E(400, 401, 403, 404, 409, 422, 429, 503)}}},
    '/staff': {'get': get('Staff directory', 'List staff', 'staff.read', 'StaffPage',
        params=[{'name': 'status', 'in': 'query', 'schema': {'type': 'string', 'enum': ['INVITED', 'PENDING_MFA', 'ACTIVE', 'SUSPENDED', 'OFFBOARDED']}},
                {'name': 'role', 'in': 'query', 'schema': {'$ref': '#/components/schemas/RoleKey'}},
                {'name': 'search', 'in': 'query', 'description': 'Case-insensitive match on display name or email.', 'schema': {'type': 'string', 'maxLength': 120}}, H['page'], H['pageSize']])},
    '/staff/{staffId}': {'get': get('Staff directory', 'Staff record with available governance actions', 'staff.read', 'StaffRecord', params=[H['staffId']])},
    '/staff/{staffId}/sessions': {'get': get('Staff directory', 'Live sessions of a staff member (no tokens)', 'staff.sessions.read', 'StaffSessions', params=[H['staffId'], H['page'], H['pageSize']])},
    '/staff/{staffId}/history': {'get': get('Staff directory', 'Governance and security history of a staff member', 'staff.read', 'AuditPage', params=[H['staffId'], H['page'], H['pageSize']])},
    '/staff/{staffId}/effective-permissions': {'get': get('Staff directory', 'Effective permissions from active role assignments and approved definitions (with the released Super Admin built-in authority policy)', 'staff.read', 'EffectivePermissions', params=[H['staffId']])},
    '/staff/invitations': {'post': maker('Staff requests', 'Request a staff invitation', 'staff.invite', 'STAFF_INVITE', 'InviteBody', ifmatch=False,
        extra='No If-Match (new target; step-up targetType `staff_directory`, targetId `invite`, version 0). On approval a credential TICKET is opened; the invitation link and enrolment PIN are delivered out-of-band by the operator CLI (`staff-credentials-issue`), never through this API.')},
    '/staff/{staffId}/invitation/reissue': {'post': maker('Staff requests', 'Request a new invitation for an INVITED staff member', 'staff.invite', 'STAFF_INVITATION_REISSUE', 'ReasonBody', [H['staffId']])},
    '/staff/{staffId}/invitation/revoke': {'post': maker('Staff requests', 'Request revocation of an outstanding invitation', 'staff.invite', 'STAFF_INVITATION_REVOKE', 'ReasonBody', [H['staffId']])},
    '/staff/{staffId}/suspend': {'post': maker('Staff requests', 'Request suspension', 'staff.suspend.request', 'STAFF_SUSPEND', 'ReasonBody', [H['staffId']])},
    '/staff/{staffId}/reinstate': {'post': maker('Staff requests', 'Request reinstatement', 'staff.reinstate.request', 'STAFF_REINSTATE', 'ReasonBody', [H['staffId']])},
    '/staff/{staffId}/offboard': {'post': maker('Staff requests', 'Request offboarding (final)', 'staff.offboard.request', 'STAFF_OFFBOARD', 'ReasonBody', [H['staffId']])},
    '/staff/{staffId}/sessions/revoke': {'post': maker('Staff requests', 'Request revocation of all sessions', 'staff.sessions.revoke.request', 'STAFF_SESSIONS_REVOKE', 'ReasonBody', [H['staffId']])},
    '/staff/{staffId}/mfa-reset': {'post': maker('Staff requests', 'Request an MFA reset (full re-enrolment)', 'staff.mfa.reset.request', 'STAFF_MFA_RESET', 'MfaResetBody', [H['staffId']],
        extra='On approval: factors, recovery codes and sessions are revoked, the account returns to INVITED and a RECOVERY credential ticket is opened; the staff member must set a NEW password and enrol a NEW factor.')},
    '/staff/{staffId}/recovery-review': {'post': maker('Recovery', 'Request completion of a recovery review (recovery-restricted staff)', 'staff.mfa.reset.request', 'STAFF_RECOVERY_COMPLETE', 'RecoveryReviewBody', [H['staffId']],
        extra='Standard requests use the existing independent checker; under the management-approved SA-FULL-AUTHORITY-V1 release gate, an eligible ACTIVE Super Admin request is signed as `SUPER_ADMIN_SINGLE_ACTOR_V1` and may be decided by that same actor. The separate A2-IR path remains available: 409 NO_ELIGIBLE_CHECKER when no independent staff checker exists; context: `emergencyRecovery` = AVAILABLE|DISABLED (is the emergency path configured), and `independentAuthorization` = AVAILABLE|UNAVAILABLE with `independentAuthorizers` (count of eligible Super Admins, the caller included) — when AVAILABLE use POST /staff/{staffId}/recovery-authorization. `emergency: true` is accepted only when emergency recovery is ENABLED, no independent checker exists AND no eligible independent authorizer exists (otherwise 503 FEATURE_UNAVAILABLE {feature: EMERGENCY_RECOVERY}, or 422 INVALID_STATE with context.eligibleCheckers or context.independentAuthorizers); the request then waits for the cool-off (`authorityNotBefore`) and an offline recovery-authority signature applied by the operator CLI.')},
    '/staff/{staffId}/recovery-authorization': {'post': {
        'tags': ['Recovery'], 'summary': 'Independently authorize the recovery of another recovery-restricted staff member (A2-IR, single authorizer)',
        'operationId': None,
        'description': ('**Not a maker-checker request.** One ACTIVE, unrestricted Super Admin holding BOTH `staff.mfa.reset.request` and '
            '`staff.mfa.reset.approve` authorizes the recovery of ANOTHER staff member whose account is ACTIVE and recovery-restricted '
            '(availableActions.STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION.state = AVAILABLE). Executes immediately and returns **200** (never 202, never '
            'PENDING): every password/authenticator/session/backup credential/reset token/challenge/step-up grant of the person is invalidated, the '
            'account returns to INVITED, and a RECOVERY credential ticket is opened for the operator CLI (`staff-credentials-issue`). The restriction '
            'remains until the person sets a NEW password and enrols a NEW authenticator. Recorded as an APPROVED STAFF_RECOVERY_COMPLETE with '
            '`decisionMode: INDEPENDENT_AUTHORIZATION`, `checker: null`, `authorizer` = the caller — never as a two-person approval. '
            'Step-up operation `governance.recovery.authorize`, targetType `staff_account`, targetId = staffId, targetVersion = the staff version, '
            'payloadHash = SHA-256 of these exact body bytes. If-Match = the staff `etag`. Same caller + same Idempotency-Key + same body → the '
            'original result (200, `idempotentReplay: true`); different body → 422 IDEMPOTENCY_KEY_REUSED. Errors: 403 FORBIDDEN '
            '{reason: OWN_ACCOUNT} (self), 403 RECOVERY_AUTHORIZER_INELIGIBLE {reason: NOT_SUPER_ADMIN | MISSING_PERMISSION | AUTHORIZER_NOT_ACTIVE | '
            'AUTHORIZER_NO_AUTHENTICATOR} (audited), 403 STEP_UP_REQUIRED / STEP_UP_INVALID, 409 RESOURCE_VERSION_STALE, 409 RECOVERY_ALREADY_AUTHORIZED '
            '{recoveryStatus, approvalRequestId}, 409 APPROVAL_ALREADY_PENDING {approvalRequestId} (a two-person recovery request is pending — decide or '
            'cancel it), 422 INVALID_STATE (not under recovery review; or {alternative: MAKER_CHECKER} when the account is not ACTIVE, e.g. suspended). '
            'Works whether or not emergency recovery is enabled.'),
        'security': [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}],
        'x-starfetch-permission': 'staff.mfa.reset.approve', 'x-starfetch-approval-action': 'STAFF_RECOVERY_COMPLETE',
        'x-starfetch-decision-mode': 'INDEPENDENT_AUTHORIZATION',
        'parameters': [H['staffId'], H['csrf'], H['idem'], H['ifm'], H['stepup']], 'requestBody': body('RecoveryAuthorizationBody'),
        'responses': {**ok('ApprovalRequest', 'Authorized and executed (or idempotent replay); `authorization: INDEPENDENT`'),
                      **E(400, 401, 403, 404, 409, 422, 428, 503)}}},
    '/staff/{staffId}/roles/grant': {'post': maker('Staff requests', 'Request a role grant', 'staff.role.assign.request', 'STAFF_ROLE_GRANT', 'RoleBody', [H['staffId']],
        extra='Incompatible combinations (SUPER_ADMIN+FINANCE, SUPER_ADMIN+COMPLIANCE, AUDITOR+any) → 422 ROLE_CONFLICT.')},
    '/staff/{staffId}/roles/revoke': {'post': maker('Staff requests', 'Request a role revocation', 'staff.role.assign.request', 'STAFF_ROLE_REVOKE', 'RoleBody', [H['staffId']],
        extra='Removing the last usable SUPER_ADMIN → 409 LAST_SUPER_ADMIN_PROTECTED.')},
    '/roles': {'get': get('Roles and permissions', 'Role catalogue with the current APPROVED definition and any pending change', 'staff.read', 'RoleList')},
    '/roles/{roleKey}': {'get': get('Roles and permissions', 'Role definition history', 'staff.read', 'RoleDetail', params=[H['roleKey']])},
    '/roles/{roleKey}/definition-changes': {'post': maker('Roles and permissions', 'Request a role-definition change (full permission list)', 'staff.role.assign.request', 'ROLE_DEFINITION_CHANGE', 'RoleDefinitionBody', [H['roleKey']],
        extra='If-Match = latest definition version (`etag` of GET /roles/{roleKey}). Editable SUPER_ADMIN role definitions remain subject to the database-enforced deny-list; when SA-FULL-AUTHORITY-V1 is released, effective authority for active SUPER_ADMIN assignments comes directly from the built-in resolver, not an editable role definition. AUDITOR stays read-only. '
              '**Effective-version binding (1.2.0, additive):** send `expectedEffectiveVersion` = the `effectiveVersion` of the GET /roles/{roleKey} read the list was edited from '
              '(null when the role has no effective definition) and build `permissions` from that read\'s `effectivePermissions`. It is REQUIRED when the list removes any currently '
              'effective permission (428 PRECONDITION_REQUIRED, context `{field: expectedEffectiveVersion, reasonCode: REMOVES_EFFECTIVE_PERMISSIONS, currentEffectiveVersion, latestVersion}`) '
              'and for a role\'s initial definition (428, reasonCode INITIAL_DEFINITION); a value that differs from the current effective version → 409 ROLE_EFFECTIVE_VERSION_STALE '
              '`{currentEffectiveVersion, expectedEffectiveVersion, latestVersion}` (reload and re-apply the edit; never auto-retry). An empty initial definition → 422 INVALID_STATE '
              '(reasonCode EMPTY_INITIAL_DEFINITION). These refusals are audited (STAFF_APPROVAL_REQUEST_DENIED). Pure additions without the field remain accepted '
              '(`details.effectiveVersionBinding` = NOT_REQUIRED; BOUND when supplied). `details.added` / `removed` / `baseVersion` are recomputed under lock from the effective '
              'definition; if it changes before approval, approval closes the request as STALE (staleReason EFFECTIVE_VERSION_CHANGED, 409).')},
    '/permissions': {'get': get('Roles and permissions', 'Permission catalogue', 'staff.read', 'PermissionList')},
    '/approvals': {'get': get('Approval Center', 'List approval requests', 'approvals.read', 'ApprovalPage', params=[
        {'name': 'status', 'in': 'query', 'schema': {'$ref': '#/components/schemas/ApprovalStatus'}},
        {'name': 'action', 'in': 'query', 'schema': {'$ref': '#/components/schemas/ApprovalAction'}},
        {'name': 'targetStaffId', 'in': 'query', 'schema': {'type': 'string', 'format': 'uuid'}},
        {'name': 'mine', 'in': 'query', 'description': '`decided` = requests the caller decided as checker; independent authorizations have no checker and appear under `made` for their authorizer.', 'schema': {'type': 'string', 'enum': ['made', 'decided']}},
        {'name': 'decisionMode', 'in': 'query', 'description': 'MAKER_CHECKER, SUPER_ADMIN_SINGLE_ACTOR, or the A2-IR INDEPENDENT_AUTHORIZATION recovery path.', 'schema': {'$ref': '#/components/schemas/DecisionMode'}}, H['page'], H['pageSize']])},
    '/approvals/{id}': {'get': get('Approval Center', 'Approval request with viewer state and history', 'approvals.read', 'ApprovalRequestDetail', params=[H['approvalId']])},
    '/approvals/{id}/approve': {'post': decide('Approve a request (eligible checker or released single-actor Super Admin)', 'approve')},
    '/approvals/{id}/reject': {'post': decide('Reject a request (eligible checker or released single-actor Super Admin)', 'reject')},
    '/approvals/{id}/cancel': {'post': decide('Cancel own pending request (maker)', 'cancel')},
    '/security/events': {'get': get('Security monitoring', 'Security events (allow-listed details only)', 'security.monitor.read', 'SecurityEventPage', params=[
        {'name': 'category', 'in': 'query', 'schema': {'type': 'string', 'enum': ['FAILED_AUTH', 'MFA_RESETS', 'RECOVERY', 'SESSION_REVOCATIONS', 'PERMISSION_CHANGES', 'INVITATIONS', 'STATUS_CHANGES', 'MAKER_CHECKER']}},
        {'name': 'outcome', 'in': 'query', 'schema': {'type': 'string', 'enum': ['SUCCESS', 'DENIED', 'FAILED']}},
        {'name': 'staffId', 'in': 'query', 'schema': {'type': 'string', 'format': 'uuid'}},
        {'name': 'from', 'in': 'query', 'schema': {'type': 'string', 'format': 'date-time'}},
        {'name': 'to', 'in': 'query', 'schema': {'type': 'string', 'format': 'date-time'}}, H['page'], H['pageSize']])},
    '/security/summary': {'get': get('Security monitoring', 'Counters, recovery-restricted staff, pending emergencies, audit-chain state', 'security.monitor.read', 'SecuritySummary')},
}
for path, ops in paths.items():
    for m, op in ops.items():
        op['operationId'] = 'a2' + ''.join(w.capitalize() for w in (m + path).replace('{', '').replace('}', '').replace('-', '/').split('/') if w)

S = lambda **kw: dict(kw)
str_ = {'type': 'string'}
ts = {'type': 'string', 'format': 'date-time'}
nts = {'type': ['string', 'null'], 'format': 'date-time'}
uuid = {'type': 'string', 'format': 'uuid'}
nuuid = {'type': ['string', 'null'], 'format': 'uuid'}
reason = {'type': 'string', 'minLength': 8, 'maxLength': 2000, 'description': 'Business reason (trimmed 8–2000 chars). Stored and shown to the checker; do not include personal data or secrets.'}
roles = ['SUPER_ADMIN', 'OPERATIONS', 'COMPLIANCE', 'FINANCE', 'INVESTMENT_MANAGER', 'MARKETING', 'AUDITOR']
actions = ['STAFF_INVITE', 'STAFF_INVITATION_REISSUE', 'STAFF_INVITATION_REVOKE', 'STAFF_SUSPEND', 'STAFF_REINSTATE', 'STAFF_OFFBOARD',
           'STAFF_SESSIONS_REVOKE', 'STAFF_MFA_RESET', 'STAFF_RECOVERY_COMPLETE', 'STAFF_ROLE_GRANT', 'STAFF_ROLE_REVOKE', 'ROLE_DEFINITION_CHANGE']
page_of = lambda item: {'type': 'object', 'required': ['items', 'page', 'pageSize', 'total'], 'properties': {
    'items': {'type': 'array', 'items': {'$ref': f'#/components/schemas/{item}'}}, 'page': {'type': 'integer'}, 'pageSize': {'type': 'integer'}, 'total': {'type': 'integer'}}}
ident = {'type': 'object', 'required': ['method', 'reference'], 'additionalProperties': False, 'properties': {
    'method': {'type': 'string', 'enum': ['VIDEO_CALL', 'IN_PERSON', 'CALLBACK_REGISTERED_PHONE', 'LINE_MANAGER_ATTESTATION']},
    'reference': {'type': 'string', 'minLength': 3, 'maxLength': 120, 'description': 'Ticket/case reference — not personal data.'}}}
open_obj = {'type': 'object', 'additionalProperties': True}

schemas = {
    'Meta': {'type': 'object', 'required': ['requestId'], 'properties': {'requestId': uuid}},
    'Error': {'type': 'object', 'required': ['error'], 'properties': {'error': {'type': 'object', 'required': ['code', 'message', 'requestId'], 'properties': {
        'code': {'$ref': '#/components/schemas/ErrorCode'}, 'message': str_, 'fields': open_obj, 'context': open_obj, 'requestId': uuid}}}},
    'ErrorCode': {'type': 'string', 'enum': ['UNAUTHENTICATED', 'CSRF_REJECTED', 'FORBIDDEN', 'STEP_UP_REQUIRED', 'STEP_UP_INVALID', 'RATE_LIMITED',
        'FEATURE_UNAVAILABLE', 'VALIDATION_FAILED', 'CONFLICT', 'RECOVERY_SECURITY_REVIEW_REQUIRED', 'RESOURCE_VERSION_STALE', 'SELF_APPROVAL_FORBIDDEN',
        'AFFECTED_PARTY_FORBIDDEN', 'APPROVAL_NOT_PENDING', 'APPROVAL_EXPIRED', 'APPROVAL_ALREADY_PENDING', 'IDEMPOTENCY_KEY_REUSED',
        'IDEMPOTENCY_KEY_REQUIRED', 'PRECONDITION_REQUIRED', 'INVALID_STATE', 'LAST_SUPER_ADMIN_PROTECTED', 'ROLE_CONFLICT', 'NOT_FOUND', 'NO_ELIGIBLE_CHECKER',
        'RECOVERY_AUTHORIZER_INELIGIBLE', 'RECOVERY_ALREADY_AUTHORIZED', 'ROLE_EFFECTIVE_VERSION_STALE']},
    'DecisionMode': {'type': 'string', 'enum': ['MAKER_CHECKER', 'INDEPENDENT_AUTHORIZATION', 'SUPER_ADMIN_SINGLE_ACTOR'], 'description': 'INDEPENDENT_AUTHORIZATION is the separate A2-IR recovery path (one eligible Super Admin, no checker, never pending). SUPER_ADMIN_SINGLE_ACTOR is the same active Super Admin maker/checker under the management-approved SA-FULL-AUTHORITY-V1 policy. MAKER_CHECKER is the standard independent workflow.'},
    'AuthorizationMode': {'type': 'string', 'enum': ['STANDARD_MAKER_CHECKER_V1', 'SUPER_ADMIN_SINGLE_ACTOR_V1']},
    'AuthorizationPolicy': {'type': 'string', 'enum': ['SA-FULL-AUTHORITY-V1']},
    'RoleKey': {'type': 'string', 'enum': roles},
    'ApprovalAction': {'type': 'string', 'enum': actions},
    'ApprovalStatus': {'type': 'string', 'enum': ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'STALE']},
    'Capabilities': {'type': 'object', 'required': ['governance', 'emergencyRecovery', 'credentialDelivery', 'permissions', 'actions'], 'properties': {
        'governance': {'type': 'string', 'enum': ['ENABLED', 'UNAVAILABLE']},
        'emergencyRecovery': {'type': 'string', 'enum': ['ENABLED', 'DISABLED']},
        'credentialDelivery': {'type': 'string', 'enum': ['OPERATOR_CLI']},
        'independentRecoveryAuthorization': {'type': 'object', 'description': 'A2-IR (additive): may the caller independently authorize another staff member\'s recovery.', 'properties': {
            'allowed': {'type': 'boolean'}, 'reason': {'type': ['string', 'null'], 'enum': [None, 'NOT_SUPER_ADMIN', 'MISSING_PERMISSION']},
            'decisionMode': {'type': 'string', 'enum': ['INDEPENDENT_AUTHORIZATION']}, 'requiredRole': {'type': 'string', 'enum': ['SUPER_ADMIN']},
            'requiredPermissions': {'type': 'array', 'items': str_}, 'stepUpOperation': {'type': 'string', 'enum': ['governance.recovery.authorize']}}},
        'permissions': {'type': 'array', 'items': str_},
        'actions': {'type': 'object', 'additionalProperties': {'type': 'object', 'properties': {
            'request': {'type': 'boolean'}, 'decide': {'type': 'boolean'}, 'makerPermission': str_, 'checkerPermission': str_}}}}},
    'GovernanceStepUpStart': {'type': 'object', 'required': ['operation', 'targetType', 'targetId', 'targetVersion', 'payloadHash'], 'properties': {
        'operation': {'type': 'string', 'description': '`governance.request.<ACTION>`, `governance.approve`, `governance.reject` or (A2-IR) `governance.recovery.authorize` (targetType staff_account, never your own id; only for an eligible independent authorizer, else 403)'},
        'targetType': {'type': 'string', 'enum': ['staff_account', 'staff_role', 'staff_directory', 'admin_approval_request']},
        'targetId': {'type': 'string', 'minLength': 1, 'maxLength': 80}, 'targetVersion': {'type': 'integer', 'minimum': 0},
        'payloadHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$', 'description': 'SHA-256 (hex) of the exact JSON body bytes the protected request will send.'}}},
    'StepUpChallenge': {'type': 'object', 'description': 'Same shape as the A1 POST /auth/step-up response (challenge id, methods, expiry).', 'additionalProperties': True},
    'ReasonBody': {'type': 'object', 'required': ['reason'], 'properties': {'reason': reason}},
    'CancelBody': {'type': 'object', 'properties': {'reason': reason}},
    'ApproveBody': {'type': 'object', 'required': ['reason'], 'properties': {'reason': reason,
        'identityVerified': {'type': 'boolean', 'description': 'Required true for STAFF_MFA_RESET / STAFF_RECOVERY_COMPLETE: the checker confirms the out-of-band identity check.'}}},
    'InviteBody': {'type': 'object', 'required': ['email', 'displayName', 'roleKeys', 'reason'], 'properties': {
        'email': {'type': 'string', 'format': 'email', 'maxLength': 254}, 'displayName': {'type': 'string', 'minLength': 1, 'maxLength': 120},
        'roleKeys': {'type': 'array', 'minItems': 1, 'maxItems': 3, 'uniqueItems': True, 'items': {'$ref': '#/components/schemas/RoleKey'}}, 'reason': reason}},
    'RoleBody': {'type': 'object', 'required': ['roleKey', 'reason'], 'properties': {'roleKey': {'$ref': '#/components/schemas/RoleKey'}, 'reason': reason}},
    'MfaResetBody': {'type': 'object', 'required': ['identityVerification', 'reason'], 'properties': {'identityVerification': ident, 'reason': reason}},
    'RecoveryReviewBody': {'type': 'object', 'required': ['recoveryAuthorizationId', 'identityVerification', 'reason'], 'properties': {
        'recoveryAuthorizationId': uuid, 'identityVerification': ident, 'reason': reason, 'emergency': {'type': 'boolean', 'default': False}}},
    'RecoveryAuthorizationBody': {'type': 'object', 'required': ['recoveryAuthorizationId', 'identityVerification', 'reason', 'identityVerified'], 'properties': {
        'recoveryAuthorizationId': {**uuid, 'description': 'StaffRecord.recovery.recoveryAuthorizationId'}, 'identityVerification': ident, 'reason': reason,
        'identityVerified': {'type': 'boolean', 'enum': [True], 'description': 'The caller confirms they independently verified the person\'s identity out of band.'}}},
    'RoleDefinitionBody': {'type': 'object', 'required': ['permissions', 'reason'], 'properties': {
        'permissions': {'type': 'array', 'maxItems': 102, 'items': str_, 'description': 'The complete new permission list.'}, 'reason': reason,
        'expectedEffectiveVersion': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': 999999999,
            'description': '1.2.0: the `effectiveVersion` the list was derived from (null = the role has no effective definition). Required when the list removes an effective permission or is the initial definition; see the operation description.'}}},
    'AvailableAction': {'type': 'object', 'description': 'Keys: the staff ApprovalAction names, plus (A2-IR) STAFF_RECOVERY_INDEPENDENT_AUTHORIZATION (decisionMode INDEPENDENT_AUTHORIZATION; reasons OWN_ACCOUNT, NOT_SUPER_ADMIN, MISSING_PERMISSION, NOT_UNDER_RECOVERY_REVIEW, RECOVERY_ALREADY_AUTHORIZED, TARGET_NOT_ACTIVE).',
        'properties': {'state': {'type': 'string', 'enum': ['AVAILABLE', 'DENIED', 'PENDING_APPROVAL', 'UNAVAILABLE', 'RECOVERY_RESTRICTED']},
        'reason': str_, 'approvalRequestId': uuid, 'requiredPermission': str_, 'requiredPermissions': {'type': 'array', 'items': str_},
        'decisionMode': {'$ref': '#/components/schemas/DecisionMode'}, 'stepUp': open_obj}},
    'StaffSummary': {'type': 'object', 'additionalProperties': True, 'properties': {'id': uuid, 'displayName': str_, 'email': str_,
        'status': str_, 'roles': {'type': 'array', 'items': str_}, 'recoveryRestricted': {'type': 'boolean'}}},
    'StaffPage': page_of('StaffSummary'),
    'StaffRecord': {'type': 'object', 'required': ['id', 'status', 'version', 'etag'], 'additionalProperties': True, 'properties': {
        'id': uuid, 'displayName': str_, 'email': str_, 'status': {'type': 'string', 'enum': ['INVITED', 'PENDING_MFA', 'ACTIVE', 'SUSPENDED', 'OFFBOARDED']},
        'version': {'type': 'integer'}, 'etag': {'type': 'string', 'description': 'Quoted version — send as If-Match.'},
        'bootstrapIdentity': {'type': 'boolean'}, 'createdAt': ts, 'activatedAt': nts, 'suspendedAt': nts, 'offboardedAt': nts, 'lastLoginAt': nts,
        'passwordChangedAt': nts, 'temporarilyLocked': {'type': 'boolean'}, 'roles': {'type': 'array', 'items': open_obj},
        'mfa': open_obj, 'recovery': open_obj, 'availableActions': {'type': 'object', 'additionalProperties': {'$ref': '#/components/schemas/AvailableAction'}}}},
    'StaffSessions': {'type': 'object', 'additionalProperties': True},
    'AuditEntry': {'type': 'object', 'properties': {'sequence': {'type': 'string', 'description': 'BigInt as string'}, 'occurredAt': ts, 'actorKind': str_,
        'actorStaffId': nuuid, 'action': str_, 'targetType': {'type': ['string', 'null']}, 'targetId': {'type': ['string', 'null']},
        'outcome': str_, 'reasonCode': {'type': ['string', 'null']}, 'details': {'type': ['object', 'null'], 'description': 'Allow-listed keys only (SAFE_AUDIT_DETAIL_FIELDS).'}}},
    'AuditPage': page_of('AuditEntry'),
    'SecurityEvent': {'allOf': [{'$ref': '#/components/schemas/AuditEntry'}, {'type': 'object', 'properties': {'category': {'type': ['string', 'null'], 'enum': ['FAILED_AUTH', 'MFA_RESETS', 'RECOVERY', 'SESSION_REVOCATIONS', 'PERMISSION_CHANGES', 'INVITATIONS', 'STATUS_CHANGES', 'MAKER_CHECKER', None]}}}]},
    'SecurityEventPage': page_of('SecurityEvent'),
    'SecuritySummary': {'type': 'object', 'properties': {'generatedAt': ts, 'categories': {'type': 'object', 'propertyNames': {'enum': ['FAILED_AUTH', 'MFA_RESETS', 'RECOVERY', 'SESSION_REVOCATIONS', 'PERMISSION_CHANGES', 'INVITATIONS', 'STATUS_CHANGES', 'MAKER_CHECKER']}, 'additionalProperties': {'type': 'object', 'properties': {
        'last24h': {'type': 'integer'}, 'last7d': {'type': 'integer'}}}}, 'recoveryRestrictedStaff': {'type': 'integer'}, 'pendingApprovals': {'type': 'integer'},
        'pendingEmergencyRecoveries': {'type': 'integer'}, 'openCredentialTickets': {'type': 'integer'}, 'auditChain': {'type': 'string', 'enum': ['INTACT', 'BROKEN']}}},
    'EffectivePermissions': {'type': 'object', 'additionalProperties': True, 'properties': {'roles': {'type': 'array', 'items': str_}, 'permissions': {'type': 'array', 'items': str_}}},
    'RoleList': {'type': 'object', 'additionalProperties': True},
    'RoleDetail': {'type': 'object', 'additionalProperties': True, 'properties': {'etag': {'type': 'string', 'description': 'Quoted LATEST definition version (any status) — send as If-Match.'},
        'latestVersion': {'type': 'integer'},
        'effectiveVersion': {'type': ['integer', 'null'], 'description': '1.2.0: version of the APPROVED definition effective at `readAt` (null = the role confers nothing). Send as expectedEffectiveVersion.'},
        'effectivePermissions': {'type': 'array', 'items': str_, 'description': '1.2.0: sorted permissions of that effective definition ([] if none). The role editor starts from this list.'},
        'readAt': {**ts, 'description': '1.2.0: server time of the read.'}}},
    'PermissionList': {'type': 'object', 'additionalProperties': True},
    'ApprovalRequest': {'type': 'object', 'required': ['id', 'action', 'status', 'version', 'etag', 'viewer'], 'properties': {
        'id': uuid, 'action': {'$ref': '#/components/schemas/ApprovalAction'}, 'status': {'$ref': '#/components/schemas/ApprovalStatus'},
        'version': {'type': 'integer'}, 'etag': str_, 'emergency': {'type': 'boolean'},
        'authorizationMode': {'$ref': '#/components/schemas/AuthorizationMode'},
        'authorizationPolicy': {'oneOf': [{'$ref': '#/components/schemas/AuthorizationPolicy'}, {'type': 'null'}], 'description': 'SA-FULL-AUTHORITY-V1 identifies the management-approved same-active-Super-Admin path; null for standard/recovery requests.'},
        'decisionMode': {'$ref': '#/components/schemas/DecisionMode'},
        'authorization': {'type': 'string', 'enum': ['INDEPENDENT'], 'description': 'Only on the POST /staff/{staffId}/recovery-authorization response.'},
        'idempotentReplay': {'type': 'boolean'},
        'authorizer': {'type': ['object', 'null'], 'description': 'A2-IR: the single authorizer of an INDEPENDENT_AUTHORIZATION (null otherwise). Never a checker.',
            'properties': {'kind': {'type': 'string', 'enum': ['STAFF']}, 'staffId': uuid, 'displayName': {'type': ['string', 'null']}}},
        'target': {'type': 'object', 'properties': {'type': str_, 'id': str_, 'staffId': nuuid, 'displayName': {'type': ['string', 'null']}, 'version': {'type': 'integer'}}},
        'maker': {'type': 'object', 'properties': {'kind': {'type': 'string', 'enum': ['STAFF', 'RECOVERY_AUTHORITY']}, 'staffId': nuuid, 'displayName': {'type': ['string', 'null']}, 'authorityId': str_}},
        'checker': {'type': ['object', 'null'], 'properties': {'kind': {'type': 'string', 'enum': ['STAFF', 'RECOVERY_AUTHORITY']}, 'staffId': nuuid, 'displayName': {'type': ['string', 'null']}, 'authorityId': str_}},
        'requiredMakerPermission': str_, 'requiredCheckerPermission': str_, 'reason': str_, 'decisionReason': {'type': ['string', 'null']},
        'staleReason': {'type': ['string', 'null']}, 'details': open_obj, 'authorityNotBefore': nts, 'createdAt': ts, 'expiresAt': ts,
        'decidedAt': nts, 'executedAt': nts, 'executionResult': {'type': ['object', 'null']},
        'viewer': {'type': 'object', 'properties': {'canApprove': {'type': 'boolean'}, 'canReject': {'type': 'boolean'}, 'canCancel': {'type': 'boolean'},
            'blockedReason': {'type': ['string', 'null'], 'enum': [None, 'NOT_PENDING', 'SELF_APPROVAL', 'AFFECTED_PARTY', 'MISSING_PERMISSION', 'EMERGENCY_AUTHORITY_REQUIRED', 'ROLE_CO_BENEFICIARY', 'SUPER_ADMIN_SINGLE_ACTOR_REQUIRED', 'INDEPENDENT_ACTOR_REQUIRED']},
            'stepUp': open_obj}}}},
    'ApprovalRequestDetail': {'allOf': [{'$ref': '#/components/schemas/ApprovalRequest'}, {'type': 'object', 'properties': {'history': {'type': 'array', 'items': open_obj}}}]},
    'ApprovalPage': page_of('ApprovalRequest'),
}
err_desc = {400: 'VALIDATION_FAILED / IDEMPOTENCY_KEY_REQUIRED', 401: 'UNAUTHENTICATED (no/expired session)',
            403: 'FORBIDDEN / CSRF_REJECTED / STEP_UP_REQUIRED / STEP_UP_INVALID / SELF_APPROVAL_FORBIDDEN / AFFECTED_PARTY_FORBIDDEN / SUPER_ADMIN_SINGLE_ACTOR_REQUIRED / RECOVERY_SECURITY_REVIEW_REQUIRED / RECOVERY_AUTHORIZER_INELIGIBLE',
            404: 'NOT_FOUND (also the generic unknown-route 404 for unsigned/invalid BFF calls or disabled admin API)',
            409: 'CONFLICT / RESOURCE_VERSION_STALE (including stale If-Match; context.currentVersion, or context.status=STALE if approval closed) / ROLE_EFFECTIVE_VERSION_STALE (role definition change bound to an outdated effective version) / APPROVAL_NOT_PENDING / APPROVAL_ALREADY_PENDING / APPROVAL_EXPIRED (approve/reject closes due PENDING request as EXPIRED) / LAST_SUPER_ADMIN_PROTECTED / NO_ELIGIBLE_CHECKER / RECOVERY_ALREADY_AUTHORIZED / MFA_NOT_ENROLLED',
            422: 'IDEMPOTENCY_KEY_REUSED / INVALID_STATE / ROLE_CONFLICT (incompatible role combinations)', 428: 'PRECONDITION_REQUIRED (required If-Match missing or unparsable; or, on role definition changes, a required expectedEffectiveVersion missing — context.field)', 429: 'RATE_LIMITED',
            503: 'FEATURE_UNAVAILABLE (governance disabled: ADMIN_STAFF_GOVERNANCE_ENABLED ≠ approved-v1; or emergency recovery disabled)'}
responses = {f'E{c}': {'description': d, 'content': {'application/json': {'schema': {'$ref': '#/components/schemas/Error'}}}} for c, d in err_desc.items()}
params = {
    'IdempotencyKey': {'name': 'Idempotency-Key', 'in': 'header', 'required': True, 'schema': {'type': 'string', 'pattern': '^[A-Za-z0-9_-]{16,64}$'},
        'description': 'Fresh random key per user intent; reuse it ONLY to retry the same body.'},
    'IfMatch': {'name': 'If-Match', 'in': 'header', 'required': True, 'schema': {'type': 'string', 'example': '"3"'}, 'description': 'The `etag` (quoted version) the user saw.'},
    'StepUp': {'name': 'X-SF-Step-Up', 'in': 'header', 'required': True, 'schema': {'type': 'string'}, 'description': 'Single-use step-up token bound to operation/target/version/body digest.'},
    'CsrfToken': {'name': 'X-CSRF-Token', 'in': 'header', 'required': True, 'schema': {'type': 'string'}, 'description': 'Echo of the __Host-sf_admin_csrf cookie.'},
    'StaffId': {'name': 'staffId', 'in': 'path', 'required': True, 'schema': uuid},
    'ApprovalId': {'name': 'id', 'in': 'path', 'required': True, 'schema': uuid},
    'RoleKey': {'name': 'roleKey', 'in': 'path', 'required': True, 'schema': {'$ref': '#/components/schemas/RoleKey'}},
    'Page': {'name': 'page', 'in': 'query', 'schema': {'type': 'integer', 'minimum': 1, 'maximum': 10000, 'default': 1}},
    'PageSize': {'name': 'pageSize', 'in': 'query', 'schema': {'type': 'integer', 'minimum': 1, 'maximum': 100, 'default': 25}},
}
doc = {
    'openapi': '3.1.0',
    'info': {'title': 'Starfetch Admin API — Phase A2 staff governance (IMPLEMENTED, NOT DEPLOYED)', 'version': '1.2.0-a2-ops',
        'summary': 'Staff directory, maker-checker governance, Approval Center, recovery and security monitoring.',
        'description': ('Companion to docs/admin/ADMIN_A1_OPENAPI.yaml (all A1 transport rules apply unchanged: BFF HMAC signing, '
            'X-Request-ID, CSRF cookie echo, envelopes `{data,meta}` / `{error}`, Cache-Control: no-store, UTC timestamps).\n\n'
            '* Every route except GET /governance/capabilities returns 503 FEATURE_UNAVAILABLE unless ADMIN_STAFF_GOVERNANCE_ENABLED=approved-v1.\n'
            '* Maker requests return 202; approval/rejection/cancellation and step-up initiation return 200. Independent recovery is a distinct 200 operation: '
            'POST /staff/{staffId}/recovery-authorization, where one eligible Super Admin independently authorizes the recovery of ANOTHER recovery-restricted '
            'account (200, executed, decisionMode INDEPENDENT_AUTHORIZATION, no checker).\n'
            '* Maker requests, approve/reject and independent recovery require X-CSRF-Token, Idempotency-Key, If-Match (except new invitations) and X-SF-Step-Up bound to the exact body. Cancel requires CSRF and If-Match only; step-up initiation requires CSRF and binding body.\n'
            '* All A2 version mismatches use 409 RESOURCE_VERSION_STALE, not 412. Missing or unparsable required If-Match returns 428. A matching version but invalid or mismatched step-up grant returns 403 STEP_UP_INVALID. Approval target changes can close the request as STALE (409); do not retry that request.\n'
            '* 1.2.0-a2-ops (additive): GET /roles/{roleKey} adds effectiveVersion / effectivePermissions / readAt; role definition changes accept expectedEffectiveVersion, which is required for removals and initial definitions (428 / 409 ROLE_EFFECTIVE_VERSION_STALE / 422 EMPTY_INITIAL_DEFINITION).\n'
            '* ROLE_CONFLICT is 422; APPROVAL_EXPIRED is 409 (not 410). Security-event categories are the eight values in the security/events category enum.\n'
            '* Self-requests (target = caller) → 403 FORBIDDEN with error.context.reason = "OWN_ACCOUNT" (and availableActions[*].reason = "OWN_ACCOUNT" on the staff record); makers cannot decide their own request; the affected staff member cannot decide.\n'
            '* Credentials (invitation link + enrolment PIN) are NEVER returned by this API; they are issued by the operator CLI.\n'
            '* Emergency recovery approval is NEVER possible through this API (offline Ed25519 recovery authority + operator CLI).\n'
            '* Responses never include password hashes, token/PIN/recovery-code digests, signatures, idempotency keys, session ids or audit hashes.\n'
            '* Parity with the controller is enforced by src/modules/admin/governance/admin-a2-openapi-parity.spec.ts.'),
        'license': {'name': 'Proprietary — Starfetch Invest Ltd', 'identifier': 'LicenseRef-Proprietary'}},
    'servers': [{'url': 'https://starfetch-api.vercel.app/api/v1/admin', 'description': 'Production backend — A1 deployed with release gates disabled; A2 not deployed. Do not use for integration testing.'}],
    'tags': [{'name': n} for n in ['Governance', 'Staff directory', 'Staff requests', 'Recovery', 'Roles and permissions', 'Approval Center', 'Security monitoring']],
    'security': [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}],
    'paths': paths,
    'components': {
        'securitySchemes': {
            'bffSignature': {'type': 'apiKey', 'in': 'header', 'name': 'X-SF-Admin-Signature', 'description': 'See ADMIN_A1_OPENAPI.yaml (SF-ADMIN-HMAC-V1).'},
            'bffKeyId': {'type': 'apiKey', 'in': 'header', 'name': 'X-SF-Admin-Key-Id'},
            'staffSession': {'type': 'apiKey', 'in': 'cookie', 'name': '__Host-sf_admin_session'}},
        'parameters': params, 'responses': responses, 'schemas': schemas},
}

class NoAlias(yaml.SafeDumper):
    def ignore_aliases(self, data): return True
with open(OUT, 'w') as f:
    f.write('# GENERATED by docs/admin/tools/gen-a2-openapi.py — edit the generator, not this file.\n')
    yaml.dump(doc, f, Dumper=NoAlias, sort_keys=False, allow_unicode=True, width=140)
print('paths', len(paths), 'operations', sum(len(v) for v in paths.values()))
