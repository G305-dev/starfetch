#!/usr/bin/env python3
"""Generates docs/admin/ADMIN_A8_A9_OPENAPI.yaml and the IDENTICAL .json (one document, two encodings) for Phase A8
(documents, support, report / audit exports, dashboard) and Phase A9 (typed settings, integration status).

Every vocabulary (flags, routes, permissions, approval actions, states, limits, blockers, catalogue, tiles, settings
bounds and defaults, audit actions) is READ from src/modules/admin/a8a9/a8a9.constants.ts by regex — never retyped.
The A2 ApprovalRequest view is copied from the generated ADMIN_A6_A7_OPENAPI.json (same engine, same shape).
Route / permission / feature parity with the controllers: src/modules/admin/a8a9/admin-a8a9-openapi-parity.spec.ts.

    python3 docs/admin/tools/gen-a8a9-openapi.py docs/admin/ADMIN_A8_A9_OPENAPI.yaml [--version X]
"""
import copy, json, os, re, sys
import yaml

args = sys.argv[1:]
OUT = args[0]
VERSION = args[args.index('--version') + 1] if '--version' in args else '0.8.1-a8a9'
HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.join(HERE, '..', '..', '..')
C = open(os.path.join(ROOT, 'src', 'modules', 'admin', 'a8a9', 'a8a9.constants.ts'), encoding='utf-8').read()
GOV = open(os.path.join(ROOT, 'src', 'modules', 'admin', 'governance', 'governance.constants.ts'), encoding='utf-8').read()
A67 = json.load(open(os.path.join(ROOT, 'docs', 'admin', 'ADMIN_A6_A7_OPENAPI.json'), encoding='utf-8'))


def need(m, what):
    if not m:
        raise SystemExit('cannot read ' + what)
    return m


def lst(name):
    m = need(re.search(r'export const ' + name + r'(?::[^=]+)? = \[([^\]]*)\] as const;', C), name)
    return re.findall(r"'([^']*)'", m.group(1))


def block(name):
    return need(re.search(r'export const ' + name + r'[^=]*= \{\n(.*?)\n\}(?: as const)?;', C, re.S), name).group(1)


def str_map(name):
    out = dict(re.findall(r"^\s+([A-Za-z0-9_]+): '([^']*)',\s*$", block(name), re.M))
    if not out:
        raise SystemExit('empty ' + name)
    return out


def int_map(name):
    return {k: int(v.replace('_', '')) for k, v in re.findall(r'^\s+([a-zA-Z]+): ([0-9_]+),\s*$', block(name), re.M)}


def flag(name):
    return need(re.search(r'export const ' + name + r' = (true|false) as const', C), name).group(1) == 'true'


FLAGS = str_map('A8A9_FLAGS')
ENABLED_VALUE = need(re.search(r"export const A8A9_ENABLED_VALUE = '([^']+)'", C), 'enabled value').group(1)
ROUTES = re.findall(r"^\s+\['(GET|POST)', '([^']+)', '([^']+)', '([A-Z_]+)'\],$", need(re.search(r'export const A8A9_ROUTES = \[\n(.*?)\n\] as const;', C, re.S), 'routes').group(1), re.M)
ACTIONS = {k: {'maker': mk, 'checker': ck, 'targetType': tt, 'feature': ft} for k, mk, ck, tt, ft in re.findall(
    r"^\s+([A-Z_]+): \{ maker: '([^']+)', checker: '([^']+)', targetType: '([^']+)', feature: '([^']+)' \},$", block('A8A9_APPROVAL_ACTIONS'), re.M)}
if len(ACTIONS) != 5 or len(ROUTES) < 25:
    raise SystemExit('constants unreadable')
SA_CHECKED = lst('SUPER_ADMIN_CHECKED_ACTIONS')
PROPOSED = lst('A8A9_PROPOSED_PERMISSION_KEYS')
L = {n: lst(n) for n in ['DOCUMENT_FAMILIES', 'DOCUMENT_AVAILABILITY', 'ACCESS_GRANT_KINDS', 'ACCESS_GRANT_STATES', 'SUPPORT_TICKET_STATUSES',
                         'SUPPORT_RESPONSE_STATUSES', 'SUPPORT_ESCALATION_LEVELS', 'SUPPORT_EVENT_ACTIONS', 'EXPORT_KINDS', 'EXPORT_JOB_STATUSES',
                         'EXPORT_FAILURE_CODES', 'AUDIT_EXPORT_COLUMNS', 'TILE_STATUSES', 'TILE_REASONS', 'SETTINGS_SECTIONS',
                         'INTEGRATION_STATUS_VALUES', 'INTEGRATIONS']}
PREFIX = dict(re.findall(r"([A-Z_]+): '([a-z]+)'", need(re.search(r'export const DOCUMENT_ID_PREFIXES = \{ (.*?) \} as const;', C), 'prefixes').group(1)))
CATALOGUE = {k: {'sourcePermission': sp, 'columns': re.findall(r"'([^']*)'", cols), 'maxRows': int(mr)} for k, sp, cols, mr in re.findall(
    r"^\s+([A-Z_]+): \{ sourcePermission: '([^']+)', columns: \[([^\]]*)\], maxRows: (\d+) \},$", block('REPORT_CATALOGUE'), re.M)}
TILES = re.findall(r"^\s+\['([a-zA-Z0-9]+)', '([^']+)', '([A-Z_]+)'\],$", need(re.search(r'export const DASHBOARD_TILES = \[\n(.*?)\n\] as const;', C, re.S), 'tiles').group(1), re.M)
LIM = int_map('A8A9_LIMITS')
BOUNDS = {k: (int(a), int(b)) for k, a, b in re.findall(r'^\s+([a-zA-Z]+): \[(\d+), (\d+)\] as const,$', block('SETTINGS_BOUNDS'), re.M)}


def obj_lit(name):
    body = need(re.search(r'export const ' + name + r' = \{ (.*?) \} as const;', C), name).group(1)
    out = {}
    for k, v in re.findall(r'([a-zA-Z]+): ([a-z0-9]+)', body):
        out[k] = True if v == 'true' else False if v == 'false' else int(v)
    return out


DEF_GENERAL = obj_lit('DEFAULT_GENERAL_SETTINGS')
DEF_SECURITY = obj_lit('DEFAULT_SECURITY_SETTINGS')
FLOORS = obj_lit('SECURITY_FLOORS')
BLOCKERS = list(str_map('A8A9_BLOCKERS').values())
AUDIT = list(str_map('A8A9_AUDIT').values())
D35, D34, D45 = flag('D35_SUPPORT_INTAKE_APPROVED'), flag('D34_WATERMARK_APPROVED'), flag('D45_RETENTION_AND_SLA_APPROVED')
REASON_MIN = int(need(re.search(r'reasonMin: (\d+)', GOV), 'reasonMin').group(1))
REASON_MAX = int(need(re.search(r'reasonMax: (\d+)', GOV), 'reasonMax').group(1))

# ── primitives ──────────────────────────────────────────────────────────────────────────────────────────────────────
uuid = {'type': 'string', 'format': 'uuid'}
nuuid = {'type': ['string', 'null'], 'format': 'uuid'}
str_ = {'type': 'string'}
nstr = {'type': ['string', 'null']}
ts = {'type': 'string', 'format': 'date-time', 'description': 'UTC ISO-8601 (Z). Display in WAT (UTC+01:00).'}
nts = {'type': ['string', 'null'], 'format': 'date-time'}
date = {'type': 'string', 'pattern': r'^\d{4}-\d{2}-\d{2}$', 'description': 'UTC calendar date YYYY-MM-DD'}
nonneg = {'type': 'integer', 'minimum': 0}
nnonneg = {'type': ['integer', 'null'], 'minimum': 0}
bool_ = {'type': 'boolean'}
hash64 = {'type': 'string', 'pattern': '^[0-9a-f]{64}$'}
nhash64 = {'type': ['string', 'null'], 'pattern': '^[0-9a-f]{64}$'}
count_str = {'type': ['string', 'null'], 'pattern': r'^(0|[1-9][0-9]*)$', 'description': 'Exact count as a decimal string; null unless status = AVAILABLE (never a stand-in zero).'}
etag = {'type': 'string', 'pattern': r'^"[0-9]+"$', 'description': 'Quoted version, e.g. "3". Send it back as If-Match.'}
version = {'type': 'integer', 'minimum': 0}
reason = {'type': 'string', 'minLength': REASON_MIN, 'maxLength': REASON_MAX, 'description': f'Trimmed; {REASON_MIN}–{REASON_MAX} characters.'}
enum = lambda *v: {'type': 'string', 'enum': list(v)}
nenum = lambda *v: {'type': ['string', 'null'], 'enum': list(v) + [None]}
ref = lambda n: {'$ref': f'#/components/schemas/{n}'}
nref = lambda n: {'oneOf': [ref(n), {'type': 'null'}]}
arr = lambda items, **kw: {'type': 'array', 'items': items, **kw}
DOC_ID = {'type': 'string', 'pattern': '^(' + '|'.join(PREFIX.values()) + r')_[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$',
          'description': 'Opaque document id: ' + ', '.join(f'{v}_<uuid> = {k}' for k, v in PREFIX.items()) + '.'}


def obj(props, required=None, extra=None):
    o = {'type': 'object', 'additionalProperties': False, 'properties': props, 'required': list(props.keys()) if required is None else required}
    if extra:
        o.update(extra)
    return o


def merge(item, part):
    return obj({**item['properties'], **part['properties']}, required=list(dict.fromkeys(item['required'] + part['required'])))


def page_of(item, total=True, desc=''):
    props = {'items': arr(ref(item)), 'page': {'type': 'integer', 'minimum': 1}, 'pageSize': {'type': 'integer', 'minimum': 1, 'maximum': LIM['pageSizeMax']}}
    props.update({'total': nonneg} if total else {'hasMore': bool_})
    d = 'Offset paging, deterministic order.' + ('' if total else ' PII list: NO total (A0 §8) — use hasMore.')
    return obj(props, extra={'description': (d + ' ' + desc).strip()})


GOV_FLAG = 'ADMIN_STAFF_GOVERNANCE_ENABLED'
FEATURES = {
    'DOCUMENTS': [FLAGS['DOCUMENTS'], GOV_FLAG],
    'DOCUMENT_DOWNLOADS': [FLAGS['DOCUMENT_DOWNLOADS'], FLAGS['DOCUMENTS'], GOV_FLAG],
    'SUPPORT': [FLAGS['SUPPORT'], GOV_FLAG],
    'SUPPORT_MANUAL_INTAKE': [FLAGS['SUPPORT_MANUAL_INTAKE'], FLAGS['SUPPORT'], GOV_FLAG, 'code: D35_SUPPORT_INTAKE_APPROVED (false)'],
    'REPORTS': [FLAGS['REPORTS'], GOV_FLAG],
    'AUDIT_LOGS': [FLAGS['AUDIT_LOGS'], GOV_FLAG],
    'DASHBOARD': [FLAGS['DASHBOARD'], GOV_FLAG],
    'SETTINGS': [FLAGS['SETTINGS'], GOV_FLAG],
}

# ── schemas ─────────────────────────────────────────────────────────────────────────────────────────────────────────
STEP_OPS = [f'governance.request.{a}' for a in ACTIONS]
step = obj({'operation': enum(*STEP_OPS), 'targetType': enum(*sorted({a['targetType'] for a in ACTIONS.values()})),
            'targetId': {'type': 'string', 'minLength': 1, 'maxLength': 80}, 'targetVersion': {'type': 'integer', 'minimum': 0}},
           extra={'description': 'Exact binding for POST /admin/governance/step-up (add payloadHash = SHA-256 of the exact body bytes).'})
action = obj({'state': enum('AVAILABLE', 'DENIED', 'BLOCKED', 'PENDING_APPROVAL', 'UNAVAILABLE'), 'requiredPermission': nstr, 'checkerPermission': nstr,
              'approvalRequestId': nuuid, 'stepUp': nref('A8A9StepUpBinding'), 'blockers': arr(ref('A8A9Blocker'))},
             extra={'description': 'Drive buttons from `state`, never from role names. DENIED = requiredPermission missing; BLOCKED = blockers apply; '
                                   'PENDING_APPROVAL = an open request exists (approvalRequestId); UNAVAILABLE = not applicable in the current state.'})
doc_item = obj({
    'id': DOC_ID, 'family': enum(*L['DOCUMENT_FAMILIES']), 'subjectKind': enum('INDIVIDUAL', 'CORPORATE'),
    'subjectId': {**uuid, 'description': 'Investor user id (INDIVIDUAL_KYC / VERIFICATION) or corporate application id (CORPORATE_KYC).'},
    'documentType': nstr, 'contentType': nstr, 'sizeBytes': nnonneg, 'availability': enum(*L['DOCUMENT_AVAILABILITY']),
    'reviewStatus': nstr, 'uploadedAt': ts, 'version': version, 'etag': etag})
grant_item = obj({'grantId': uuid, 'kind': enum(*L['ACCESS_GRANT_KINDS']), 'state': enum(*L['ACCESS_GRANT_STATES']), 'staffId': uuid, 'approvalRequestId': nuuid,
                  'issuedAt': ts, 'expiresAt': ts, 'redeemedAt': nts, 'urlExpiresAt': nts},
                 extra={'description': 'URL_ISSUED means a ≤ 60 s signed URL was handed out — NOT that the object was retrieved. The URL itself is never stored or logged.'})
doc_detail = merge(doc_item, obj({
    'sourceEntitlement': enum('GRANTED'),
    'myDownloadGrants': arr(ref('DocumentAccessGrant'), maxItems=20, description='Your own unexpired DOWNLOAD grants (redeem each at most once).'),
    'watermark': enum('NOT_APPLIED'), 'retention': enum('NOT_CONFIGURED'),
    'availableActions': obj({'view': ref('A8A9AvailableAction'), 'requestDownload': ref('A8A9AvailableAction')})}))
signed = obj({'grantId': uuid, 'url': {'type': 'string', 'format': 'uri', 'description': 'Short-lived signed object-store URL. Open it immediately; never store, log or forward it.'},
              'expiresAt': ts, 'expiresInSeconds': {'type': 'integer', 'minimum': 1, 'maximum': LIM['signedUrlSecondsMax']},
              'disposition': enum('inline', 'attachment'), 'watermark': enum('NOT_APPLIED')})
msg = obj({'id': uuid, 'authorKind': enum('INVESTOR', 'STAFF'), 'authorStaffId': nuuid, 'body': str_, 'createdAt': ts})
tevent = obj({'id': uuid, 'action': enum(*L['SUPPORT_EVENT_ACTIONS']), 'actorStaffId': uuid, 'fromValue': nstr, 'toValue': nstr, 'reason': nstr, 'createdAt': ts})
ticket_item = obj({
    'id': uuid, 'reference': {'type': 'string', 'pattern': '^SUP-[0-9A-Z]{8}$'}, 'status': enum(*L['SUPPORT_TICKET_STATUSES']),
    'category': {'type': 'null', 'description': 'D-45: no approved category list — always null (UNCATEGORISED).'},
    'slaStatus': enum('UNKNOWN'), 'subject': str_, 'investorUserId': uuid, 'assigneeStaffId': nuuid,
    'escalationLevel': nenum(*L['SUPPORT_ESCALATION_LEVELS']), 'createdAt': ts, 'updatedAt': ts, 'lastMessageAt': ts, 'version': version, 'etag': etag})
ticket_detail = merge(ticket_item, obj({
    'messages': arr(ref('SupportMessage'), maxItems=200, description='Investor-visible conversation, oldest first (max 200). Internal notes are NEVER here.'),
    'events': arr(ref('SupportTicketEvent'), maxItems=200),
    'availableActions': obj({'respond': ref('A8A9AvailableAction'), 'assign': ref('A8A9AvailableAction'), 'escalate': ref('A8A9AvailableAction'),
                             'addInternalNote': ref('A8A9AvailableAction'), 'readInternalNotes': ref('A8A9AvailableAction')})}))
note = obj({'id': uuid, 'ticketId': uuid, 'authorStaffId': uuid, 'body': str_, 'createdAt': ts}, extra={'description': 'Staff-only. Separate table and serializer; never shown to investors.'})
cat_item = obj({'reportKey': enum(*CATALOGUE.keys()), 'columns': arr(str_), 'maxRows': {'type': 'integer', 'minimum': 1}, 'sourcePermission': str_,
                'available': {**bool_, 'description': 'You hold the source permission (required in addition to reports.export.request).'},
                'parameters': obj({'from': {**date, 'description': 'Optional inclusive lower bound (createdAt / day).'}, 'to': {**date, 'description': 'Optional exclusive upper bound.'}}, required=[])})
job = obj({
    'id': uuid, 'kind': enum(*L['EXPORT_KINDS']), 'reportKey': nenum(*CATALOGUE.keys()), 'parameters': {'type': 'object', 'additionalProperties': True},
    'status': enum(*L['EXPORT_JOB_STATUSES']), 'requestedByStaffId': uuid, 'approvalRequestId': uuid, 'approvedByStaffId': uuid,
    'attempts': nonneg, 'rowCount': nnonneg, 'byteCount': nnonneg, 'contentSha256': nhash64, 'failureCode': nenum(*L['EXPORT_FAILURE_CODES']),
    'createdAt': ts, 'completedAt': nts, 'expiresAt': nts, 'retrievalsRemaining': nonneg,
    'availableActions': obj({'retrieve': ref('A8A9AvailableAction')})},
    extra={'description': 'Created by the approving transaction (QUEUED). The operator-run worker (no scheduler) moves it to READY / FAILED. Before approval the export is visible only as an A2 approval request.'})
export_params = obj({'from': date, 'to': date}, required=[], extra={'description': f'Optional window (UTC dates, to exclusive, at most {LIM["exportRangeDaysMax"]} days, not in the future).'})
audit_params = obj({'from': date, 'to': date, 'action': {'type': 'string', 'maxLength': 80}, 'actorStaffId': uuid}, required=['from', 'to'],
                   extra={'description': 'Required window (UTC dates, to exclusive, at most settings.general.auditExportMaxRangeDays ≤ 31 days).'})
audit_event = obj({'sequence': {'type': 'string', 'pattern': '^[0-9]+$'}, 'occurredAt': ts, 'actorKind': str_, 'actorStaffId': nuuid, 'action': str_,
                   'targetType': nstr, 'targetId': nstr, 'outcome': enum('SUCCESS', 'DENIED', 'FAILED'), 'reasonCode': nstr,
                   'details': {'type': ['object', 'null'], 'additionalProperties': True, 'description': 'Allow-listed, already redacted.'}})
tile = obj({'key': enum(*[t[0] for t in TILES]), 'status': enum(*L['TILE_STATUSES']), 'value': count_str, 'unit': enum('COUNT'),
            'currency': {'type': 'null', 'description': 'Counts only; no monetary tile is released (A6 / WHT / opening state stay out of the dashboard).'},
            'asOf': nts, 'reason': nenum(*L['TILE_REASONS'])})
gen_settings = obj({'schemaVersion': enum(1) | {'type': 'integer', 'enum': [1]},
                    **{k: {'type': 'integer', 'minimum': BOUNDS[k][0], 'maximum': BOUNDS[k][1]} for k in ['downloadWindowMinutes', 'exportRetentionHours', 'auditExportMaxRangeDays']}})
sec_settings = obj({'schemaVersion': {'type': 'integer', 'enum': [1]},
                    **{k: {'type': 'integer', 'minimum': BOUNDS[k][0], 'maximum': BOUNDS[k][1]} for k in ['idleTimeoutMinutes', 'absoluteTimeoutHours']}},
                   extra={'description': 'Can only TIGHTEN the code floors (idle ≤ 15 min, absolute ≤ 8 h). Effective = min(floor, setting) at session creation and idle slide.'})
section = lambda s: obj({'versionNo': version, 'etag': etag, 'settings': ref(s), 'approvalRequestId': nuuid, 'updatedAt': nts, 'pendingApprovalRequestId': nuuid})
schemas = {
    'Error': json.loads(json.dumps(A67['components']['schemas']['Error']).replace('A7Blocker', 'A8A9Blocker').replace('NOTIFICATIONS | CAMPAIGNS | FINANCIAL_LEDGER | PRODUCTS_INVESTMENTS (or an A2/A3 feature)', ' | '.join(FEATURES))),
    'Meta': A67['components']['schemas']['Meta'],
    'A8A9Blocker': {'type': 'string', 'enum': BLOCKERS},
    'A8A9AvailableAction': action,
    'A8A9StepUpBinding': step,
    'A8A9ApprovalDetails': {'oneOf': [
        obj({'action': enum(*ACTIONS.keys())}),
        obj({'action': enum('DOCUMENT_DOWNLOAD'), 'review': ref('DocumentDownloadApprovalReview')}),
        obj({'action': enum('REPORT_EXPORT'), 'review': ref('ReportExportApprovalReview')}),
        obj({'action': enum('AUDIT_EXPORT'), 'review': ref('AuditExportApprovalReview')}),
        obj({'action': enum('SETTINGS_GENERAL_CHANGE'), 'review': ref('GeneralSettingsApprovalReview')}),
        obj({'action': enum('SETTINGS_SECURITY_CHANGE'), 'review': ref('SecuritySettingsApprovalReview')}),
    ], 'description': 'Action-only for lists and mutation responses, and when safe review is unavailable. On the authorized individual GET, review is an action-specific allow-listed projection. No review = no approval action.'},
    'DocumentDownloadApprovalReview': obj({'requestId': uuid, 'document': ref('DocumentListItem'),
                                           'metadataBasis': enum('CURRENT_ENTITLED_METADATA')},
        extra={'description': 'The stored document identity and live metadata, only after the viewer has documents.read and source entitlement; no signed URLs, object coordinates, content or hashes.'}),
    'ReportExportApprovalReview': obj({'exportId': uuid, 'reportKey': enum(*CATALOGUE.keys()), 'parameters': export_params}),
    'AuditExportApprovalReview': obj({'exportId': uuid, 'parameters': audit_params}),
    'SettingsCheckerEligibility': obj({'hasActiveSuperAdminAssignment': bool_, 'hasRequiredApprovalPermission': bool_},
        extra={'description': 'Server-computed for the current viewer, not the maker. Both true are necessary, not sufficient: the A2 viewer.canApprove, independence, session, version and step-up checks still apply.'}),
    'GeneralSettingsApprovalReview': obj({'section': enum('general'), 'baseVersionNo': version, 'baseSettings': ref('GeneralSettingsV1'),
        'currentVersionNo': version, 'currentSettings': ref('GeneralSettingsV1'), 'proposedSettings': ref('GeneralSettingsV1'),
        'versionMatches': bool_, 'checkerEligibility': ref('SettingsCheckerEligibility')}),
    'SecuritySettingsApprovalReview': obj({'section': enum('security'), 'baseVersionNo': version, 'baseSettings': ref('SecuritySettingsV1'),
        'currentVersionNo': version, 'currentSettings': ref('SecuritySettingsV1'), 'proposedSettings': ref('SecuritySettingsV1'),
        'versionMatches': bool_, 'checkerEligibility': ref('SettingsCheckerEligibility')}),
    # The A2 view, with the A8/A9 action vocabulary (the A6/A7 copy carries the A7 action enum).
    'ApprovalRequest': (lambda r: (r['properties'].__setitem__('action', {'type': 'string', 'enum': list(ACTIONS.keys())}), r.__setitem__('description', (
        'The A2 Approval Center view (ADMIN_A2_GOVERNANCE_OPENAPI.yaml#/components/schemas/ApprovalRequest), unchanged transport, with `action` '
        'narrowed to the A8/A9 actions. Lists and mutation responses carry action-only details; use GET /admin/approvals/{id} '
        'for authoritative review. A missing review always disables approval. No raw stored payload is echoed.')), r)[2])(
        json.loads(json.dumps(A67['components']['schemas']['ApprovalRequest']).replace('A7ApprovalDetails', 'A8A9ApprovalDetails'))),
    'DocumentListItem': doc_item, 'DocumentPage': page_of('DocumentListItem', total=False), 'DocumentDetail': doc_detail,
    'DocumentAccessGrant': grant_item, 'DocumentAccessHistoryPage': page_of('DocumentAccessGrant', total=False), 'SignedDocumentUrl': signed,
    'DownloadRequestBody': obj({'requestId': {**uuid, 'description': 'Client-generated UUID v4 (the step-up targetId; targetVersion 0).'}, 'reason': reason}),
    'SupportTicketListItem': ticket_item, 'SupportTicketPage': page_of('SupportTicketListItem', total=False), 'SupportTicketDetail': ticket_detail,
    'SupportMessage': msg, 'SupportTicketEvent': tevent, 'SupportInternalNote': note, 'SupportInternalNotePage': page_of('SupportInternalNote'),
    'SupportResponseBody': obj({'body': {'type': 'string', 'minLength': 1, 'maxLength': LIM['supportBodyMax']}, 'status': enum(*L['SUPPORT_RESPONSE_STATUSES'])}, required=['body']),
    'SupportResponseResult': obj({'message': ref('SupportMessage'), 'ticket': ref('SupportTicketDetail'),
                                  'notification': enum('QUEUED', 'NOT_PRODUCED', 'TEMPLATE_NOT_APPROVED')}),
    'SupportAssignBody': obj({'assigneeStaffId': nuuid, 'reason': reason}),
    'SupportEscalateBody': obj({'level': enum(*L['SUPPORT_ESCALATION_LEVELS']), 'reason': reason}),
    'SupportNoteBody': obj({'body': {'type': 'string', 'minLength': 1, 'maxLength': LIM['supportNoteMax']}}),
    'ReportCatalogue': obj({'items': arr(ref('ReportCatalogueItem')), 'rangeDaysMax': {'type': 'integer'}, 'retentionHours': {'type': 'integer'},
                            'retrievalsMax': {'type': 'integer'}, 'formulaInjection': enum('ESCAPED')}),
    'ReportCatalogueItem': cat_item,
    'ReportExportBody': obj({'exportId': {**uuid, 'description': 'Client-generated UUID v4 (step-up targetId; targetVersion 0).'}, 'reportKey': enum(*CATALOGUE.keys()),
                             'parameters': ref('ReportExportParameters'), 'reason': reason}),
    'ReportExportParameters': export_params,
    'AuditExportBody': obj({'exportId': uuid, 'parameters': ref('AuditExportParameters'), 'reason': reason}),
    'AuditExportParameters': audit_params,
    'ExportJob': job,
    'AuditEvent': audit_event, 'AuditEventPage': page_of('AuditEvent'),
    'AuditChainStatus': obj({'status': enum('INTACT', 'BROKEN'), 'firstBrokenSequence': {'type': ['string', 'null'], 'pattern': '^[0-9]+$'}, 'checkedAt': ts}),
    'DashboardSummary': obj({'generatedAt': ts, 'tiles': arr(ref('DashboardTile'), minItems=len(TILES), maxItems=len(TILES))}),
    'DashboardTile': tile,
    'GeneralSettingsV1': gen_settings, 'SecuritySettingsV1': sec_settings,
    'SettingsView': obj({'general': section('GeneralSettingsV1'), 'security': section('SecuritySettingsV1'),
                         'floors': obj({k: ({'type': 'boolean'} if isinstance(v, bool) else {'type': 'integer'}) for k, v in FLOORS.items()}),
                         'availableActions': obj({'changeGeneral': ref('A8A9AvailableAction'), 'changeSecurity': ref('A8A9AvailableAction')})}),
    'IntegrationStatus': obj({'items': obj({k: enum(*L['INTEGRATION_STATUS_VALUES']) for k in L['INTEGRATIONS']}), 'checkedAt': ts},
                             extra={'description': 'Coarse values only: no hosts, buckets, keys, versions or error text.'}),
    'SettingsChangeBody': {'oneOf': [obj({'section': enum('general'), 'settings': ref('GeneralSettingsV1'), 'reason': reason}),
                                     obj({'section': enum('security'), 'settings': ref('SecuritySettingsV1'), 'reason': reason})],
                           'description': 'The COMPLETE typed section (no partial patch, no free keys). Identical to the current version → 422 ACTION_BLOCKED SETTINGS_UNCHANGED.'},
}
schemas['GeneralSettingsV1']['properties']['schemaVersion'] = {'type': 'integer', 'enum': [1]}
schemas['A8A9ApprovalDetail'] = copy.deepcopy(schemas['ApprovalRequest'])
schemas['A8A9ApprovalDetail']['properties']['history'] = arr(obj({'occurredAt': ts, 'action': str_, 'actorKind': str_, 'actorStaffId': nuuid, 'outcome': str_, 'reasonCode': nstr}), maxItems=50)
schemas['A8A9ApprovalDetail']['required'] = list(schemas['A8A9ApprovalDetail']['properties'].keys())
for optional in ('authorization', 'idempotentReplay', 'authorizationMode', 'authorizationPolicy'):
    schemas['A8A9ApprovalDetail']['required'].remove(optional)
schemas['A8A9ApprovalDetail']['description'] = 'Existing A2 single-request GET for the five A8/A9 actions. Do not use a list row, maker response, browser state or a job GET to decide.'


# ── parameters / responses ──────────────────────────────────────────────────────────────────────────────────────────
params = copy.deepcopy({k: A67['components']['parameters'][k] for k in ['IdempotencyKey', 'IfMatch', 'StepUp', 'CsrfToken']})
params['Page'] = {'name': 'page', 'in': 'query', 'required': False, 'schema': {'type': 'integer', 'minimum': 1, 'maximum': 10000, 'default': 1}}
params['PageSize'] = {'name': 'pageSize', 'in': 'query', 'required': False, 'schema': {'type': 'integer', 'minimum': 1, 'maximum': LIM['pageSizeMax'], 'default': LIM['pageSizeDefault']}}
H = {k: {'$ref': f'#/components/parameters/{v}'} for k, v in {'idem': 'IdempotencyKey', 'ifm': 'IfMatch', 'stepup': 'StepUp', 'csrf': 'CsrfToken', 'page': 'Page', 'pageSize': 'PageSize'}.items()}
err_desc = {
    400: 'VALIDATION_FAILED (unknown / repeated query parameter, bad body) or IDEMPOTENCY_KEY_REQUIRED.',
    401: 'UNAUTHENTICATED — no valid staff session / BFF signature.',
    403: 'FORBIDDEN (context.requiredPermission) or SELF_APPROVAL_FORBIDDEN / AFFECTED_PARTY_FORBIDDEN at decision time.',
    404: 'RESOURCE_NOT_FOUND — unknown id, OR a document / ticket / export you are not entitled to (existence is never revealed).',
    409: 'RESOURCE_VERSION_STALE (context.currentVersion), APPROVAL_ALREADY_PENDING (context.approvalRequestId) or CONFLICT (grant already redeemed / expired).',
    422: 'ACTION_BLOCKED (context.blockers: A8A9Blocker[]) or IDEMPOTENCY_KEY_REUSED.',
    428: 'PRECONDITION_REQUIRED — If-Match missing.',
    503: 'FEATURE_UNAVAILABLE (context.feature, context.blockers?) — the gate is off, or storage / entitlement / worker prerequisites are missing. Fail-closed.'}
responses = {f'E{c}': {'description': d, 'content': {'application/json': {'schema': ref('Error')}}} for c, d in err_desc.items()}
pathp = lambda n, schema=None: {'name': n, 'in': 'path', 'required': True, 'schema': schema or uuid}
qp = lambda n, schema, d=None: {'name': n, 'in': 'query', 'required': False, 'schema': schema, **({'description': d} if d else {})}
E = lambda *codes: {str(c): {'$ref': f'#/components/responses/E{c}'} for c in codes}
SEC = [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}]
GUARD = lambda f: ['AdminServiceAuthGuard', 'StaffCredentialGuard', 'AdminCsrfGuard', 'A8A9FeatureGuard(' + f + ')', 'AdminAuthorizationGuard']
TAGS = ['Documents', 'Support', 'Reports & exports', 'Audit logs', 'Dashboard', 'Settings']
matrix_rows = []
ROUTE_INDEX = {(m, '/admin/' + re.sub(r':([a-zA-Z]+)', r'{\1}', p)): (perm, f) for m, p, perm, f in ROUTES}


def ok(schema_ref, desc='OK', status='200'):
    return {status: {'description': desc, 'content': {'application/json': {'schema': {
        'type': 'object', 'required': ['data', 'meta'], 'additionalProperties': False, 'properties': {'data': ref(schema_ref), 'meta': ref('Meta')}}}}}}


def op(method, path, tag, oid, summary, desc, params_, responses_, request=None, approval=None, if_match=None, idem=False, step_up=None):
    perm, feature = ROUTE_INDEX[(method.upper(), path)]
    status = next(s for s in responses_ if s.startswith('2'))
    o = {'tags': [tag], 'summary': summary, 'operationId': oid, 'description': f'Route permission `{perm}`. ' + desc, 'security': SEC,
         'x-starfetch-permission': perm, 'x-starfetch-feature': feature, 'x-starfetch-flags': FEATURES[feature], 'parameters': list(params_), 'responses': responses_}
    if request:
        o['requestBody'] = {'required': True, 'content': {'application/json': {'schema': ref(request)}}}
    if approval:
        o['x-starfetch-approval-actions'] = approval
    if step_up:
        o['x-starfetch-step-up'] = step_up
    matrix_rows.append({'method': method.upper(), 'path': path, 'operationId': oid, 'successStatus': int(status), 'permission': perm, 'feature': feature,
                        'flags': FEATURES[feature], 'guards': GUARD(feature), 'csrf': any(p.get('$ref', '').endswith('CsrfToken') for p in params_),
                        'idempotencyKey': idem, 'ifMatch': if_match, 'stepUp': step_up, 'approvalActions': approval or []})
    return o


def get(path, tag, oid, summary, data, params_=(), extra='', errors=(400, 401, 403, 404, 503)):
    return op('get', path, tag, oid, summary, 'Read-only, Cache-Control: no-store.' + extra, params_, {**ok(data), **E(*errors)})


def maker(path, tag, oid, summary, acts, request, if_match, target_desc, extra='', params_=()):
    a = ACTIONS[acts[0]]
    desc = (f'Maker REQUEST — returns **202** with the A2 ApprovalRequest; nothing happens until an independent checker approves in the A2 Approval '
            f'Center (POST /admin/approvals/{{id}}/approve). The engine requires the maker permission `{a["maker"]}`' +
            (' (security section: `settings.security.manage`)' if 'SETTINGS_SECURITY_CHANGE' in acts else '') +
            f' (403, context.requiredPermission) and a checker holding `{a["checker"]}`' +
            (' who is a DIFFERENT ACTIVE Super Admin' if acts[0] in SA_CHECKED else '') +
            f'. Step-up: operation `governance.request.<ACTION>`, targetType `{a["targetType"]}`, {target_desc}, payloadHash = SHA-256 of the exact body '
            'bytes. Same maker + Idempotency-Key + body → the original request (202); different body → 422 IDEMPOTENCY_KEY_REUSED. ' + extra)
    return op('post', path, tag, oid, summary, desc, list(params_) + [H['csrf'], H['idem'], H['ifm'], H['stepup']],
              {**ok('ApprovalRequest', 'Accepted — PENDING approval request created (or idempotent replay)', '202'), **E(400, 401, 403, 404, 409, 422, 428, 503)},
              request, approval=acts, if_match=if_match, idem=True, step_up={'operation': [f'governance.request.{x}' for x in acts], 'targetType': a['targetType']})


DOC = pathp('documentId', DOC_ID)
TID, EID, GID = pathp('ticketId'), pathp('exportId'), pathp('grantId')
CSV_OK = {'200': {'description': 'The CSV file (text/csv; charset=utf-8, Content-Disposition: attachment, no-store). Cells starting with = + - @ TAB CR are prefixed with an apostrophe.',
                  'headers': {'X-SF-Content-SHA256': {'schema': hash64}, 'X-SF-Retrievals-Remaining': {'schema': nonneg}},
                  'content': {'text/csv': {'schema': {'type': 'string'}}}}}
EXPORT_ID_DESC = 'targetId = body.exportId (client UUID), targetVersion 0 (If-Match "0")'
paths = {
    '/admin/documents': {'get': get('/admin/documents', 'Documents', 'listDocuments', 'Document register (entitled documents only)', 'DocumentPage',
        [H['page'], H['pageSize'], qp('family', enum(*L['DOCUMENT_FAMILIES'])), qp('availability', enum(*L['DOCUMENT_AVAILABILITY'])), qp('subjectId', uuid)],
        ' Lists only documents for which the SOURCE KYC entitlement (individual / verification / corporate review authorizer) grants access — the '
        'production binding is DenyAll, so production lists are EMPTY until the staff-KYC integration lands. No file names, storage keys or hashes.')},
    '/admin/documents/{documentId}': {'get': get('/admin/documents/{documentId}', 'Documents', 'getDocument', 'Document metadata + available actions', 'DocumentDetail', [DOC],
        ' 404 when unknown OR not entitled.')},
    '/admin/documents/{documentId}/view': {'post': op('post', '/admin/documents/{documentId}/view', 'Documents', 'viewDocument', 'Issue a ≤ 60 s INLINE signed URL',
        'Re-checks permission + source entitlement + availability, records a VIEW grant (audit DOCUMENT_VIEW_GRANTED) and returns a signed URL '
        f'(disposition inline, at most {LIM["signedUrlSecondsMax"]} s). No watermark (D-34). 503 DOCUMENT_STORAGE_UNAVAILABLE when storage is not configured.',
        [DOC, H['csrf']], {**ok('SignedDocumentUrl'), **E(401, 403, 404, 422, 503)})},
    '/admin/documents/{documentId}/access-history': {'get': get('/admin/documents/{documentId}/access-history', 'Documents', 'getDocumentAccessHistory',
        'Who was issued view / download URLs', 'DocumentAccessHistoryPage', [DOC, H['page'], H['pageSize']], ' Newest first.')},
    '/admin/documents/{documentId}/download-requests': {'post': maker('/admin/documents/{documentId}/download-requests', 'Documents', 'requestDocumentDownload',
        'Request a download (maker-checker)', ['DOCUMENT_DOWNLOAD'], 'DownloadRequestBody', 0, 'targetId = body.requestId (client UUID), targetVersion 0 (If-Match "0")',
        'On approval a DOWNLOAD grant is created for the MAKER only, redeemable once within settings.general.downloadWindowMinutes (≤ 15, DB-enforced). '
        'Entitlement and availability are re-checked at request, at approval and at redemption.', [DOC])},
    '/admin/documents/{documentId}/download-grants/{grantId}/redeem': {'post': op('post', '/admin/documents/{documentId}/download-grants/{grantId}/redeem', 'Documents',
        'redeemDocumentDownload', 'Redeem an approved download grant → ≤ 60 s ATTACHMENT URL',
        'Grantee only; once; before expiry (the database refuses an expired or second redemption). Re-checks permission + entitlement + availability. '
        'Issuance is NOT proof of retrieval. Audit DOCUMENT_DOWNLOAD_URL_ISSUED.',
        [DOC, GID, H['csrf']], {**ok('SignedDocumentUrl'), **E(401, 403, 404, 409, 422, 503)})},
    '/admin/support/tickets': {'get': get('/admin/support/tickets', 'Support', 'listSupportTickets', 'Support tickets', 'SupportTicketPage',
        [H['page'], H['pageSize'], qp('status', enum(*L['SUPPORT_TICKET_STATUSES'])), qp('assignee', {'type': 'string', 'pattern': r'^(me|unassigned|[0-9a-f-]{36})$'})],
        ' Newest activity first. Tickets exist only through an approved intake channel (D-35 unresolved → none in production).')},
    '/admin/support/tickets/{ticketId}': {'get': get('/admin/support/tickets/{ticketId}', 'Support', 'getSupportTicket', 'Ticket + conversation (no internal notes)', 'SupportTicketDetail', [TID])},
    '/admin/support/tickets/{ticketId}/responses': {'post': op('post', '/admin/support/tickets/{ticketId}/responses', 'Support', 'respondToSupportTicket',
        'Reply to the investor', 'Appends a STAFF message and, IN THE SAME TRANSACTION, the A7 outbox event SUPPORT_REPLY (deduplicated per message; only when '
        'NOTIFICATION_EVENTS_ENABLED and an approved template exist — otherwise `notification` says why). Optional status AWAITING_INVESTOR | RESOLVED. No refunds or money.',
        [TID, H['csrf'], H['idem'], H['ifm']], {**ok('SupportResponseResult', 'Created', '201'), **E(400, 401, 403, 404, 409, 422, 428, 503)}, 'SupportResponseBody',
        if_match='ticket version', idem=True)},
    '/admin/support/tickets/{ticketId}/assign': {'post': op('post', '/admin/support/tickets/{ticketId}/assign', 'Support', 'assignSupportTicket', 'Assign / unassign',
        'assigneeStaffId must be an ACTIVE staff member holding support.read (null = unassign).', [TID, H['csrf'], H['idem'], H['ifm']],
        {**ok('SupportTicketDetail'), **E(400, 401, 403, 404, 409, 422, 428, 503)}, 'SupportAssignBody', if_match='ticket version', idem=True)},
    '/admin/support/tickets/{ticketId}/escalate': {'post': op('post', '/admin/support/tickets/{ticketId}/escalate', 'Support', 'escalateSupportTicket', 'Escalate',
        'Moves the ticket to ESCALATED at the given level (never down).', [TID, H['csrf'], H['idem'], H['ifm']],
        {**ok('SupportTicketDetail'), **E(400, 401, 403, 404, 409, 422, 428, 503)}, 'SupportEscalateBody', if_match='ticket version', idem=True)},
    '/admin/support/tickets/{ticketId}/internal-notes': {
        'get': get('/admin/support/tickets/{ticketId}/internal-notes', 'Support', 'listSupportInternalNotes', 'Internal notes (staff only)', 'SupportInternalNotePage',
                   [TID, H['page'], H['pageSize']]),
        'post': op('post', '/admin/support/tickets/{ticketId}/internal-notes', 'Support', 'addSupportInternalNote', 'Add an internal note',
                   '`support.internal-notes.write` is a NEW catalogued key (source a8a9-proposed) in NO role baseline — it must be granted through an approved '
                   'role-definition change before anyone can write notes.', [TID, H['csrf'], H['idem']],
                   {**ok('SupportInternalNote', 'Created', '201'), **E(400, 401, 403, 404, 422, 503)}, 'SupportNoteBody', idem=True)},
    '/admin/support/manual-intake': {'post': op('post', '/admin/support/manual-intake', 'Support', 'manualSupportIntake', 'D-35 manual intake (BLOCKED)',
        'Always 503 FEATURE_UNAVAILABLE {feature: SUPPORT_MANUAL_INTAKE, blockers: [D35_INTAKE_NOT_APPROVED]} until D-35 is decided and a code release flips '
        'D35_SUPPORT_INTAKE_APPROVED. Design reserved; do not build UI against it.', [H['csrf']], {'201': {'description': 'Reserved (never returned in this release).'}, **E(401, 403, 503)})},
    '/admin/reports/catalogue': {'get': get('/admin/reports/catalogue', 'Reports & exports', 'getReportCatalogue', 'Allow-listed report catalogue', 'ReportCatalogue', (),
        ' No A6 finance report is duplicated here (trial balance, balances, obligations stay in A6).')},
    '/admin/reports/exports': {'post': maker('/admin/reports/exports', 'Reports & exports', 'requestReportExport', 'Request a report export (maker-checker)', ['REPORT_EXPORT'],
        'ReportExportBody', 0, EXPORT_ID_DESC, 'The maker must ALSO hold the report sourcePermission (422 SOURCE_PERMISSION_REQUIRED). Approval creates a QUEUED job.')},
    '/admin/reports/exports/{exportId}': {'get': get('/admin/reports/exports/{exportId}', 'Reports & exports', 'getReportExport', 'Export job status', 'ExportJob', [EID],
        ' Visible to holders of reports.read AND the report sourcePermission.')},
    '/admin/reports/exports/{exportId}/retrievals': {'post': op('post', '/admin/reports/exports/{exportId}/retrievals', 'Reports & exports', 'retrieveReportExport',
        'Download the CSV (requester only)', f'READY, unexpired, at most {LIM["exportRetrievalsMax"]} retrievals, requester only; permissions re-checked. Each retrieval is recorded (EXPORT_RETRIEVED).',
        [EID, H['csrf']], {**CSV_OK, **E(401, 403, 404, 422, 503)})},
    '/admin/audit-logs': {'get': get('/admin/audit-logs', 'Audit logs', 'listAuditLogs', 'Hash-chained admin audit log (read-only)', 'AuditEventPage',
        [H['page'], H['pageSize'], qp('action', {'type': 'string', 'pattern': '^[A-Z][A-Z0-9_]{2,79}$'}), qp('actorStaffId', uuid), qp('targetType', {'type': 'string', 'maxLength': 60}),
         qp('targetId', {'type': 'string', 'maxLength': 80}), qp('outcome', enum('SUCCESS', 'DENIED', 'FAILED')), qp('from', ts), qp('to', ts)],
        ' Newest first. Never returns hashes, IP classes or request bodies.')},
    '/admin/audit-logs/verify': {'get': get('/admin/audit-logs/verify', 'Audit logs', 'verifyAuditChain', 'Verify the audit hash chain', 'AuditChainStatus')},
    '/admin/audit-logs/exports': {'post': maker('/admin/audit-logs/exports', 'Audit logs', 'requestAuditExport', 'Request an audit export (maker-checker)', ['AUDIT_EXPORT'],
        'AuditExportBody', 0, EXPORT_ID_DESC, 'Allow-listed columns only: ' + ', '.join(L['AUDIT_EXPORT_COLUMNS']) + '.')},
    '/admin/audit-logs/exports/{exportId}': {'get': get('/admin/audit-logs/exports/{exportId}', 'Audit logs', 'getAuditExport', 'Audit export status', 'ExportJob', [EID])},
    '/admin/audit-logs/exports/{exportId}/retrievals': {'post': op('post', '/admin/audit-logs/exports/{exportId}/retrievals', 'Audit logs', 'retrieveAuditExport',
        'Download the audit CSV (requester only)', 'Same rules as report retrieval.', [EID, H['csrf']], {**CSV_OK, **E(401, 403, 404, 422, 503)})},
    '/admin/dashboard/summary': {'get': get('/admin/dashboard/summary', 'Dashboard', 'getDashboardSummary', 'Dashboard tiles', 'DashboardSummary', (),
        ' Every tile is always present. status AVAILABLE → value is an exact count (a real "0" is a verified zero); UNAVAILABLE (reason FEATURE_OFF | '
        'PERMISSION_REQUIRED | NOT_RELEASED) or UNKNOWN (QUERY_TIMEOUT | SOURCE_ERROR) → value null. Each tile also needs its own source permission. '
        'financialPositions is always UNAVAILABLE / NOT_RELEASED (no A6, WHT or opening-state data).', errors=(401, 403, 503))},
    '/admin/settings': {'get': get('/admin/settings', 'Settings', 'getSettings', 'Typed, versioned settings + floors', 'SettingsView', (),
        ' Version 0 = code defaults. Only enforced settings are listed.', errors=(401, 403, 503))},
    '/admin/settings/integration-status': {'get': get('/admin/settings/integration-status', 'Settings', 'getIntegrationStatus', 'Coarse integration status', 'IntegrationStatus', (),
        '', errors=(401, 403, 503))},
    '/admin/settings/change-requests': {'post': maker('/admin/settings/change-requests', 'Settings', 'requestSettingsChange', 'Request a settings change (maker-checker)',
        ['SETTINGS_GENERAL_CHANGE', 'SETTINGS_SECURITY_CHANGE'], 'SettingsChangeBody', 'section versionNo',
        'targetId = body.section, targetVersion = the section versionNo (If-Match = section etag)',
        'Approval re-checks the section version (STALE when it moved) and the floors, then appends the new version.')},
}
seen = {(m.upper(), p) for p, v in paths.items() for m in v}
if seen != set(ROUTE_INDEX):
    raise SystemExit('route table / paths mismatch: ' + repr(seen ^ set(ROUTE_INDEX)))
for v in paths.values():
    for o in v.values():
        o.pop('_row', None)
# Existing shared A2 controller, deliberately NOT counted in the 27 A8/A9 controller route matrix.
paths['/admin/approvals/{id}'] = {'get': {
    'tags': ['Approval review'], 'summary': 'Review one A8/A9 approval (shared A2 route)',
    'operationId': 'getA8A9ApprovalReview', 'x-starfetch-shared-route': True,
    'description': 'Existing A2 GET, signed staff session, approvals.read, governance gate; owning A8/A9 feature and current maker/checker permission required for review. Action-only if review unavailable. Document review also requires documents.read and viewer source entitlement. Settings require current versionMatches and server viewer.canApprove plus both checkerEligibility flags before approval. Fetch again before step-up and use the latest approval etag. No additional permission grants or decision routes.',
    'security': SEC, 'parameters': [pathp('id')], 'x-starfetch-permission': 'approvals.read',
    'responses': {**ok('A8A9ApprovalDetail'), **E(400, 401, 403, 404, 503)},
}}

action_matrix = [{'action': k, **v, 'superAdminChecker': k in SA_CHECKED, 'stepUpOperation': f'governance.request.{k}'} for k, v in ACTIONS.items()]
doc = {
    'openapi': '3.1.0',
    'info': {
        'title': 'Starfetch Admin API — Phase A8 / A9 (documents, support, exports, dashboard, settings)',
        'version': VERSION,
        'summary': 'A8 documents (DenyAll source entitlement retained), support (no refunds), maker-checker report / audit exports, dashboard tiles; A9 typed settings.',
        'description': (
            'Companion to ADMIN_A1/A2/A3, ADMIN_A4_A5_OPENAPI and ADMIN_A6_A7_OPENAPI. Paths are relative to /api/v1; BFF HMAC SF-ADMIN-HMAC-V1, X-Request-ID, '
            'staff session cookie, CSRF echo on writes; `{data, meta}` / `{error}` envelopes; Cache-Control: no-store; UTC timestamps (display WAT).\n\n'
            '* FROZEN CONTRACT, NOT DEPLOYED. Every gate defaults OFF (x-starfetch-flags; exact value `' + ENABLED_VALUE + '`).\n'
            '* Approvals: DOCUMENT_DOWNLOAD, REPORT_EXPORT, AUDIT_EXPORT, SETTINGS_*_CHANGE are maker REQUESTS (202) decided in the A2 Approval Center by an '
            'independent checker (x-starfetch-action-matrix). No new global approval permission; no Super Admin financial / KYC bypass.\n'
            '* Documents: the source KYC entitlement stays DenyAll in production → empty lists / 404 until the staff-KYC integration is approved. Signed URLs '
            '≤ 60 s, never stored or logged. Watermark (D-34) and retention (D-45) NOT implemented.\n'
            '* Support: D-35 intake unresolved (manual intake 503), categories / SLA unknown (D-45). No refunds.\n'
            '* Exports: allow-listed columns, bounded windows / rows / bytes, CSV formula-injection escaping, operator-run worker (no scheduler).\n'
            '* Dashboard: counts only; unknown is never zero.\n* Settings: only enforced settings; security can only tighten the floors.'),
        'license': {'name': 'Proprietary — Starfetch Invest Ltd', 'identifier': 'LicenseRef-Proprietary'}},
    'servers': [{'url': 'https://starfetch-api.vercel.app/api/v1', 'description': 'Production backend — A8/A9 NOT deployed. Never use for integration testing.'}],
    'tags': [{'name': n} for n in TAGS + ['Approval review']],
    'security': SEC,
    'paths': paths,
    'components': {
        'securitySchemes': {k: A67['components']['securitySchemes'][k] for k in ['bffSignature', 'bffKeyId', 'staffSession']},
        'parameters': params, 'responses': responses, 'schemas': schemas},
    'x-starfetch-route-matrix': matrix_rows,
    'x-starfetch-action-matrix': action_matrix,
    'x-starfetch-flags': [{'flag': v, 'feature': k, 'default': 'OFF', 'enabledValue': ENABLED_VALUE} for k, v in FLAGS.items()],
    'x-starfetch-proposed-permissions': PROPOSED,
    'x-starfetch-report-catalogue': CATALOGUE,
    'x-starfetch-audit-export-columns': L['AUDIT_EXPORT_COLUMNS'],
    'x-starfetch-dashboard-tiles': [{'key': k, 'sourcePermission': p, 'feature': f} for k, p, f in TILES],
    'x-starfetch-settings': {'bounds': {k: list(v) for k, v in BOUNDS.items()}, 'defaults': {'general': DEF_GENERAL, 'security': DEF_SECURITY}, 'floors': FLOORS},
    'x-starfetch-blockers': BLOCKERS,
    'x-starfetch-audit-actions': AUDIT,
    'x-starfetch-decisions': {'D35_SUPPORT_INTAKE_APPROVED': D35, 'D34_WATERMARK_APPROVED': D34, 'D45_RETENTION_AND_SLA_APPROVED': D45},
    'x-starfetch-limits': LIM,
}


class NoAlias(yaml.SafeDumper):
    def ignore_aliases(self, data):
        return True


JSON_OUT = OUT[:-5] + '.json' if OUT.endswith('.yaml') else OUT + '.json'
with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
    f.write('# GENERATED by docs/admin/tools/gen-a8a9-openapi.py — edit the generator, not this file.\n')
    yaml.dump(doc, f, Dumper=NoAlias, sort_keys=False, allow_unicode=True, width=140)
with open(JSON_OUT, 'w', encoding='utf-8', newline='\n') as f:
    json.dump(doc, f, indent=1, ensure_ascii=False)
    f.write('\n')
if yaml.safe_load(open(OUT, encoding='utf-8')) != json.load(open(JSON_OUT, encoding='utf-8')):
    raise SystemExit('YAML/JSON parity failed')
print('paths', len(paths), 'operations', sum(len(v) for v in paths.values()), 'schemas', len(schemas), 'actions', len(action_matrix),
      'blockers', len(BLOCKERS), 'flags', len(FLAGS))
