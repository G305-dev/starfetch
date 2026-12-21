#!/usr/bin/env python3
"""Generates docs/admin/ADMIN_A8_A9_FIXTURES.json — SYNTHETIC example payloads for every A8/A9 success schema and the
important denial / unavailable states — and VALIDATES each one against ADMIN_A8_A9_OPENAPI.json (JSON Schema 2020-12).
Every id, name and count below is fabricated for frontend development only; none describes a real person or metric.

    python3 docs/admin/tools/gen-a8a9-fixtures.py docs/admin/ADMIN_A8_A9_OPENAPI.json docs/admin/ADMIN_A8_A9_FIXTURES.json
"""
import json, sys
import jsonschema

SPEC, OUT = sys.argv[1], sys.argv[2]
spec = json.load(open(SPEC, encoding='utf-8'))
S = spec['components']['schemas']
U = lambda n: f'00000000-0000-4000-8000-{n:012d}'
T0 = '2026-12-21T08:00:00.000Z'
T1 = '2026-12-21T08:00:45.000Z'
STAFF_A, STAFF_B, INVESTOR = U(101), U(102), U(201)
act = lambda state='AVAILABLE', perm=None, chk=None, blockers=(), ar=None, step=None: {
    'state': state, 'requiredPermission': perm, 'checkerPermission': chk, 'approvalRequestId': ar, 'stepUp': step, 'blockers': list(blockers)}
doc_item = {'id': 'ind_' + U(301), 'family': 'INDIVIDUAL_KYC', 'subjectKind': 'INDIVIDUAL', 'subjectId': INVESTOR, 'documentType': 'PASSPORT',
            'contentType': 'application/pdf', 'sizeBytes': 182044, 'availability': 'AVAILABLE', 'reviewStatus': 'PENDING_REVIEW', 'uploadedAt': T0,
            'version': 1, 'etag': '"1"'}
grant = {'grantId': U(401), 'kind': 'DOWNLOAD', 'state': 'AWAITING_REDEMPTION', 'staffId': STAFF_A, 'approvalRequestId': U(501), 'issuedAt': T0,
         'expiresAt': '2026-12-21T08:10:00.000Z', 'redeemedAt': None, 'urlExpiresAt': None}
msg = {'id': U(601), 'authorKind': 'INVESTOR', 'authorStaffId': None, 'body': 'Synthetic question about statement delivery.', 'createdAt': T0}
ticket = {'id': U(701), 'reference': 'SUP-7K2M9Q4X', 'status': 'OPEN', 'category': None, 'slaStatus': 'UNKNOWN', 'subject': 'Synthetic ticket',
          'investorUserId': INVESTOR, 'assigneeStaffId': None, 'escalationLevel': None, 'createdAt': T0, 'updatedAt': T0, 'lastMessageAt': T0, 'version': 1, 'etag': '"1"'}
ticket_detail = {**ticket, 'messages': [msg], 'events': [], 'availableActions': {
    'respond': act(perm='support.respond'), 'assign': act(perm='support.assign'), 'escalate': act(perm='support.escalate'),
    'addInternalNote': act('DENIED', 'support.internal-notes.write'), 'readInternalNotes': act(perm='support.internal-notes.read')}}
job = {'id': U(801), 'kind': 'REPORT', 'reportKey': 'STAFF_DIRECTORY', 'parameters': {}, 'status': 'READY', 'requestedByStaffId': STAFF_A,
       'approvalRequestId': U(502), 'approvedByStaffId': STAFF_B, 'attempts': 1, 'rowCount': 12, 'byteCount': 1450, 'contentSha256': 'a' * 64,
       'failureCode': None, 'createdAt': T0, 'completedAt': T1, 'expiresAt': '2026-12-22T08:00:45.000Z', 'retrievalsRemaining': 3,
       'availableActions': {'retrieve': act(perm='reports.export.request')}}
tiles = [
    {'key': 'pendingApprovals', 'status': 'AVAILABLE', 'value': '3', 'unit': 'COUNT', 'currency': None, 'asOf': T0, 'reason': None},
    {'key': 'activeStaff', 'status': 'AVAILABLE', 'value': '0', 'unit': 'COUNT', 'currency': None, 'asOf': T0, 'reason': None},
    {'key': 'securityEvents24h', 'status': 'UNAVAILABLE', 'value': None, 'unit': 'COUNT', 'currency': None, 'asOf': None, 'reason': 'PERMISSION_REQUIRED'},
    {'key': 'investmentAccountsActive', 'status': 'UNAVAILABLE', 'value': None, 'unit': 'COUNT', 'currency': None, 'asOf': None, 'reason': 'FEATURE_OFF'},
    {'key': 'openSupportTickets', 'status': 'UNAVAILABLE', 'value': None, 'unit': 'COUNT', 'currency': None, 'asOf': None, 'reason': 'FEATURE_OFF'},
    {'key': 'downloadRequestsPending', 'status': 'UNKNOWN', 'value': None, 'unit': 'COUNT', 'currency': None, 'asOf': None, 'reason': 'QUERY_TIMEOUT'},
    {'key': 'exportJobsQueued', 'status': 'AVAILABLE', 'value': '1', 'unit': 'COUNT', 'currency': None, 'asOf': T0, 'reason': None},
    {'key': 'financialPositions', 'status': 'UNAVAILABLE', 'value': None, 'unit': 'COUNT', 'currency': None, 'asOf': None, 'reason': 'NOT_RELEASED'}]
settings_view = {
    'general': {'versionNo': 0, 'etag': '"0"', 'settings': {'schemaVersion': 1, 'downloadWindowMinutes': 10, 'exportRetentionHours': 24, 'auditExportMaxRangeDays': 31},
                'approvalRequestId': None, 'updatedAt': None, 'pendingApprovalRequestId': None},
    'security': {'versionNo': 1, 'etag': '"1"', 'settings': {'schemaVersion': 1, 'idleTimeoutMinutes': 10, 'absoluteTimeoutHours': 8},
                 'approvalRequestId': U(503), 'updatedAt': T0, 'pendingApprovalRequestId': None},
    'floors': {'mfaRequired': True, 'idleTimeoutMinutesMax': 15, 'absoluteTimeoutHoursMax': 8, 'maxConcurrentSessions': 1},
    'availableActions': {'changeGeneral': act(perm='settings.general.manage', chk='settings.change.approve',
                                              step={'operation': 'governance.request.SETTINGS_GENERAL_CHANGE', 'targetType': 'admin_settings', 'targetId': 'general', 'targetVersion': 0}),
                         'changeSecurity': act('DENIED', 'settings.security.manage', 'settings.change.approve')}}
# Complete GET /admin/approvals/{id} data fixtures, not maker POST responses.
action_specs = {v['action']: v for v in spec['x-starfetch-action-matrix']}
def approval_review(action, num, target_id, target_version, review=None, **viewer):
    a = action_specs[action]
    aid = U(num)
    return {
        'id': aid, 'action': action, 'status': 'PENDING', 'version': 1, 'etag': '"1"',
        'emergency': False, 'decisionMode': 'MAKER_CHECKER', 'authorizer': None,
        'target': {'type': a['targetType'], 'id': target_id, 'staffId': None, 'displayName': action.replace('_', ' ').title(), 'version': target_version},
        'maker': {'kind': 'STAFF', 'staffId': STAFF_A, 'displayName': 'Synthetic maker'}, 'checker': None,
        'requiredMakerPermission': a['maker'], 'requiredCheckerPermission': a['checker'],
        'reason': 'Synthetic approval review only.', 'decisionReason': None, 'staleReason': None,
        'details': {'action': action, **({'review': review} if review is not None else {})},
        'authorityNotBefore': None, 'createdAt': T0, 'expiresAt': '2026-12-22T08:00:00.000Z', 'decidedAt': None, 'executedAt': None, 'executionResult': None,
        'viewer': {'canApprove': True, 'canReject': True, 'canCancel': False, 'blockedReason': None,
                   'stepUp': {d: {'operation': 'governance.' + d, 'targetType': 'admin_approval_request', 'targetId': aid, 'targetVersion': 1} for d in ('approve', 'reject')}, **viewer},
        'history': [],
    }

def setting_review(section, current_version, current, proposed, *, base_version=None, base=None, super_admin=True, has_permission=True):
    be = current_version if base_version is None else base_version
    return {'section': section, 'baseVersionNo': be, 'baseSettings': current if base is None else base,
            'currentVersionNo': current_version, 'currentSettings': current, 'proposedSettings': proposed,
            'versionMatches': be == current_version,
            'checkerEligibility': {'hasActiveSuperAdminAssignment': super_admin, 'hasRequiredApprovalPermission': has_permission}}

general_default = spec['x-starfetch-settings']['defaults']['general']
security_default = spec['x-starfetch-settings']['defaults']['security']
general_proposed = {**general_default, 'downloadWindowMinutes': 5}
security_proposed = {**security_default, 'idleTimeoutMinutes': 10, 'absoluteTimeoutHours': 4}
review_doc = {'requestId': U(1101), 'document': doc_item, 'metadataBasis': 'CURRENT_ENTITLED_METADATA'}
review_report = {'exportId': U(1102), 'reportKey': 'STAFF_DIRECTORY', 'parameters': {'from': '2026-12-01', 'to': '2026-12-15'}}
review_audit = {'exportId': U(1103), 'parameters': {'from': '2026-12-01', 'to': '2026-12-15', 'action': 'STAFF_LOGIN_SUCCEEDED', 'actorStaffId': STAFF_A}}
review_general = setting_review('general', 0, general_default, general_proposed)
review_security = setting_review('security', 0, security_default, security_proposed)
err = lambda code, msg, ctx=None: {'error': {'code': code, 'message': msg, 'requestId': 'req-synthetic-0001', **({'context': ctx} if ctx else {})}}
F = {
    'ApprovalDetail.document_download': ('A8A9ApprovalDetail', approval_review('DOCUMENT_DOWNLOAD', 1201, U(1101), 0, review_doc)),
    'ApprovalDetail.report_export': ('A8A9ApprovalDetail', approval_review('REPORT_EXPORT', 1202, U(1102), 0, review_report)),
    'ApprovalDetail.audit_export': ('A8A9ApprovalDetail', approval_review('AUDIT_EXPORT', 1203, U(1103), 0, review_audit)),
    'ApprovalDetail.general_settings': ('A8A9ApprovalDetail', approval_review('SETTINGS_GENERAL_CHANGE', 1204, 'general', 0, review_general)),
    'ApprovalDetail.security_settings': ('A8A9ApprovalDetail', approval_review('SETTINGS_SECURITY_CHANGE', 1205, 'security', 0, review_security)),
    'ApprovalDetail.document_review_denied': ('A8A9ApprovalDetail', approval_review('DOCUMENT_DOWNLOAD', 1201, U(1101), 0, canApprove=False, blockedReason='INDEPENDENT_ACTOR_REQUIRED')),
    'ApprovalDetail.settings_non_super_admin': ('A8A9ApprovalDetail', approval_review('SETTINGS_SECURITY_CHANGE', 1205, 'security', 0,
        setting_review('security', 0, security_default, security_proposed, super_admin=False), canApprove=False, blockedReason='INDEPENDENT_ACTOR_REQUIRED')),
    'ApprovalDetail.settings_stale_version': ('A8A9ApprovalDetail', approval_review('SETTINGS_GENERAL_CHANGE', 1206, 'general', 0,
        setting_review('general', 1, general_proposed, {**general_default, 'exportRetentionHours': 12}, base_version=0, base=general_default))),
    'ApprovalDetail.approvals_read_only': ('A8A9ApprovalDetail', approval_review('AUDIT_EXPORT', 1203, U(1103), 0, canApprove=False, canReject=False, blockedReason='MISSING_PERMISSION')),
    'DocumentPage.empty_denyall': ('DocumentPage', {'items': [], 'page': 1, 'pageSize': 25, 'hasMore': False}),
    'DocumentPage.synthetic': ('DocumentPage', {'items': [doc_item], 'page': 1, 'pageSize': 25, 'hasMore': False}),
    'DocumentDetail': ('DocumentDetail', {**doc_item, 'sourceEntitlement': 'GRANTED', 'myDownloadGrants': [grant], 'watermark': 'NOT_APPLIED', 'retention': 'NOT_CONFIGURED',
                                          'availableActions': {'view': act(perm='documents.view'), 'requestDownload': act(perm='documents.download.request', chk='documents.download.approve',
                                              step={'operation': 'governance.request.DOCUMENT_DOWNLOAD', 'targetType': 'document_download_request', 'targetId': '<client uuid>', 'targetVersion': 0})}}),
    'SignedDocumentUrl.view': ('SignedDocumentUrl', {'grantId': U(402), 'url': 'https://objects.example.invalid/synthetic?X-Amz-Expires=60', 'expiresAt': T1,
                                                     'expiresInSeconds': 45, 'disposition': 'inline', 'watermark': 'NOT_APPLIED'}),
    'DocumentAccessHistoryPage': ('DocumentAccessHistoryPage', {'items': [grant, {**grant, 'grantId': U(402), 'kind': 'VIEW', 'state': 'URL_ISSUED', 'approvalRequestId': None,
                                                                                  'expiresAt': T1, 'urlExpiresAt': T1}], 'page': 1, 'pageSize': 25, 'hasMore': False}),
    'SupportTicketPage': ('SupportTicketPage', {'items': [ticket], 'page': 1, 'pageSize': 25, 'hasMore': False}),
    'SupportTicketDetail': ('SupportTicketDetail', ticket_detail),
    'SupportResponseResult': ('SupportResponseResult', {'message': {**msg, 'id': U(602), 'authorKind': 'STAFF', 'authorStaffId': STAFF_A, 'body': 'Synthetic reply.'},
                                                        'ticket': {**ticket_detail, 'status': 'AWAITING_INVESTOR', 'version': 2, 'etag': '"2"'}, 'notification': 'TEMPLATE_NOT_APPROVED'}),
    'SupportInternalNotePage': ('SupportInternalNotePage', {'items': [{'id': U(901), 'ticketId': U(701), 'authorStaffId': STAFF_A, 'body': 'Synthetic note.', 'createdAt': T0}],
                                                            'page': 1, 'pageSize': 25, 'total': 1}),
    'ReportCatalogue': ('ReportCatalogue', {'items': [{'reportKey': k, 'columns': v['columns'], 'maxRows': v['maxRows'], 'sourcePermission': v['sourcePermission'],
                                                       'available': k == 'STAFF_DIRECTORY', 'parameters': {}} for k, v in spec['x-starfetch-report-catalogue'].items()],
                                            'rangeDaysMax': 31, 'retentionHours': 24, 'retrievalsMax': 3, 'formulaInjection': 'ESCAPED'}),
    'ExportJob.ready': ('ExportJob', job),
    'ExportJob.queued_audit': ('ExportJob', {**job, 'kind': 'AUDIT', 'reportKey': None, 'parameters': {'from': '2026-12-01', 'to': '2026-12-15'}, 'status': 'QUEUED', 'attempts': 0,
                                             'rowCount': None, 'byteCount': None, 'contentSha256': None, 'completedAt': None, 'expiresAt': None,
                                             'availableActions': {'retrieve': act('BLOCKED', 'audit.export.request', blockers=['EXPORT_NOT_READY'])}}),
    'AuditEventPage': ('AuditEventPage', {'items': [{'sequence': '1042', 'occurredAt': T0, 'actorKind': 'STAFF', 'actorStaffId': STAFF_A, 'action': 'STAFF_LOGIN_SUCCEEDED',
                                                     'targetType': 'staff_account', 'targetId': STAFF_A, 'outcome': 'SUCCESS', 'reasonCode': None, 'details': None}],
                                          'page': 1, 'pageSize': 25, 'total': 1}),
    'AuditChainStatus': ('AuditChainStatus', {'status': 'INTACT', 'firstBrokenSequence': None, 'checkedAt': T0}),
    'DashboardSummary': ('DashboardSummary', {'generatedAt': T0, 'tiles': tiles}),
    'SettingsView': ('SettingsView', settings_view),
    'IntegrationStatus': ('IntegrationStatus', {'items': {'documentStorage': 'NOT_CONFIGURED', 'exportStorage': 'CONFIGURED', 'exportWorker': 'DISABLED', 'email': 'DISABLED',
                                                          'kycStaffEntitlement': 'NOT_INTEGRATED', 'supportIntake': 'NOT_INTEGRATED'}, 'checkedAt': T0}),
    'Error.feature_off': ('Error', err('FEATURE_UNAVAILABLE', 'This feature is not available.', {'feature': 'DOCUMENTS'})),
    'Error.manual_intake': ('Error', err('FEATURE_UNAVAILABLE', 'This feature is not available.', {'feature': 'SUPPORT_MANUAL_INTAKE', 'blockers': ['D35_INTAKE_NOT_APPROVED']})),
    'Error.storage': ('Error', err('FEATURE_UNAVAILABLE', 'Document storage is not configured.', {'feature': 'DOCUMENTS', 'blockers': ['DOCUMENT_STORAGE_UNAVAILABLE']})),
    'Error.grant_redeemed': ('Error', err('CONFLICT', 'This download grant was already redeemed.', {'blockers': ['GRANT_ALREADY_REDEEMED']})),
    'Error.source_permission': ('Error', err('ACTION_BLOCKED', 'You need the report source permission.', {'blockers': ['SOURCE_PERMISSION_REQUIRED']})),
    'Error.super_admin_checker': ('Error', err('INDEPENDENT_ACTOR_REQUIRED', 'A different active Super Admin must approve settings changes.', {'blockers': ['SUPER_ADMIN_CHECKER_REQUIRED']})),
    'Error.forbidden': ('Error', err('FORBIDDEN', 'You do not have permission for this action.', {'requiredPermission': 'documents.download.request'})),
}
out = {'_note': 'SYNTHETIC fixtures for frontend development. Not real data. Validated against ADMIN_A8_A9_OPENAPI.json ' + spec['info']['version'] + '.',
       'fixtures': {}}
bad = 0
for name, (schema, value) in F.items():
    sch = {'$ref': f'#/components/schemas/{schema}', 'components': spec['components']}
    errs = list(jsonschema.Draft202012Validator(sch).iter_errors(value))
    if errs:
        bad += 1
        print('INVALID', name, errs[0].message[:200], list(errs[0].absolute_path))
    out['fixtures'][name] = {'schema': schema, 'envelope': 'error' if schema == 'Error' else 'data', 'value': value}
with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
    json.dump(out, f, indent=1, ensure_ascii=False)
    f.write('\n')
print('fixtures', len(F), 'invalid', bad)
sys.exit(1 if bad else 0)
