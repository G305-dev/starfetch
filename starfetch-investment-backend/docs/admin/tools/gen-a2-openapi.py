#!/usr/bin/env python3
"""Generates docs/admin/ADMIN_A2_GOVERNANCE_OPENAPI.yaml from one table of the 30 implemented governance operations.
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
            'responses': {**ok(data), **E(401, 403, 404, 422, 503)}}

def maker(tag, summary, perm, action, req_schema, params=(), ifmatch=True, extra=''):
    p = list(params) + [H['csrf'], H['idem']] + ([H['ifm']] if ifmatch else []) + [H['stepup']]
    return {'tags': [tag], 'summary': summary, 'operationId': None,
            'description': (f'Maker request for `{action}` (requires `{perm}`; an independent checker needs '
                            f'the action\'s checker permission). Creates a PENDING approval request and returns **202**; nothing '
                            f'changes until a different eligible staff member approves. Step-up operation '
                            f'`governance.request.{action}`, bound to the target, its version and the SHA-256 of these exact body '
                            f'bytes. Same maker + same Idempotency-Key + same body → the original request (202); different body → '
                            f'422 IDEMPOTENCY_KEY_REUSED. ' + extra),
            'security': [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}],
            'x-starfetch-permission': perm, 'x-starfetch-approval-action': action,
            'parameters': p, 'requestBody': body(req_schema),
            'responses': {**ok('ApprovalRequest', 'Accepted — PENDING approval request created (or idempotent replay)', '202'),
                          **E(400, 401, 403, 404, 409, 412, 422, 428, 503)}}

def decide(summary, kind):
    stepup = kind in ('approve', 'reject')
    p = [H['approvalId'], H['csrf'], H['idem'], H['ifm']] + ([H['stepup']] if stepup else [])
    desc = {
        'approve': 'Checker approval. Requires the action\'s checker permission (see `requiredCheckerPermission`); the caller must not be the maker or the affected staff member, and (for ROLE_DEFINITION_CHANGE that adds permissions) must not hold the role being widened. Step-up operation `governance.approve` bound to the request id and version. The effect is executed in the same transaction; a target whose version moved since the request was made turns the request STALE (409 RESOURCE_VERSION_STALE). Emergency requests cannot be approved through the API (only by an offline recovery authority via the operator CLI).',
        'reject': 'Checker rejection (same eligibility as approve, step-up `governance.reject`).',
        'cancel': 'The maker withdraws their own PENDING request. No step-up (cancelling reduces risk).',
    }[kind]
    return {'tags': ['Approval Center'], 'summary': summary, 'operationId': None,
            'description': desc + ' Requires `approvals.read`; If-Match = the request version (`etag`).',
            'security': [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}],
            'x-starfetch-permission': 'approvals.read',
            'parameters': p, 'requestBody': body('ApproveBody' if kind == 'approve' else 'ReasonBody'),
            'responses': {**ok('ApprovalRequest'), **E(400, 401, 403, 404, 409, 410, 412, 422, 428, 503)}}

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
    '/staff/{staffId}/effective-permissions': {'get': get('Staff directory', 'Effective permissions resolved from ACTIVE assignments of APPROVED role definitions', 'staff.read', 'EffectivePermissions', params=[H['staffId']])},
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
        extra='409 NO_ELIGIBLE_CHECKER (context.emergencyRecovery = AVAILABLE|DISABLED) when no independent staff checker exists. `emergency: true` is accepted only when emergency recovery is ENABLED and no independent checker exists (otherwise 503 FEATURE_UNAVAILABLE {feature: EMERGENCY_RECOVERY}, or 422 INVALID_STATE with context.eligibleCheckers); the request then waits for the cool-off (`authorityNotBefore`) and an offline recovery-authority signature applied by the operator CLI.')},
    '/staff/{staffId}/roles/grant': {'post': maker('Staff requests', 'Request a role grant', 'staff.role.assign.request', 'STAFF_ROLE_GRANT', 'RoleBody', [H['staffId']],
        extra='Incompatible combinations (SUPER_ADMIN+FINANCE, SUPER_ADMIN+COMPLIANCE, AUDITOR+any) → 409 ROLE_CONFLICT.')},
    '/staff/{staffId}/roles/revoke': {'post': maker('Staff requests', 'Request a role revocation', 'staff.role.assign.request', 'STAFF_ROLE_REVOKE', 'RoleBody', [H['staffId']],
        extra='Removing the last usable SUPER_ADMIN → 409 LAST_SUPER_ADMIN_PROTECTED.')},
    '/roles': {'get': get('Roles and permissions', 'Role catalogue with the current APPROVED definition and any pending change', 'staff.read', 'RoleList')},
    '/roles/{roleKey}': {'get': get('Roles and permissions', 'Role definition history', 'staff.read', 'RoleDetail', params=[H['roleKey']])},
    '/roles/{roleKey}/definition-changes': {'post': maker('Roles and permissions', 'Request a role-definition change (full permission list)', 'staff.role.assign.request', 'ROLE_DEFINITION_CHANGE', 'RoleDefinitionBody', [H['roleKey']],
        extra='If-Match = latest definition version (`etag` of GET /roles/{roleKey}). SUPER_ADMIN can never receive the forbidden finance/compliance decision permissions; AUDITOR stays read-only.')},
    '/permissions': {'get': get('Roles and permissions', 'Permission catalogue', 'staff.read', 'PermissionList')},
    '/approvals': {'get': get('Approval Center', 'List approval requests', 'approvals.read', 'ApprovalPage', params=[
        {'name': 'status', 'in': 'query', 'schema': {'$ref': '#/components/schemas/ApprovalStatus'}},
        {'name': 'action', 'in': 'query', 'schema': {'$ref': '#/components/schemas/ApprovalAction'}},
        {'name': 'targetStaffId', 'in': 'query', 'schema': {'type': 'string', 'format': 'uuid'}},
        {'name': 'mine', 'in': 'query', 'schema': {'type': 'string', 'enum': ['made', 'decided']}}, H['page'], H['pageSize']])},
    '/approvals/{id}': {'get': get('Approval Center', 'Approval request with viewer state and history', 'approvals.read', 'ApprovalRequestDetail', params=[H['approvalId']])},
    '/approvals/{id}/approve': {'post': decide('Approve a request (independent checker)', 'approve')},
    '/approvals/{id}/reject': {'post': decide('Reject a request (independent checker)', 'reject')},
    '/approvals/{id}/cancel': {'post': decide('Cancel own pending request (maker)', 'cancel')},
    '/security/events': {'get': get('Security monitoring', 'Security events (allow-listed details only)', 'security.monitor.read', 'SecurityEventPage', params=[
        {'name': 'category', 'in': 'query', 'schema': {'type': 'string', 'enum': ['FAILED_AUTH', 'MFA_RESETS', 'RECOVERY', 'SESSION_REVOCATIONS', 'PERMISSION_CHANGES', 'INVITATIONS', 'APPROVALS']}},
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
        'IDEMPOTENCY_KEY_REQUIRED', 'PRECONDITION_REQUIRED', 'INVALID_STATE', 'LAST_SUPER_ADMIN_PROTECTED', 'ROLE_CONFLICT', 'NOT_FOUND', 'NO_ELIGIBLE_CHECKER']},
    'RoleKey': {'type': 'string', 'enum': roles},
    'ApprovalAction': {'type': 'string', 'enum': actions},
    'ApprovalStatus': {'type': 'string', 'enum': ['PENDING', 'APPROVED', 'REJECTED', 'CANCELLED', 'EXPIRED', 'STALE']},
    'Capabilities': {'type': 'object', 'required': ['governance', 'emergencyRecovery', 'credentialDelivery', 'permissions', 'actions'], 'properties': {
        'governance': {'type': 'string', 'enum': ['ENABLED', 'UNAVAILABLE']},
        'emergencyRecovery': {'type': 'string', 'enum': ['ENABLED', 'DISABLED']},
        'credentialDelivery': {'type': 'string', 'enum': ['OPERATOR_CLI']},
        'permissions': {'type': 'array', 'items': str_},
        'actions': {'type': 'object', 'additionalProperties': {'type': 'object', 'properties': {
            'request': {'type': 'boolean'}, 'decide': {'type': 'boolean'}, 'makerPermission': str_, 'checkerPermission': str_}}}}},
    'GovernanceStepUpStart': {'type': 'object', 'required': ['operation', 'targetType', 'targetId', 'targetVersion', 'payloadHash'], 'properties': {
        'operation': {'type': 'string', 'description': '`governance.request.<ACTION>`, `governance.approve` or `governance.reject`'},
        'targetType': {'type': 'string', 'enum': ['staff_account', 'staff_role', 'staff_directory', 'admin_approval_request']},
        'targetId': {'type': 'string', 'minLength': 1, 'maxLength': 80}, 'targetVersion': {'type': 'integer', 'minimum': 0},
        'payloadHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$', 'description': 'SHA-256 (hex) of the exact JSON body bytes the protected request will send.'}}},
    'StepUpChallenge': {'type': 'object', 'description': 'Same shape as the A1 POST /auth/step-up response (challenge id, methods, expiry).', 'additionalProperties': True},
    'ReasonBody': {'type': 'object', 'required': ['reason'], 'properties': {'reason': reason}},
    'ApproveBody': {'type': 'object', 'required': ['reason'], 'properties': {'reason': reason,
        'identityVerified': {'type': 'boolean', 'description': 'Required true for STAFF_MFA_RESET / STAFF_RECOVERY_COMPLETE: the checker confirms the out-of-band identity check.'}}},
    'InviteBody': {'type': 'object', 'required': ['email', 'displayName', 'roleKeys', 'reason'], 'properties': {
        'email': {'type': 'string', 'format': 'email', 'maxLength': 254}, 'displayName': {'type': 'string', 'minLength': 1, 'maxLength': 120},
        'roleKeys': {'type': 'array', 'minItems': 1, 'maxItems': 3, 'uniqueItems': True, 'items': {'$ref': '#/components/schemas/RoleKey'}}, 'reason': reason}},
    'RoleBody': {'type': 'object', 'required': ['roleKey', 'reason'], 'properties': {'roleKey': {'$ref': '#/components/schemas/RoleKey'}, 'reason': reason}},
    'MfaResetBody': {'type': 'object', 'required': ['identityVerification', 'reason'], 'properties': {'identityVerification': ident, 'reason': reason}},
    'RecoveryReviewBody': {'type': 'object', 'required': ['recoveryAuthorizationId', 'identityVerification', 'reason'], 'properties': {
        'recoveryAuthorizationId': uuid, 'identityVerification': ident, 'reason': reason, 'emergency': {'type': 'boolean', 'default': False}}},
    'RoleDefinitionBody': {'type': 'object', 'required': ['permissions', 'reason'], 'properties': {
        'permissions': {'type': 'array', 'maxItems': 102, 'items': str_, 'description': 'The complete new permission list.'}, 'reason': reason}},
    'AvailableAction': {'type': 'object', 'properties': {'state': {'type': 'string', 'enum': ['AVAILABLE', 'UNAVAILABLE', 'RECOVERY_RESTRICTED']},
        'reason': str_, 'makerPermission': str_, 'checkerPermission': str_, 'stepUp': open_obj}},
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
    'SecurityEvent': {'allOf': [{'$ref': '#/components/schemas/AuditEntry'}, {'type': 'object', 'properties': {'category': {'type': ['string', 'null']}}}]},
    'SecurityEventPage': page_of('SecurityEvent'),
    'SecuritySummary': {'type': 'object', 'properties': {'generatedAt': ts, 'categories': {'type': 'object', 'additionalProperties': {'type': 'object', 'properties': {
        'last24h': {'type': 'integer'}, 'last7d': {'type': 'integer'}}}}, 'recoveryRestrictedStaff': {'type': 'integer'}, 'pendingApprovals': {'type': 'integer'},
        'pendingEmergencyRecoveries': {'type': 'integer'}, 'openCredentialTickets': {'type': 'integer'}, 'auditChain': {'type': 'string', 'enum': ['INTACT', 'BROKEN']}}},
    'EffectivePermissions': {'type': 'object', 'additionalProperties': True, 'properties': {'roles': {'type': 'array', 'items': str_}, 'permissions': {'type': 'array', 'items': str_}}},
    'RoleList': {'type': 'object', 'additionalProperties': True},
    'RoleDetail': {'type': 'object', 'additionalProperties': True, 'properties': {'etag': str_}},
    'PermissionList': {'type': 'object', 'additionalProperties': True},
    'ApprovalRequest': {'type': 'object', 'required': ['id', 'action', 'status', 'version', 'etag', 'viewer'], 'properties': {
        'id': uuid, 'action': {'$ref': '#/components/schemas/ApprovalAction'}, 'status': {'$ref': '#/components/schemas/ApprovalStatus'},
        'version': {'type': 'integer'}, 'etag': str_, 'emergency': {'type': 'boolean'},
        'target': {'type': 'object', 'properties': {'type': str_, 'id': str_, 'staffId': nuuid, 'displayName': {'type': ['string', 'null']}, 'version': {'type': 'integer'}}},
        'maker': {'type': 'object', 'properties': {'kind': {'type': 'string', 'enum': ['STAFF', 'RECOVERY_AUTHORITY']}, 'staffId': nuuid, 'displayName': {'type': ['string', 'null']}, 'authorityId': str_}},
        'checker': {'type': ['object', 'null'], 'properties': {'kind': {'type': 'string', 'enum': ['STAFF', 'RECOVERY_AUTHORITY']}, 'staffId': nuuid, 'displayName': {'type': ['string', 'null']}, 'authorityId': str_}},
        'requiredMakerPermission': str_, 'requiredCheckerPermission': str_, 'reason': str_, 'decisionReason': {'type': ['string', 'null']},
        'staleReason': {'type': ['string', 'null']}, 'details': open_obj, 'authorityNotBefore': nts, 'createdAt': ts, 'expiresAt': ts,
        'decidedAt': nts, 'executedAt': nts, 'executionResult': {'type': ['object', 'null']},
        'viewer': {'type': 'object', 'properties': {'canApprove': {'type': 'boolean'}, 'canReject': {'type': 'boolean'}, 'canCancel': {'type': 'boolean'},
            'blockedReason': {'type': ['string', 'null'], 'enum': [None, 'NOT_PENDING', 'SELF_APPROVAL', 'AFFECTED_PARTY', 'MISSING_PERMISSION', 'EMERGENCY_AUTHORITY_REQUIRED', 'ROLE_CO_BENEFICIARY']},
            'stepUp': open_obj}}}},
    'ApprovalRequestDetail': {'allOf': [{'$ref': '#/components/schemas/ApprovalRequest'}, {'type': 'object', 'properties': {'history': {'type': 'array', 'items': open_obj}}}]},
    'ApprovalPage': page_of('ApprovalRequest'),
}
err_desc = {400: 'VALIDATION_FAILED / IDEMPOTENCY_KEY_REQUIRED', 401: 'UNAUTHENTICATED (no/expired session)',
            403: 'FORBIDDEN / CSRF_REJECTED / STEP_UP_REQUIRED / STEP_UP_INVALID / SELF_APPROVAL_FORBIDDEN / AFFECTED_PARTY_FORBIDDEN / RECOVERY_SECURITY_REVIEW_REQUIRED',
            404: 'NOT_FOUND (also the generic unknown-route 404 for unsigned/invalid BFF calls or disabled admin API)',
            409: 'CONFLICT / RESOURCE_VERSION_STALE / APPROVAL_NOT_PENDING / APPROVAL_ALREADY_PENDING / INVALID_STATE / LAST_SUPER_ADMIN_PROTECTED / ROLE_CONFLICT / NO_ELIGIBLE_CHECKER',
            410: 'APPROVAL_EXPIRED (the request is committed as EXPIRED)', 412: 'RESOURCE_VERSION_STALE (If-Match does not match the current version)',
            422: 'IDEMPOTENCY_KEY_REUSED / VALIDATION_FAILED', 428: 'PRECONDITION_REQUIRED (If-Match missing)', 429: 'RATE_LIMITED',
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
    'info': {'title': 'Starfetch Admin API — Phase A2 staff governance (IMPLEMENTED, NOT DEPLOYED)', 'version': '1.0.0-a2',
        'summary': 'Staff directory, maker-checker governance, Approval Center, recovery and security monitoring.',
        'description': ('Companion to docs/admin/ADMIN_A1_OPENAPI.yaml (all A1 transport rules apply unchanged: BFF HMAC signing, '
            'X-Request-ID, CSRF cookie echo, envelopes `{data,meta}` / `{error}`, Cache-Control: no-store, UTC timestamps).\n\n'
            '* Every route except GET /governance/capabilities returns 503 FEATURE_UNAVAILABLE unless ADMIN_STAFF_GOVERNANCE_ENABLED=approved-v1.\n'
            '* Every mutation is a maker REQUEST (202) — nothing changes until an independent eligible checker approves.\n'
            '* Makers and checkers need: X-CSRF-Token, Idempotency-Key, If-Match (except new invitations) and X-SF-Step-Up bound to the exact body.\n'
            '* Self-requests (target = caller) → 403 FORBIDDEN with error.context.reason = "OWN_ACCOUNT" (and availableActions[*].reason = "OWN_ACCOUNT" on the staff record); makers cannot decide their own request; the affected staff member cannot decide.\n'
            '* Credentials (invitation link + enrolment PIN) are NEVER returned by this API; they are issued by the operator CLI.\n'
            '* Emergency recovery approval is NEVER possible through this API (offline Ed25519 recovery authority + operator CLI).\n'
            '* Responses never include password hashes, token/PIN/recovery-code digests, signatures, idempotency keys, session ids or audit hashes.\n'
            '* Parity with the controller is enforced by src/modules/admin/governance/admin-a2-openapi-parity.spec.ts.'),
        'license': {'name': 'Proprietary — Starfetch Invest Ltd', 'identifier': 'LicenseRef-Proprietary'}},
    'servers': [{'url': 'https://starfetch-api.vercel.app/api/v1/admin', 'description': 'Production backend — admin module NOT deployed and disabled (flags default off)'}],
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
