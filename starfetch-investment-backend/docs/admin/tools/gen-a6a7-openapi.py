#!/usr/bin/env python3
"""Generates docs/admin/ADMIN_A6_A7_OPENAPI.yaml and the IDENTICAL .json (one document, two encodings) for the Phase A6
(targeted finance reads) + Phase A7 (notifications, campaigns, staff inbox, investor inbox) API, from ONE operation table.

Vocabularies (flags, approval actions, permissions, step-up operations, states, limits, blockers, settings bounds, event
types) are READ from the runtime constants by regex — never retyped:
    src/modules/admin/a7/a7.constants.ts, src/modules/admin/a6/a6-finance-reads.service.ts,
    src/modules/admin/a4a5/a4a5.constants.ts (ledger accounts, currencies, maturity / interest-period states),
    src/modules/admin/investor-accounts/*.constants.ts (account states), governance.constants.ts (reason bounds).
Route / permission / guard / status / CSRF parity with the controllers is enforced by
src/modules/admin/a7/admin-a6a7-openapi-parity.spec.ts; runtime responses are validated strictly in the e2e suites.

    python3 docs/admin/tools/gen-a6a7-openapi.py docs/admin/ADMIN_A6_A7_OPENAPI.yaml [--version X]
"""
import copy, json, os, re, sys
import yaml

args = sys.argv[1:]
OUT = args[0]
VERSION = args[args.index('--version') + 1] if '--version' in args else '0.6.0-a6a7'
HERE = os.path.dirname(os.path.abspath(__file__))
SRC = os.path.join(HERE, '..', '..', '..', 'src', 'modules')
rd = lambda *p: open(os.path.join(SRC, *p), encoding='utf-8').read()
A7 = rd('admin', 'a7', 'a7.constants.ts')
A6 = rd('admin', 'a6', 'a6-finance-reads.service.ts')
A45 = rd('admin', 'a4a5', 'a4a5.constants.ts')
GOV = rd('admin', 'governance', 'governance.constants.ts')
DISP = rd('admin', 'a7', 'notification-dispatcher.ts')
INBOX = rd('notifications', 'investor-inbox.controller.ts')
ACC = ''.join(open(os.path.join(SRC, 'admin', 'investor-accounts', f), encoding='utf-8').read()
              for f in sorted(os.listdir(os.path.join(SRC, 'admin', 'investor-accounts'))) if f.endswith('.constants.ts'))


def need(m, what):
    if not m:
        raise SystemExit('cannot read ' + what)
    return m


def lst(src, name):
    m = need(re.search(r'export const ' + name + r'(?::[^=]+)? = \[([^\]]*)\] as const;', src), name)
    return re.findall(r"'([^']*)'", m.group(1))


def block(src, name):
    return need(re.search(r'export const ' + name + r'[^=]*= \{\n(.*?)\n\}(?: as const)?;', src, re.S), name).group(1)


def str_map(src, name):
    out = {}
    for k, v in re.findall(r"^\s+([A-Za-z0-9_]+): '([^']*)',\s*$", block(src, name), re.M):
        out[k] = v
    if not out:
        raise SystemExit('empty ' + name)
    return out


def int_map(src, name):
    return {k: int(v.replace('_', '')) for k, v in re.findall(r'^\s+([a-zA-Z]+): ([0-9_]+),\s*$', block(src, name), re.M)}


FLAGS = str_map(A7, 'A7_FLAGS')
ENABLED_VALUE = need(re.search(r"export const A7_ENABLED_VALUE = '([^']+)'", A7), 'A7_ENABLED_VALUE').group(1)
D37 = need(re.search(r'export const D37_CONSENT_STANDARD_APPROVED = (true|false) as const', A7), 'D37').group(1) == 'true'
ACTIONS = {}
for k, mk, ck, tt, ft in re.findall(r"^\s+([A-Z_]+): \{ maker: '([^']+)', checker: '([^']+)', targetType: '([^']+)', feature: '([^']+)' \},$",
                                    block(A7, 'A7_APPROVAL_ACTIONS'), re.M):
    ACTIONS[k] = {'maker': mk, 'checker': ck, 'targetType': tt, 'feature': ft}
if len(ACTIONS) != 5:
    raise SystemExit('A7_APPROVAL_ACTIONS unreadable')
PERMS = str_map(A7, 'A7_PERMISSIONS')
STEP_UP = {k: {'operation': o, 'targetType': t} for k, o, t in re.findall(
    r"^\s+([a-zA-Z]+): \{ operation: '([^']+)', targetType: '([^']+)' \},$", block(A7, 'A7_STEP_UP'), re.M)}
L = {n: lst(A7, n) for n in ['TEMPLATE_CATEGORIES', 'TEMPLATE_AUDIENCES', 'TEMPLATE_VERSION_STATUSES', 'CHANNELS', 'UNSUPPORTED_CHANNELS',
                            'REQUEST_KINDS', 'REQUEST_STATUSES', 'CAMPAIGN_OBJECTIVES', 'AUDIENCE_KINDS', 'AUDIENCE_ACCOUNT_STATUSES',
                            'DELIVERY_STATUSES', 'DECLARED_EXTENSION_EVENTS']}
DELIVERY_LABELS = str_map(A7, 'DELIVERY_STATUS_LABELS')
TRANSITIONS = {k: re.findall(r"'([^']*)'", v) for k, v in re.findall(r"^\s+([A-Z_]+): \[([^\]]*)\],$", block(A7, 'DELIVERY_TRANSITIONS'), re.M)}
EVENTS = {k: {'audience': a, 'source': s} for k, a, s in re.findall(r"^\s+([A-Z_]+): \{ audience: '([A-Z]+)', source: '([^']*)' \},$",
                                                                     block(A7, 'EVENT_TYPES'), re.M)}
VARIABLES = str_map(A7, 'TEMPLATE_VARIABLES')
MAKER_VARIABLES = re.findall(r"'([^']*)'", need(re.search(r'export const MAKER_VARIABLES[^=]*= \[([^\]]*)\];', A7), 'MAKER_VARIABLES').group(1))
LIM = int_map(A7, 'A7_LIMITS')
SB = block(A7, 'SETTINGS_BOUNDS')
BOUNDS = {k: (int(a), int(b)) for k, a, b in re.findall(r'^\s+([a-zA-Z]+): \[(\d+), (\d+)\] as const,$', SB, re.M)}
BOUNDS['allowedLinkHostsMax'] = int(need(re.search(r'allowedLinkHostsMax: (\d+)', SB), 'allowedLinkHostsMax').group(1))
DEFAULTS_SRC = block(A7, 'DEFAULT_SETTINGS')
DEFAULTS = {'schemaVersion': 1, 'allowedLinkHosts': [], 'eventEmailEnabled': 'eventEmailEnabled: true' in DEFAULTS_SRC,
            'emailRetry': {'maxAttempts': int(re.search(r'maxAttempts: (\d+)', DEFAULTS_SRC).group(1)),
                           'baseDelaySeconds': int(re.search(r'baseDelaySeconds: (\d+)', DEFAULTS_SRC).group(1))},
            'recipientCap': int(re.search(r'recipientCap: (\d+)', DEFAULTS_SRC).group(1)), 'maturityReminderLeadDays': None}
BLOCKERS = list(str_map(A7, 'A7_BLOCKERS').values())
AUDIT = list(str_map(A7, 'A7_AUDIT').values())
REASON_MIN = int(need(re.search(r'reasonMin: (\d+)', GOV), 'reasonMin').group(1))
REASON_MAX = int(need(re.search(r'reasonMax: (\d+)', GOV), 'reasonMax').group(1))
MARK_READ = need(re.search(r"@KeyedRateLimit\(\{ bucket: '([^']+)', limit: (\d+), windowSeconds: (\d+)", INBOX), 'mark-read rate limit')
# Dispatcher hold / suppression reasons: the string literals of notification-dispatcher.ts (the parity spec re-checks them).
HOLD_REASONS = ['REQUEST_VERSION_MISSING', 'AUDIENCE_EXCEEDS_CAP', 'RECIPIENT_CAP_REDUCED']
SUPPRESSION_REASONS = sorted(set(re.findall(r"status: 'SUPPRESSED', reason: '([A-Z_]+)'", DISP)))
for r in HOLD_REASONS:
    if f"'{r}'" not in DISP:
        raise SystemExit('hold reason not in dispatcher: ' + r)
ATTEMPT_OUTCOMES = ['ACCEPTED', 'TRANSIENT_FAILURE', 'PERMANENT_FAILURE', 'UNCERTAIN', 'SUPPRESSED']
# A6
DUE_STATES = lst(A6, 'OBLIGATION_DUE_STATES')
OBL_KINDS = lst(A6, 'OBLIGATION_KINDS')
AMOUNT_STATUSES = lst(A6, 'OBLIGATION_AMOUNT_STATUSES')
BALANCE_STATUSES = lst(A6, 'BALANCE_STATUSES')
CONTROL_STATUSES = lst(A6, 'CONTROL_CHECK_STATUSES')
TB_MAX_DAYS = int(need(re.search(r'export const TRIAL_BALANCE_MAX_RANGE_DAYS = (\d+);', A6), 'TRIAL_BALANCE_MAX_RANGE_DAYS').group(1))
BALANCE_DEFINITIONS = dict(re.findall(r"^\s+([a-zA-Z]+): '([^']*)',$", block(A6, 'BALANCE_DEFINITIONS'), re.M))
PENDING_OBLIGATION_ACTIONS = re.findall(r"'([A-Z_]+)'", need(re.search(r'const PENDING_OBLIGATION_ACTIONS = \[([^\]]*)\];', A6), 'PENDING_OBLIGATION_ACTIONS').group(1))
LEDGER = {c: {'name': n, 'class': k, 'normalBalance': nb} for c, n, k, nb in re.findall(
    r"^\s+'(\d{4})': \{ name: '([^']+)', class: '([A-Z]+)', normalBalance: '([A-Z]+)'", A45, re.M)}
CURRENCIES = lst(A45, 'SUPPORTED_CURRENCIES')
MATURITY_STATUSES = lst(A45, 'MATURITY_STATUSES')
PERIOD_STATUSES = lst(A45, 'INTEREST_PERIOD_STATUSES')
ACCOUNT_STATUSES = lst(ACC, 'ACCOUNT_STATUSES')
A45_PAGE = int(need(re.search(r'pageSizeMax: (\d+),', A45), 'A4A5 pageSizeMax').group(1))
A45_PAGE_DEFAULT = int(need(re.search(r'pageSizeDefault: (\d+),', A45), 'A4A5 pageSizeDefault').group(1))

# ── primitives ──────────────────────────────────────────────────────────────────────────────────────────────────────
uuid = {'type': 'string', 'format': 'uuid'}
nuuid = {'type': ['string', 'null'], 'format': 'uuid'}
str_ = {'type': 'string'}
nstr = {'type': ['string', 'null']}
ts = {'type': 'string', 'format': 'date-time', 'description': 'UTC ISO-8601 (Z). Display in WAT (UTC+01:00).'}
nts = {'type': ['string', 'null'], 'format': 'date-time'}
date = {'type': 'string', 'pattern': r'^\d{4}-\d{2}-\d{2}$', 'description': 'UTC calendar date YYYY-MM-DD'}
ndate = {'type': ['string', 'null'], 'pattern': r'^\d{4}-\d{2}-\d{2}$'}
int_ = {'type': 'integer'}
nint = {'type': ['integer', 'null']}
nonneg = {'type': 'integer', 'minimum': 0}
bool_ = {'type': 'boolean'}
hash64 = {'type': 'string', 'pattern': '^[0-9a-f]{64}$'}
minor = {'type': 'string', 'pattern': r'^(0|-?[1-9][0-9]*)$', 'description': 'Integer minor units (kobo for NGN) as a decimal STRING. Never a JSON number.'}
nminor = {'type': ['string', 'null'], 'pattern': r'^(0|-?[1-9][0-9]*)$', 'description': 'Integer minor units as a string; null = cannot be stated (never zero).'}
uminor = {'type': 'string', 'pattern': r'^(0|[1-9][0-9]*)$', 'description': 'Non-negative integer minor units as a decimal string.'}
etag = {'type': 'string', 'pattern': r'^"[0-9]+"$', 'description': 'Quoted version, e.g. "3". Send it back as If-Match.'}
version = {'type': 'integer', 'minimum': 0, 'description': 'Monotonic version of the mutable resource.'}
reason = {'type': 'string', 'minLength': REASON_MIN, 'maxLength': REASON_MAX, 'description': f'Trimmed; {REASON_MIN}–{REASON_MAX} characters. Shown to the checker / in the audit.'}
enum = lambda *v: {'type': 'string', 'enum': list(v)}
nenum = lambda *v: {'type': ['string', 'null'], 'enum': list(v) + [None]}
ref = lambda n: {'$ref': f'#/components/schemas/{n}'}
nref = lambda n: {'oneOf': [ref(n), {'type': 'null'}]}
arr = lambda items, **kw: {'type': 'array', 'items': items, **kw}


def obj(props, required=None, extra=None):
    o = {'type': 'object', 'additionalProperties': False, 'properties': props, 'required': list(props.keys()) if required is None else required}
    if extra:
        o.update(extra)
    return o


def merge(item, part):
    """Detail = list item + extra fields as ONE closed object (no allOf with closed parts)."""
    return obj({**item['properties'], **part['properties']}, required=list(dict.fromkeys(item['required'] + part['required'])))


def page_of(item, max_size, desc=''):
    return {'type': 'object', 'required': ['items', 'page', 'pageSize', 'total'], 'additionalProperties': False, 'properties': {
        'items': arr(ref(item)), 'page': {'type': 'integer', 'minimum': 1}, 'pageSize': {'type': 'integer', 'minimum': 1, 'maximum': max_size},
        'total': nonneg}, 'description': ('Paged list (offset paging, deterministic order). totalPages = ceil(total / pageSize). ' + desc).strip()}


# ── schemas ─────────────────────────────────────────────────────────────────────────────────────────────────────────
STEP_OPS = [f'governance.request.{a}' for a in ACTIONS] + [v['operation'] for v in STEP_UP.values()]
TARGET_TYPES = sorted({v['targetType'] for v in ACTIONS.values()} | {v['targetType'] for v in STEP_UP.values()})
step = obj({'operation': enum(*STEP_OPS), 'targetType': enum(*TARGET_TYPES), 'targetId': {'type': 'string', 'minLength': 1, 'maxLength': 80},
            'targetVersion': {'type': 'integer', 'minimum': 0}},
           extra={'description': 'Exact binding for POST /admin/governance/step-up (add payloadHash = SHA-256 of the exact body bytes you will send).'})
action = {'type': 'object', 'required': ['state', 'blockers'], 'additionalProperties': False, 'properties': {
    'state': enum('AVAILABLE', 'DENIED', 'BLOCKED', 'PENDING_APPROVAL', 'UNAVAILABLE'), 'requiredPermission': str_, 'checkerPermission': str_,
    'approvalRequestId': nuuid, 'targetId': nuuid, 'stepUp': nref('A7StepUpBinding'), 'blockers': arr(ref('A7Blocker'))},
    'description': ('Drive the button from `state`, never from role names. AVAILABLE = you may act now; DENIED = you lack requiredPermission; '
                    'BLOCKED = blockers apply; PENDING_APPROVAL = an open approval request exists; UNAVAILABLE = the step does not apply to '
                    'the resource in its current state. `stepUp` (when present) is the exact binding to request before acting.')}
audience = {'oneOf': [
    obj({'kind': enum('ALL_INVESTORS')}),
    obj({'kind': enum('ACCOUNT_STATUS'), 'statuses': arr(enum(*L['AUDIENCE_ACCOUNT_STATUSES']), minItems=1, maxItems=len(L['AUDIENCE_ACCOUNT_STATUSES']))}),
    obj({'kind': enum('ACCOUNTS'), 'accountIds': arr(uuid, minItems=1, maxItems=LIM['audienceIdsMax'])}),
    obj({'kind': enum('INVESTORS'), 'userIds': arr(uuid, minItems=1, maxItems=LIM['audienceIdsMax'])})],
    'description': ('Bounded audience rule (no address lists, no free filters). The server canonicalises it (sorted, de-duplicated, '
                    'lower-case ids). Eligibility (role INVESTOR, not deactivated, ownership of an ACTIVE account where applicable; '
                    'marketing consent for campaigns) is re-checked per recipient at send time.')}
content_in = obj({
    'channels': arr(enum(*L['CHANNELS']), minItems=1, maxItems=2),
    'subject': {'type': ['string', 'null'], 'minLength': 3, 'maxLength': LIM['subjectMax'], 'description': 'Required when channels include EMAIL. Single line.'},
    'bodyText': {'type': ['string', 'null'], 'minLength': 1, 'maxLength': LIM['bodyTextMax'], 'description': 'Plain text e-mail body; required with EMAIL. HTML is rendered by the server (escaped).'},
    'inAppTitle': {'type': 'string', 'minLength': 3, 'maxLength': LIM['inAppTitleMax']},
    'inAppBody': {'type': 'string', 'minLength': 1, 'maxLength': LIM['inAppBodyMax']},
    'ctaUrl': {'type': ['string', 'null'], 'maxLength': LIM['ctaUrlMax'], 'description': 'Canonical plain HTTPS URL whose host is in settings.allowedLinkHosts (empty by default → no links).'},
    'variables': arr(enum(*VARIABLES.keys()), maxItems=LIM['variablesMax'], description='Declared {{variable}} names; each must be used, and every used token declared.')},
    required=['channels', 'inAppTitle', 'inAppBody', 'variables'],
    extra={'description': ('Template content. Only {{variable}} tokens from the catalogue; no links in text (use ctaUrl); no control characters. '
                           'Unknown keys inside `content` are currently ignored by the server — do not send them.')})
tmpl_item = obj({
    'id': uuid, 'templateKey': {'type': 'string', 'pattern': r'^[a-z][a-z0-9_.-]{2,63}$'}, 'name': str_, 'category': enum(*L['TEMPLATE_CATEGORIES']),
    'audience': enum(*L['TEMPLATE_AUDIENCES']), 'eventType': nenum(*EVENTS.keys()), 'system': {**bool_, 'description': 'true = an event template (eventType set).'},
    'status': enum('ACTIVE', 'RETIRED'), 'version': version, 'etag': etag,
    'activeVersion': {'oneOf': [obj({'id': uuid, 'versionNo': {'type': 'integer', 'minimum': 1}, 'contentHash': hash64,
                                     'channels': arr(enum(*L['CHANNELS'])), 'approvedAt': nts}), {'type': 'null'}]},
    'createdAt': ts, 'updatedAt': ts})
tmpl_version = obj({
    'id': uuid, 'templateId': uuid, 'versionNo': {'type': 'integer', 'minimum': 1}, 'status': enum(*L['TEMPLATE_VERSION_STATUSES']),
    'channels': arr(enum(*L['CHANNELS'])), 'subject': nstr, 'bodyText': nstr, 'inAppTitle': str_, 'inAppBody': str_, 'ctaUrl': nstr,
    'variables': arr(enum(*VARIABLES.keys())), 'contentHash': hash64, 'createdByStaffId': nuuid, 'approvalRequestId': nuuid,
    'approvedByStaffId': nuuid, 'approvedAt': nts, 'createdAt': ts, 'pendingApprovalRequestId': nuuid})
tmpl_detail = merge(tmpl_item, obj({
    'versions': arr(ref('NotificationTemplateVersion'), maxItems=50, description='Newest first (max 50).'),
    'variableCatalogue': obj({k: str_ for k in VARIABLES}),
    'availableActions': obj({'draftVersion': ref('A7AvailableAction'), 'requestApproval': ref('A7AvailableAction')})}))
req_version = obj({
    'id': uuid, 'versionNo': {'type': 'integer', 'minimum': 1}, 'templateVersionId': uuid, 'contentHash': hash64, 'purpose': str_, 'productId': nuuid,
    'variables': {'type': 'object', 'additionalProperties': {'type': 'string'}}, 'audience': ref('AudienceRule'), 'audienceDescription': str_,
    'channels': arr(enum(*L['CHANNELS'])), 'scheduledFor': {**nts, 'description': 'Requested send time of THIS version (UTC); null = as soon as approved.'},
    'bindingHash': hash64, 'createdByStaffId': uuid, 'createdAt': ts})
dispatch = obj({'startedAt': nts, 'completedAt': nts, 'recipientCount': {**nint, 'description': 'Recipients materialised so far (null before fan-out).'},
                'recipientLimit': {**nint, 'description': 'Recipient cap frozen when fan-out started; the effective bound is min(frozen, current settings).'},
                'hold': {'oneOf': [obj({'reason': enum(*HOLD_REASONS), 'heldAt': nts}), {'type': 'null'}],
                         'description': 'Set when the dispatcher refused to widen the audience (permanent hold; needs a new request).'}})


def req_item(kind_values):
    return obj({
        'id': uuid, 'kind': enum(*kind_values), 'reference': {'type': 'string', 'pattern': r'^SF[NC]-[A-Z0-9-]+$'}, 'name': str_,
        'objective': nenum(*L['CAMPAIGN_OBJECTIVES']), 'status': enum(*L['REQUEST_STATUSES']), 'version': version, 'etag': etag,
        'createdByStaffId': uuid, 'approvalRequestId': nuuid, 'approvedAt': nts, 'publishedAt': nts, 'publishedByStaffId': nuuid,
        'scheduledFor': {**nts, 'description': 'The APPROVED send time (set on approval from the approved version). A draft\'s requested time is currentVersion.scheduledFor.'},
        'cancelledAt': nts, 'cancelledByStaffId': nuuid, 'cancelReason': nstr, 'dispatch': ref('DispatchProgress'), 'createdAt': ts, 'updatedAt': ts})


manual_item = req_item(['MANUAL'])
campaign_item = req_item(['CAMPAIGN'])
counts = obj({s: nonneg for s in L['DELIVERY_STATUSES']})
manual_detail = merge(manual_item, obj({
    'currentVersion': nref('NotificationRequestVersion'), 'approvedVersion': nref('NotificationRequestVersion'), 'deliveryCounts': ref('DeliveryCounts'),
    'pendingApprovalRequestId': nuuid,
    'availableActions': obj({'edit': ref('A7AvailableAction'), 'submit': ref('A7AvailableAction'), 'cancel': ref('A7AvailableAction')})}))
campaign_detail = merge(campaign_item, obj({
    'currentVersion': nref('NotificationRequestVersion'), 'approvedVersion': nref('NotificationRequestVersion'), 'deliveryCounts': ref('DeliveryCounts'),
    'pendingApprovalRequestId': nuuid,
    'availableActions': obj({'edit': ref('A7AvailableAction'), 'submit': ref('A7AvailableAction'), 'cancel': ref('A7AvailableAction'),
                             'publish': ref('A7AvailableAction')})}))
name_s = {'type': 'string', 'minLength': LIM['nameMin'], 'maxLength': LIM['nameMax']}
purpose_s = {'type': 'string', 'minLength': LIM['purposeMin'], 'maxLength': LIM['purposeMax']}
vars_in = {'type': ['object', 'null'], 'maxProperties': LIM['variablesMax'],
           'additionalProperties': {'type': 'string', 'maxLength': LIM['variableValueMax']},
           'description': f'Values for exactly the template version\'s declared variables; makers may set only {", ".join(MAKER_VARIABLES)} '
                          '(templates using system variables cannot be sent manually). Plain text, no links or template syntax.'}
sched_in = {'type': ['string', 'null'], 'pattern': r'^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,3})?)?Z$',
            'description': (f'UTC only (Z). Offsets such as +01:00 are refused (400). At least {LIM["scheduleMinLeadSeconds"] // 60} minutes ahead and '
                            f'within {LIM["scheduleMaxDays"]} days (server clock). null/absent = send as soon as approved.')}
version_fields = {'templateVersionId': uuid, 'purpose': purpose_s, 'variables': vars_in, 'audience': ref('AudienceRule'),
                  'channels': arr(enum(*L['CHANNELS']), minItems=1, maxItems=2, description='Subset of the template version channels.'), 'scheduledFor': sched_in}
manual_create = obj({'name': name_s, **version_fields}, required=['name', 'templateVersionId', 'purpose', 'audience', 'channels'])
campaign_create = obj({'name': name_s, 'objective': enum(*L['CAMPAIGN_OBJECTIVES']), **version_fields,
                       'productId': {**nuuid, 'description': 'Optional PUBLISHED product (PRODUCT_REFERENCE_INVALID otherwise).'}},
                      required=['name', 'objective', 'templateVersionId', 'purpose', 'audience', 'channels'])
patch_desc = {'description': ('Replaces the WHOLE content of the draft with a new immutable version (not a partial merge): send every version '
                              'field again. `name` is optional (kept when absent).')}
manual_patch = obj({'name': name_s, **version_fields}, required=['templateVersionId', 'purpose', 'audience', 'channels'], extra=patch_desc)
campaign_patch = obj({'name': name_s, **version_fields, 'productId': nuuid}, required=['templateVersionId', 'purpose', 'audience', 'channels'], extra=patch_desc)
preview = obj({'requestId': uuid, 'versionNo': {'type': 'integer', 'minimum': 1}, 'audience': ref('AudienceRule'), 'description': str_,
               'eligibleCount': nonneg, 'asOf': ts, 'recipientCap': {'type': 'integer', 'minimum': BOUNDS['recipientCap'][0], 'maximum': BOUNDS['recipientCap'][1]},
               'exceedsCap': bool_, 'note': str_})
delivery_item = obj({
    'id': uuid, 'messageId': uuid, 'channel': enum(*L['CHANNELS']), 'generation': {'type': 'integer', 'minimum': 1}, 'status': enum(*L['DELIVERY_STATUSES']),
    'statusLabel': {'type': 'string', 'enum': list(DELIVERY_LABELS.values()), 'description': 'x-starfetch-delivery-status-labels[status].'},
    'attemptCount': nonneg, 'nextAttemptAt': nts, 'lastErrorCode': nstr, 'suppressionReason': nenum(*SUPPRESSION_REASONS),
    'retryOfDeliveryId': nuuid, 'retryApprovalId': nuuid, 'queuedAt': ts, 'acceptedAt': {**nts, 'description': 'E-mail: the relay accepted the message. Never a mailbox delivery confirmation.'},
    'deliveredAt': {**nts, 'description': 'In-app only.'}, 'readAt': nts, 'failedAt': nts, 'cancelledAt': nts, 'updatedAt': ts,
    'source': obj({'type': enum('REQUEST', 'EVENT'), 'id': nuuid}), 'recipient': obj({'kind': enum('INVESTOR', 'STAFF'), 'id': nuuid}),
    'category': enum(*L['TEMPLATE_CATEGORIES'])})
delivery_detail = merge(delivery_item, obj({
    'attempts': arr(obj({'attemptNo': {'type': 'integer', 'minimum': 1}, 'startedAt': ts, 'finishedAt': nts, 'outcome': nenum(*ATTEMPT_OUTCOMES), 'errorCode': nstr})),
    'availableActions': obj({'requestRetry': ref('A7AvailableAction')})}))
settings = obj({
    'schemaVersion': {'type': 'integer', 'enum': [1]},
    'allowedLinkHosts': arr({'type': 'string', 'pattern': r'^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'}, maxItems=BOUNDS['allowedLinkHostsMax']),
    'eventEmailEnabled': bool_,
    'emailRetry': obj({'maxAttempts': {'type': 'integer', 'minimum': BOUNDS['maxAttempts'][0], 'maximum': BOUNDS['maxAttempts'][1]},
                       'baseDelaySeconds': {'type': 'integer', 'minimum': BOUNDS['baseDelaySeconds'][0], 'maximum': BOUNDS['baseDelaySeconds'][1]}}),
    'recipientCap': {'type': 'integer', 'minimum': BOUNDS['recipientCap'][0], 'maximum': BOUNDS['recipientCap'][1]},
    'maturityReminderLeadDays': {'type': 'null', 'description': 'Must be null: maturity reminders are not available (no approved lead time).'}},
    extra={'description': f'Typed notification settings (schemaVersion 1). Defaults until an approved version exists: {json.dumps(DEFAULTS)}.'})
settings_view = obj({
    'versionNo': {**nonneg, 'description': '0 = defaults (no approved version yet).'}, 'etag': etag, 'isDefault': bool_, 'settings': ref('NotificationSettings'),
    'history': arr(obj({'versionNo': {'type': 'integer', 'minimum': 1}, 'settingsHash': hash64, 'approvalRequestId': uuid, 'requestedByStaffId': uuid,
                        'approvedByStaffId': uuid, 'createdAt': ts}), maxItems=20),
    'availableActions': obj({'requestChange': ref('A7AvailableAction')})})
channel = obj({'channel': enum(*L['CHANNELS'], *L['UNSUPPORTED_CHANNELS']),
               'status': enum('AVAILABLE', 'DISABLED', 'MISCONFIGURED', 'NOT_CONFIGURED', 'UNSUPPORTED'),
               'strongestState': nenum('READ', 'ACCEPTED'), 'providerConfirmation': {'type': 'boolean', 'enum': [False]}, 'note': str_})
channels = obj({'asOf': ts, 'channels': arr(ref('ChannelStatus')),
                'features': obj({'notifications': bool_, 'campaigns': bool_, 'events': bool_, 'investorInbox': bool_,
                                 'marketingDelivery': enum('ENABLED', 'BLOCKED'), 'marketingBlocker': nenum('D-37_CONSENT_STANDARD_UNRESOLVED')}),
                'dispatcher': obj({'configuredIn': enum('NOTIFICATION_WORKER'), 'lastAttemptAt': nts})})
inbox_item = obj({'id': uuid, 'category': enum(*L['TEMPLATE_CATEGORIES']), 'title': str_, 'body': str_,
                  'ctaUrl': {**nstr, 'description': 'Only when the host is still in settings.allowedLinkHosts at read time.'},
                  'createdAt': ts, 'read': bool_, 'readAt': nts})
unread = obj({'unread': nonneg, 'asOf': ts})
mark_read = obj({'id': uuid, 'read': {'type': 'boolean', 'enum': [True]}, 'readAt': nts})
# A6
tb_account = obj({'ledgerAccountCode': {'type': 'string', 'pattern': r'^\d{4}$'}, 'name': str_, 'class': enum(*sorted({v['class'] for v in LEDGER.values()}), 'UNCLASSIFIED'),
                  'normalBalance': enum('DEBIT', 'CREDIT'),
                  'openingBalanceMinor': {**nminor, 'description': 'RANGE only: balance before dateFrom in the normal-balance direction (null for AS_OF).'},
                  'debitMinor': uminor, 'creditMinor': uminor,
                  'closingBalanceMinor': {**minor, 'description': 'Signed in the account\'s normal-balance direction (negative = contra balance).'},
                  'closingDebitBalanceMinor': uminor, 'closingCreditBalanceMinor': uminor})
trial_balance = obj({
    'currency': enum(*CURRENCIES), 'mode': enum('AS_OF', 'RANGE'), 'asOf': ndate, 'dateFrom': ndate, 'dateTo': ndate,
    'postedBefore': {**ts, 'description': 'Exclusive upper bound: the day after the reporting date, 00:00:00Z.'}, 'generatedAt': ts,
    'basis': enum('POSTED_JOURNALS_ONLY'), 'openingBalanceBasis': nenum('DERIVED_FROM_POSTED_JOURNALS_BEFORE_DATE_FROM'),
    'externalOpeningBalances': enum('NOT_RECORDED'), 'fxApplied': {'type': 'boolean', 'enum': [False]},
    'journalCount': nonneg, 'journalCountInPeriod': nonneg, 'lastPostedAt': nts,
    'includesAllPostedJournals': {**bool_, 'description': 'false when journals exist after the reporting date (control checks are then NOT_APPLICABLE).'},
    'accounts': arr(ref('TrialBalanceAccount')),
    'totals': obj({'debitMinor': uminor, 'creditMinor': uminor, 'closingDebitBalanceMinor': uminor, 'closingCreditBalanceMinor': uminor, 'balanced': bool_}),
    'controlChecks': arr(obj({'check': enum('INVESTOR_CASH_2010_VS_POSITIONS', 'INVESTOR_PRINCIPAL_2020_VS_POSITIONS'), 'ledgerMinor': minor,
                              'comparedMinor': nminor, 'status': enum(*CONTROL_STATUSES)}))})
balance = obj({
    'currency': enum(*CURRENCIES), 'status': enum(*BALANCE_STATUSES),
    'mismatches': arr(enum('POSITION_CASH_NE_JOURNALS', 'POSITION_PRINCIPAL_NE_JOURNALS', 'POSITION_RESERVED_NE_ACTIVE_RESERVATIONS', 'RESERVED_EXCEEDS_CASH')),
    'postedCashMinor': nminor, 'reservedMinor': nminor, 'availableMinor': nminor, 'postedPrincipalMinor': nminor, 'lastLedgerEntryAt': nts,
    'evidence': obj({'journalCashMinor': minor, 'journalPrincipalMinor': minor, 'positionRecorded': bool_, 'positionCashMinor': nminor,
                     'positionPrincipalMinor': nminor, 'positionReservedMinor': nminor, 'positionUpdatedAt': nts, 'activeReservationCount': nonneg,
                     'activeInvestmentFundingReservedMinor': uminor, 'activeWithdrawalReservedMinor': uminor}),
    'excludedPending': obj({'depositsAwaitingPosting': nonneg, 'withdrawalsAwaitingPosting': nonneg, 'investmentsNotYetReserved': nonneg})})
balances = obj({'accountId': uuid, 'accountReference': str_, 'accountStatus': enum(*ACCOUNT_STATUSES), 'asOf': ts,
                'definitions': obj({k: {'type': 'string', 'enum': [v]} for k, v in BALANCE_DEFINITIONS.items()}), 'balances': arr(ref('AccountBalance'))})
obligation = obj({
    'kind': enum(*OBL_KINDS), 'obligationId': uuid, 'investmentId': uuid, 'investmentReference': str_, 'accountId': uuid, 'accountReference': str_,
    'currency': {'type': 'string', 'pattern': '^[A-Z]{3}$'}, 'dueDate': date, 'storedStatus': enum(*sorted(set(MATURITY_STATUSES) | set(PERIOD_STATUSES))),
    'dueState': enum(*DUE_STATES), 'daysOverdue': {**nint, 'minimum': 1, 'description': 'OVERDUE only (days after dueDate on the UTC business date).'},
    'amountMinor': nminor, 'amountBasis': enum('NET_SETTLED_PRINCIPAL_PLUS_RETURN', 'GROSS_EXPECTED_PRINCIPAL_PLUS_RETURN', 'NET_SETTLED_INTEREST', 'SEE_INTEREST_SCHEDULE_ESTIMATE'),
    'amountStatus': enum(*AMOUNT_STATUSES), 'settlementJournalId': nuuid, 'settledAt': nts,
    'pendingRequests': arr(obj({'approvalRequestId': uuid, 'action': enum(*PENDING_OBLIGATION_ACTIONS)}))})
obligations = {**page_of('Obligation', A45_PAGE, 'Ordered by dueDate, kind, id.'), 'required': ['asOfDate', 'generatedAt', 'gracePolicy', 'countsByDueState', 'items', 'page', 'pageSize', 'total']}
obligations['properties'] = {'asOfDate': date, 'generatedAt': ts, 'gracePolicy': {'type': 'null', 'description': 'No grace period is approved (POL pending): DUE on the due date, OVERDUE the day after.'},
                             'countsByDueState': obj({s: nonneg for s in DUE_STATES}), **obligations['properties']}


def a2_approval_request():
    a2 = yaml.safe_load(open(os.path.join(HERE, '..', 'ADMIN_A2_GOVERNANCE_OPENAPI.yaml'), encoding='utf-8'))
    sch = a2['components']['schemas']
    out = copy.deepcopy(sch['ApprovalRequest'])
    out['description'] = ('The A2 Approval Center view (ADMIN_A2_GOVERNANCE_OPENAPI.yaml#/components/schemas/ApprovalRequest), unchanged '
                          'transport, with `action` narrowed to the A7 actions. For A7 actions `details` carries only `action` (the stored '
                          'payload — binding hash, audience, content hash — is not echoed); target.displayName is the request reference / '
                          'template key / "Notification settings" / "Delivery retry". Show the bound resource with its own GET.')
    out['properties']['action'] = enum(*ACTIONS.keys())
    out['properties']['status'] = copy.deepcopy(sch['ApprovalStatus'])
    out['properties']['decisionMode'] = copy.deepcopy(sch['DecisionMode'])
    # Keep the standalone contract self-contained as A2 gains authorization metadata.
    out['properties']['authorizationMode'] = copy.deepcopy(sch['AuthorizationMode'])
    out['properties']['authorizationPolicy']['oneOf'][0] = copy.deepcopy(sch['AuthorizationPolicy'])
    out['properties']['details'] = ref('A7ApprovalDetails')
    br = out['properties'].get('viewer', {}).get('properties', {}).get('blockedReason')
    if br and 'enum' in br and 'INDEPENDENT_ACTOR_REQUIRED' not in br['enum']:
        br['enum'] = [v for v in br['enum'] if v is not None] + ['INDEPENDENT_ACTOR_REQUIRED'] + ([None] if None in br['enum'] else [])
    return out


schemas = {
    'Error': obj({'error': obj({'code': str_, 'message': str_, 'requestId': str_, 'fields': {'type': 'object', 'additionalProperties': {'type': 'string'}},
                                'context': {'type': 'object', 'additionalProperties': True, 'description': 'Code-specific context.', 'properties': {
                                    'blockers': {'type': 'array', 'items': ref('A7Blocker'), 'description': 'ACTION_BLOCKED (422).'},
                                    'currentVersion': {**int_, 'description': 'RESOURCE_VERSION_STALE (409).'},
                                    'feature': {'type': 'string', 'description': 'FEATURE_UNAVAILABLE (503): NOTIFICATIONS | CAMPAIGNS | FINANCIAL_LEDGER | PRODUCTS_INVESTMENTS (or an A2/A3 feature).'},
                                    'requiredPermission': {'type': 'string', 'description': 'FORBIDDEN (403) on a maker request.'},
                                    'approvalRequestId': {**uuid, 'description': 'APPROVAL_ALREADY_PENDING (409).'}}}},
                               required=['code', 'message'])}),
    'Meta': obj({'requestId': str_}, required=[]),
    'A7Blocker': {'type': 'string', 'enum': BLOCKERS},
    'A7AvailableAction': action,
    'A7StepUpBinding': step,
    'A7ApprovalDetails': obj({'action': enum(*ACTIONS.keys())}),
    'ApprovalRequest': a2_approval_request(),
    'ReasonBody': obj({'reason': reason}),
    'EmptyBody': {'type': 'object', 'additionalProperties': False, 'maxProperties': 0, 'properties': {}},
    'ChannelStatus': channel,
    'ChannelsView': channels,
    'TemplateContentInput': content_in,
    'TemplateCreateBody': obj({'templateKey': {'type': 'string', 'pattern': r'^[a-z][a-z0-9_.-]{2,63}$'}, 'name': name_s,
                               'category': {**enum('TRANSACTIONAL', 'MARKETING'), 'description': 'SECURITY and INTERNAL are system templates.'},
                               'content': ref('TemplateContentInput')}),
    'TemplateVersionCreateBody': obj({'content': ref('TemplateContentInput')}),
    'NotificationTemplateListItem': tmpl_item,
    'NotificationTemplatePage': page_of('NotificationTemplateListItem', LIM['pageSizeMax'], 'Ordered by templateKey.'),
    'NotificationTemplateVersion': tmpl_version,
    'NotificationTemplateDetail': tmpl_detail,
    'AudienceRule': audience,
    'NotificationRequestVersion': req_version,
    'DispatchProgress': dispatch,
    'DeliveryCounts': counts,
    'NotificationRequestListItem': manual_item,
    'NotificationRequestPage': page_of('NotificationRequestListItem', LIM['pageSizeMax'], 'Newest first, then id.'),
    'NotificationRequestDetail': manual_detail,
    'NotificationRequestCreateBody': manual_create,
    'NotificationRequestPatchBody': manual_patch,
    'CampaignListItem': campaign_item,
    'CampaignPage': page_of('CampaignListItem', LIM['pageSizeMax'], 'Newest first, then id.'),
    'CampaignDetail': campaign_detail,
    'CampaignCreateBody': campaign_create,
    'CampaignPatchBody': campaign_patch,
    'AudiencePreview': preview,
    'DeliveryListItem': delivery_item,
    'DeliveryPage': page_of('DeliveryListItem', LIM['pageSizeMax'], 'Most recently updated first, then id.'),
    'DeliveryDetail': delivery_detail,
    'NotificationSettings': settings,
    'NotificationSettingsView': settings_view,
    'SettingsChangeBody': obj({'settings': ref('NotificationSettings'), 'reason': reason}),
    'InboxItem': inbox_item,
    'InboxPage': page_of('InboxItem', LIM['inboxPageSizeMax'], 'Newest first, then id. Owner-scoped (the signed-in person only).'),
    'UnreadCount': unread,
    'MarkReadResult': mark_read,
    'TrialBalanceAccount': tb_account,
    'TrialBalance': trial_balance,
    'AccountBalance': balance,
    'AccountBalances': balances,
    'Obligation': obligation,
    'ObligationPage': obligations,
}

# ── operations ──────────────────────────────────────────────────────────────────────────────────────────────────────
H = {k: {'$ref': f'#/components/parameters/{v}'} for k, v in
     {'idem': 'IdempotencyKey', 'ifm': 'IfMatch', 'stepup': 'StepUp', 'csrf': 'CsrfToken', 'page': 'Page', 'pageSize': 'PageSize',
      'a45page': 'A4A5Page', 'a45pageSize': 'A4A5PageSize', 'icsrf': 'InvestorCsrf', 'inboxPageSize': 'InboxPageSize'}.items()}
pathp = lambda n: {'name': n, 'in': 'path', 'required': True, 'schema': uuid}
qp = lambda n, schema, d=None, req=False: {'name': n, 'in': 'query', 'required': req, 'schema': schema, **({'description': d} if d else {})}
E = lambda *codes: {str(c): {'$ref': f'#/components/responses/E{c}'} for c in codes}
SEC = [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}]
INV_SEC = [{'investorBearer': []}]
GUARDS_ADMIN = lambda gate: ['AdminServiceAuthGuard', 'StaffCredentialGuard', 'AdminCsrfGuard', gate, 'AdminAuthorizationGuard']
FEATURES = {
    'NOTIFICATIONS': {'guard': 'NotificationsFeatureGuard', 'flags': [FLAGS['NOTIFICATIONS'], 'ADMIN_STAFF_GOVERNANCE_ENABLED']},
    'CAMPAIGNS': {'guard': 'CampaignsFeatureGuard', 'flags': [FLAGS['CAMPAIGNS'], FLAGS['NOTIFICATIONS'], 'ADMIN_STAFF_GOVERNANCE_ENABLED']},
    'FINANCIAL_LEDGER': {'guard': 'FinancialLedgerFeatureGuard', 'flags': ['ADMIN_FINANCIAL_LEDGER_ENABLED', 'ADMIN_STAFF_GOVERNANCE_ENABLED', 'ADMIN_INVESTOR_ACCOUNTS_ENABLED',
                                                                         'ADMIN_LEDGER_REFERENCE_DIGEST_KEY', 'ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID']},
    'PRODUCTS_INVESTMENTS': {'guard': 'ProductsInvestmentsFeatureGuard', 'flags': ['ADMIN_PRODUCTS_INVESTMENTS_ENABLED', 'ADMIN_STAFF_GOVERNANCE_ENABLED', 'ADMIN_INVESTOR_ACCOUNTS_ENABLED']},
    'INVESTOR_INBOX': {'guard': 'InvestorInboxFeatureGuard', 'flags': [FLAGS['INVESTOR_INBOX']]},
}
TAGS = ['Finance — A6 reads', 'Notifications — channels & settings', 'Notifications — templates', 'Notifications — manual requests',
        'Notifications — deliveries', 'Notifications — staff inbox', 'Campaigns', 'Investor inbox']
matrix_rows = []


def ok(schema_ref, desc='OK', status='200'):
    return {status: {'description': desc, 'content': {'application/json': {'schema': {
        'type': 'object', 'required': ['data', 'meta'], 'additionalProperties': False,
        'properties': {'data': ref(schema_ref), 'meta': ref('Meta')}}}}}}


def op(tag, oid, summary, perm, feature, desc, params, responses, request=None, approval=None, step_up=None, if_match=None, idem=False,
       self_service=False, investor=False):
    status = next(s for s in responses if s.startswith('2'))
    o = {'tags': [tag], 'summary': summary, 'operationId': oid, 'description': desc, 'security': INV_SEC if investor else SEC,
         'x-starfetch-permission': perm, 'x-starfetch-feature': feature, 'parameters': list(params), 'responses': responses}
    if request:
        o['requestBody'] = {'required': True, 'content': {'application/json': {'schema': ref(request)}}}
    if approval:
        o['x-starfetch-approval-actions'] = [approval]
    if step_up:
        o['x-starfetch-step-up'] = step_up
    o['_row'] = {'operationId': oid, 'successStatus': int(status), 'permission': perm, 'selfService': self_service, 'feature': feature,
                 'featureGuard': FEATURES[feature]['guard'], 'flags': FEATURES[feature]['flags'],
                 'guards': (['InvestorInboxFeatureGuard', 'InvestorInboxNoStoreGuard', 'AccessTokenGuard', 'RolesGuard(INVESTOR)']
                            if investor else GUARDS_ADMIN(FEATURES[feature]['guard'])),
                 'csrf': any(p.get('$ref', '').endswith(('CsrfToken', 'InvestorCsrf')) for p in params),
                 'idempotencyKey': idem, 'ifMatch': if_match, 'stepUp': step_up, 'approvalAction': approval}
    return o


def get(tag, oid, summary, perm, feature, data, params=(), extra='', errors=(400, 401, 403, 404, 503)):
    return op(tag, oid, summary, perm, feature, f'Requires `{perm}`. Read-only, no-store.' + extra, params, {**ok(data), **E(*errors)})


def list_get(tag, oid, summary, perm, feature, data, filters, extra='', paging=('page', 'pageSize')):
    return get(tag, oid, summary, perm, feature, data, [H[paging[0]], H[paging[1]], *filters],
               ' Only the listed query parameters are accepted; unknown or repeated parameters → 400 VALIDATION_FAILED.' + extra)


GLOBAL_NOTE = ' ("global" for settings)'


def maker(tag, oid, summary, act, target_param, if_match, extra=''):
    a = ACTIONS[act]
    desc = (f'Maker request `{act}`. Route permission `notifications.read`{" / campaigns.read" if a["feature"] == "CAMPAIGNS" else ""}; the A2 '
            f'approval service then requires the maker permission `{a["maker"]}` (403 FORBIDDEN, context.requiredPermission). Creates a '
            f'PENDING request in the A2 Approval Center and returns **202** with the A2 ApprovalRequest view; NOTHING changes until a '
            f'different person holding `{a["checker"]}` approves it (POST /admin/approvals/{{id}}/approve, If-Match = request etag, step-up '
            f'governance.approve). Step-up: operation `governance.request.{act}`, targetType `{a["targetType"]}`, targetId = the path id'
            f'{GLOBAL_NOTE if act == "NOTIFICATION_SETTINGS_CHANGE" else ""}, targetVersion = {if_match} (= If-Match without '
            'quotes), payloadHash = SHA-256 of the exact body bytes — use the ready `availableActions.*.stepUp` binding of the detail. '
            'Same maker + Idempotency-Key + body → the original request (202); a different body → 422 IDEMPOTENCY_KEY_REUSED. One PENDING '
            'request per action and target (409 APPROVAL_ALREADY_PENDING). A version that moved before the step-up is issued → 409 '
            'RESOURCE_VERSION_STALE (already at POST /governance/step-up). ' + extra)
    params = ([pathp(target_param)] if target_param else []) + [H['csrf'], H['idem'], H['ifm'], H['stepup']]
    return op(tag, oid, summary, 'notifications.read' if a['feature'] == 'NOTIFICATIONS' else 'campaigns.read', a['feature'], desc, params,
              {**ok('ApprovalRequest', 'Accepted — PENDING approval request created (or idempotent replay)', '202'), **E(400, 401, 403, 404, 409, 422, 428, 503)},
              'SettingsChangeBody' if act == 'NOTIFICATION_SETTINGS_CHANGE' else 'ReasonBody', approval=act,
              step_up={'operation': f'governance.request.{act}', 'targetType': a['targetType']}, if_match=if_match, idem=True)


def direct(tag, oid, summary, perm, feature, data, status, desc, params, request, errors, if_match=None, step_up=None):
    hdr = [H['csrf'], H['idem']] + ([H['ifm']] if if_match else []) + ([H['stepup']] if step_up else [])
    return op(tag, oid, summary, perm, feature, desc, list(params) + hdr, {**ok(data, 'Created' if status == '201' else 'OK', status), **E(*errors)},
              request, step_up=step_up, if_match=if_match, idem=True)


IDEM_DESC = (' Idempotent: same staff + Idempotency-Key + identical body bytes → the same resource; the key reused with a different body → 422 '
             'IDEMPOTENCY_KEY_REUSED.')
paths = {
    # ── A6 ──
    '/admin/finance/trial-balance': {'get': get(
        'Finance — A6 reads', 'getTrialBalance', 'Trial balance for ONE explicit currency from POSTED journals only', 'finance.read', 'FINANCIAL_LEDGER', 'TrialBalance',
        [qp('currency', enum(*CURRENCIES), 'Required. One currency; no FX conversion.', True), qp('asOf', date, 'AS_OF mode (default: today, database clock).'),
         qp('dateFrom', date, 'RANGE mode, with dateTo.'), qp('dateTo', date, 'RANGE mode, with dateFrom.')],
        f' Either asOf or dateFrom+dateTo (not both); no future dates (database clock); RANGE at most {TB_MAX_DAYS} days. A date D covers '
        'postedAt < D+1 00:00:00Z. Exact integer minor units; balanced = Σdebit = Σcredit and Σclosing debit = Σclosing credit. Control checks '
        'compare 2010 / 2020 with the stored positions only when every posted journal is included. Behind the A5 flag; never exposed under the '
        'A4/A5 limited read-only inspection mode.')},
    '/admin/finance/account-balances/{accountId}': {'get': get(
        'Finance — A6 reads', 'getAccountBalances', 'Account balance projection proven against journals, reservations and positions', 'finance.read', 'FINANCIAL_LEDGER',
        'AccountBalances', [pathp('accountId'), qp('currency', enum(*CURRENCIES), 'Optional: one currency only.')],
        ' postedCash = credits − debits on 2010 for the account; available = postedCash − reserved; principal (2020) disjoint. One snapshot. '
        'INCONSISTENT → every figure null (never a guessed number) with the mismatch codes; NO_ACTIVITY → "0".')},
    '/admin/obligations': {'get': list_get(
        'Finance — A6 reads', 'listObligations', 'Maturity and interim-interest obligations with a derived due state', 'maturities.read', 'PRODUCTS_INVESTMENTS',
        'ObligationPage', [qp('kind', enum(*OBL_KINDS)), qp('dueState', enum(*DUE_STATES)), qp('currency', {'type': 'string', 'pattern': '^[A-Z]{3}$'}),
                           qp('accountId', uuid), qp('dueFrom', date), qp('dueTo', date)],
        ' dueState is derived at read time on the UTC business date (never stored): SETTLED / REDEEMED / ROLLED_OVER from the stored status; '
        'INTEREST_PAYMENT of a non-BOOKED investment → NOT_PAYABLE; otherwise UPCOMING / DUE / OVERDUE. countsByDueState ignores the dueState '
        'filter. pendingRequests links open settlement / redemption / rollover approvals.', paging=('a45page', 'a45pageSize'))},
    # ── A7 notifications ──
    '/admin/notifications/channels': {'get': get(
        'Notifications — channels & settings', 'getNotificationChannels', 'Channel availability, feature state and the last dispatcher attempt', 'notifications.read',
        'NOTIFICATIONS', 'ChannelsView', [], ' SMS and PUSH are UNSUPPORTED (no provider). E-mail is at most ACCEPTED (relay acceptance, never mailbox '
        'delivery). marketingDelivery stays BLOCKED while D-37 is unresolved, whatever MARKETING_DELIVERY_ENABLED says.', errors=(401, 403, 404, 503))},
    '/admin/notifications/templates': {
        'get': list_get('Notifications — templates', 'listNotificationTemplates', 'List templates (system event templates and investor templates)', 'notifications.read',
                        'NOTIFICATIONS', 'NotificationTemplatePage', [qp('category', enum(*L['TEMPLATE_CATEGORIES'])), qp('audience', enum(*L['TEMPLATE_AUDIENCES'])),
                                                                      qp('status', enum('ACTIVE', 'RETIRED'))]),
        'post': direct('Notifications — templates', 'createNotificationTemplate', 'Create an investor template with its first DRAFT version', PERMS['templatesManage'],
                       'NOTIFICATIONS', 'NotificationTemplateDetail', '201',
                       f'Requires `{PERMS["templatesManage"]}`. No step-up, no approval: the version stays DRAFT (never sent) until NOTIFICATION_TEMPLATE_APPROVE '
                       'is approved. Duplicate templateKey → 409 CONFLICT.' + IDEM_DESC, [], 'TemplateCreateBody', (400, 401, 403, 409, 422, 503))},
    '/admin/notifications/templates/{templateId}': {'get': get(
        'Notifications — templates', 'getNotificationTemplate', 'Template detail with versions, variable catalogue and available actions', 'notifications.read',
        'NOTIFICATIONS', 'NotificationTemplateDetail', [pathp('templateId')])},
    '/admin/notifications/templates/{templateId}/versions': {'post': direct(
        'Notifications — templates', 'createNotificationTemplateVersion', 'Draft a new template version (one open DRAFT per template)', PERMS['templatesManage'],
        'NOTIFICATIONS', 'NotificationTemplateDetail', '201',
        f'Requires `{PERMS["templatesManage"]}`. Returns the template detail. Event templates keep the event\'s variables (wording only). A second '
        'open draft → 422 TEMPLATE_VERSION_NOT_DRAFT; a retired template → 422 TEMPLATE_RETIRED.' + IDEM_DESC, [pathp('templateId')],
        'TemplateVersionCreateBody', (400, 401, 403, 404, 422, 503))},
    '/admin/notifications/template-versions/{versionId}/approval-requests': {'post': maker(
        'Notifications — templates', 'requestTemplateApproval', 'Request NOTIFICATION_TEMPLATE_APPROVE for a DRAFT version', 'NOTIFICATION_TEMPLATE_APPROVE', 'versionId',
        'the TEMPLATE version (template etag)', 'On approval the version becomes APPROVED and active (the previous one SUPERSEDED); events raised '
        'before approval are never delivered with it.')},
    '/admin/notifications/requests': {
        'get': list_get('Notifications — manual requests', 'listNotificationRequests', 'List manual notifications', 'notifications.read', 'NOTIFICATIONS',
                        'NotificationRequestPage', [qp('status', enum(*L['REQUEST_STATUSES']))]),
        'post': direct('Notifications — manual requests', 'createNotificationRequest', 'Create a DRAFT manual notification (TRANSACTIONAL investor template)',
                       PERMS['compose'], 'NOTIFICATIONS', 'NotificationRequestDetail', '201',
                       f'Requires `{PERMS["compose"]}`. Uses an APPROVED, ACTIVE, TRANSACTIONAL investor template version (not an event template). '
                       'Nothing is sent until NOTIFICATION_SEND is approved; the draft\'s requested time is currentVersion.scheduledFor.' + IDEM_DESC,
                       [], 'NotificationRequestCreateBody', (400, 401, 403, 404, 422, 503))},
    '/admin/notifications/requests/{requestId}': {
        'get': get('Notifications — manual requests', 'getNotificationRequest', 'Manual notification detail (versions, delivery counts, actions)', 'notifications.read',
                   'NOTIFICATIONS', 'NotificationRequestDetail', [pathp('requestId')]),
        'patch': direct('Notifications — manual requests', 'updateNotificationRequest', 'Edit a DRAFT: a new immutable version (reschedule = edit)', PERMS['compose'],
                        'NOTIFICATIONS', 'NotificationRequestDetail', '200',
                        f'Requires `{PERMS["compose"]}`. DRAFT only (422 REQUEST_NOT_DRAFT); while an approval is pending → 409 APPROVAL_ALREADY_PENDING (reject '
                        'or cancel it first). If-Match = request version (409 RESOURCE_VERSION_STALE, 428 when missing).' + IDEM_DESC,
                        [pathp('requestId')], 'NotificationRequestPatchBody', (400, 401, 403, 404, 409, 422, 428, 503), if_match='request version')},
    '/admin/notifications/requests/{requestId}/audience-preview': {'get': get(
        'Notifications — manual requests', 'getNotificationAudiencePreview', 'Eligible audience count of the current version vs the recipient cap', 'notifications.read',
        'NOTIFICATIONS', 'AudiencePreview', [pathp('requestId')], ' A count at asOf, not a promise: eligibility is re-checked per recipient at send time.')},
    '/admin/notifications/requests/{requestId}/approval-requests': {'post': maker(
        'Notifications — manual requests', 'requestNotificationSend', 'Request NOTIFICATION_SEND for the current version', 'NOTIFICATION_SEND', 'requestId',
        'the request version', 'The approval binds the version\'s bindingHash (content, audience, channels, scheduledFor); on approval the request '
        'becomes APPROVED → SCHEDULED/DISPATCHING. The audience count and cap are re-checked (422 AUDIENCE_EMPTY / AUDIENCE_EXCEEDS_CAP).')},
    '/admin/notifications/requests/{requestId}/cancel': {'post': direct(
        'Notifications — manual requests', 'cancelNotificationRequest', 'Cancel (DRAFT / APPROVED / SCHEDULED / DISPATCHING → CANCELLED)', PERMS['schedule'],
        'NOTIFICATIONS', 'NotificationRequestDetail', '200',
        f'Requires `{PERMS["schedule"]}` and step-up `{STEP_UP["cancel"]["operation"]}` (target notification_request, version = If-Match, body digest). '
        'Unsent deliveries are cancelled; ACCEPTED / DELIVERED / READ stay. COMPLETED / CANCELLED → 422 REQUEST_NOT_CANCELLABLE.' + IDEM_DESC,
        [pathp('requestId')], 'ReasonBody', (400, 401, 403, 404, 409, 422, 428, 503), if_match='request version',
        step_up={'operation': STEP_UP['cancel']['operation'], 'targetType': STEP_UP['cancel']['targetType']})},
    '/admin/notifications/deliveries': {'get': list_get(
        'Notifications — deliveries', 'listNotificationDeliveries', 'List deliveries (per channel and generation)', 'notifications.read', 'NOTIFICATIONS', 'DeliveryPage',
        [qp('status', enum(*L['DELIVERY_STATUSES'])), qp('channel', enum(*L['CHANNELS'])), qp('requestId', uuid)],
        ' No recipient address is ever returned (recipient = kind + id).')},
    '/admin/notifications/deliveries/{deliveryId}': {'get': get(
        'Notifications — deliveries', 'getNotificationDelivery', 'Delivery detail with attempts and the retry action', 'notifications.read', 'NOTIFICATIONS',
        'DeliveryDetail', [pathp('deliveryId')], ' UNCERTAIN is never retried automatically and cannot be retried (DELIVERY_NOT_RETRYABLE).')},
    '/admin/notifications/deliveries/{deliveryId}/retry-requests': {'post': maker(
        'Notifications — deliveries', 'requestNotificationRetry', 'Request NOTIFICATION_RETRY of a FAILED e-mail delivery', 'NOTIFICATION_RETRY', 'deliveryId',
        'the delivery generation', 'FAILED e-mail of a non-marketing message only, below the generation limit; on approval a new generation is queued.')},
    '/admin/notifications/settings': {'get': get(
        'Notifications — channels & settings', 'getNotificationSettings', 'Current typed settings, history and the change action', 'notifications.read', 'NOTIFICATIONS',
        'NotificationSettingsView', [], errors=(401, 403, 404, 503))},
    '/admin/notifications/settings/change-requests': {'post': maker(
        'Notifications — channels & settings', 'requestNotificationSettingsChange', 'Request NOTIFICATION_SETTINGS_CHANGE (typed settings only)',
        'NOTIFICATION_SETTINGS_CHANGE', None, 'the settings versionNo (0 = defaults)', 'Checker permission settings.change.approve.')},
    '/admin/notifications/inbox': {'get': op(
        'Notifications — staff inbox', 'listStaffInbox', 'The signed-in staff member\'s own in-app notices', 'NONE (staff self-service)', 'NOTIFICATIONS',
        'Owner-scoped to the session\'s staff id; no permission beyond a live staff session. Only page, pageSize, unreadOnly.',
        [H['page'], H['inboxPageSize'], qp('unreadOnly', enum('true', 'false'))], {**ok('InboxPage'), **E(400, 401, 404, 503)}, self_service=True)},
    '/admin/notifications/inbox/unread-count': {'get': op(
        'Notifications — staff inbox', 'getStaffInboxUnreadCount', 'Unread count of the signed-in staff member', 'NONE (staff self-service)', 'NOTIFICATIONS',
        'Owner-scoped.', [], {**ok('UnreadCount'), **E(401, 404, 503)}, self_service=True)},
    '/admin/notifications/inbox/{messageId}/read': {'post': op(
        'Notifications — staff inbox', 'markStaffInboxRead', 'Mark one of my notices read (idempotent)', 'NONE (staff self-service)', 'NOTIFICATIONS',
        'Owner-scoped: someone else\'s message → 404 (no existence oracle). CSRF required; no body.',
        [pathp('messageId'), H['csrf']], {**ok('MarkReadResult'), **E(401, 403, 404, 503)}, self_service=True)},
    # ── A7 campaigns ──
    '/admin/campaigns': {
        'get': list_get('Campaigns', 'listCampaigns', 'List campaigns', PERMS['campaignsRead'], 'CAMPAIGNS', 'CampaignPage', [qp('status', enum(*L['REQUEST_STATUSES']))]),
        'post': direct('Campaigns', 'createCampaign', 'Create a DRAFT campaign (MARKETING investor template)', PERMS['campaignsDraft'], 'CAMPAIGNS', 'CampaignDetail', '201',
                       f'Requires `{PERMS["campaignsDraft"]}`. Drafting and approval are possible; publication / delivery stays BLOCKED (D-37).' + IDEM_DESC,
                       [], 'CampaignCreateBody', (400, 401, 403, 404, 422, 503))},
    '/admin/campaigns/{campaignId}': {
        'get': get('Campaigns', 'getCampaign', 'Campaign detail (versions, counts, actions incl. publish)', PERMS['campaignsRead'], 'CAMPAIGNS', 'CampaignDetail', [pathp('campaignId')],
                   ' availableActions.publish is BLOCKED with MARKETING_DELIVERY_BLOCKED while D-37 is unresolved.'),
        'patch': direct('Campaigns', 'updateCampaign', 'Edit a DRAFT campaign: a new immutable version', PERMS['campaignsDraft'], 'CAMPAIGNS', 'CampaignDetail', '200',
                        f'Requires `{PERMS["campaignsDraft"]}`. Same rules as PATCH /admin/notifications/requests/{{requestId}}.' + IDEM_DESC, [pathp('campaignId')],
                        'CampaignPatchBody', (400, 401, 403, 404, 409, 422, 428, 503), if_match='request version')},
    '/admin/campaigns/{campaignId}/audience-preview': {'get': get(
        'Campaigns', 'getCampaignAudiencePreview', 'Eligible audience count of the current campaign version', PERMS['campaignsRead'], 'CAMPAIGNS', 'AudiencePreview',
        [pathp('campaignId')], ' Marketing consent is additionally required per recipient at send time (none can be GRANTED while D-37 is unresolved).')},
    '/admin/campaigns/{campaignId}/approval-requests': {'post': maker(
        'Campaigns', 'requestCampaignApproval', 'Request CAMPAIGN_APPROVE for the current version', 'CAMPAIGN_APPROVE', 'campaignId', 'the campaign version',
        'Approval does not publish or send anything.')},
    '/admin/campaigns/{campaignId}/publish': {'post': direct(
        'Campaigns', 'publishCampaign', 'Publish an APPROVED campaign — always 422 MARKETING_DELIVERY_BLOCKED today', PERMS['campaignsPublish'], 'CAMPAIGNS',
        'CampaignDetail', '200',
        f'Requires `{PERMS["campaignsPublish"]}`, Idempotency-Key, If-Match and step-up `{STEP_UP["publish"]["operation"]}`. While D-37 is unresolved '
        '(D37_CONSENT_STANDARD_APPROVED=false, a code constant) every call answers 422 ACTION_BLOCKED [MARKETING_DELIVERY_BLOCKED] after the '
        'header checks — under every configuration, including MARKETING_DELIVERY_ENABLED=approved-v1. The 200 schema documents the future shape only.',
        [pathp('campaignId')], 'EmptyBody', (400, 401, 403, 404, 409, 422, 428, 503), if_match='campaign version',
        step_up={'operation': STEP_UP['publish']['operation'], 'targetType': STEP_UP['publish']['targetType']})},
    '/admin/campaigns/{campaignId}/cancel': {'post': direct(
        'Campaigns', 'cancelCampaign', 'Cancel a campaign', PERMS['campaignsPublish'], 'CAMPAIGNS', 'CampaignDetail', '200',
        f'Requires `{PERMS["campaignsPublish"]}` and step-up `{STEP_UP["campaignCancel"]["operation"]}`.' + IDEM_DESC, [pathp('campaignId')], 'ReasonBody',
        (400, 401, 403, 404, 409, 422, 428, 503), if_match='request version',
        step_up={'operation': STEP_UP['campaignCancel']['operation'], 'targetType': STEP_UP['campaignCancel']['targetType']})},
    # ── investor inbox (investor realm) ──
    '/me/notifications': {'get': op(
        'Investor inbox', 'listInvestorNotifications', 'The signed-in investor\'s own in-app notifications', 'ROLE INVESTOR (investor access token)', 'INVESTOR_INBOX',
        'Investor realm only (Authorization: Bearer <investor access token>; role INVESTOR; live, non-deactivated session). Owner-scoped by the '
        'token\'s user id. While INVESTOR_INBOX_ENABLED is off the route answers the generic unknown-route 404 before authentication. no-store on '
        'success and denial. Only page, pageSize, unreadOnly.',
        [H['page'], H['inboxPageSize'], qp('unreadOnly', enum('true', 'false'))], {**ok('InboxPage'), **E(400, 401, 403, 404)}, investor=True)},
    '/me/notifications/unread-count': {'get': op(
        'Investor inbox', 'getInvestorUnreadCount', 'Unread count of the signed-in investor', 'ROLE INVESTOR (investor access token)', 'INVESTOR_INBOX',
        'As GET /me/notifications.', [], {**ok('UnreadCount'), **E(401, 403, 404)}, investor=True)},
    '/me/notifications/{messageId}/read': {'post': op(
        'Investor inbox', 'markInvestorNotificationRead', 'Mark one of my notifications read (idempotent)', 'ROLE INVESTOR (investor access token)', 'INVESTOR_INBOX',
        f'Cookie-mutation protected (sf_refresh + sf_csrf cookies, X-CSRF-Token echo, allowed Origin) and rate limited ({MARK_READ.group(2)} per '
        f'{MARK_READ.group(3)} s per user → 429). Someone else\'s message → 404.',
        [pathp('messageId'), H['icsrf']], {**ok('MarkReadResult'), **E(401, 403, 404, 429)}, investor=True)},
}
for p, ops in paths.items():
    for m, o in ops.items():
        row = o.pop('_row')
        matrix_rows.append({'method': m.upper(), 'path': p, **row})
matrix_rows.sort(key=lambda r: (r['path'], r['method']))
# Fix the investor mark-read guard list (rate limit + cookie mutation) deterministically.
for r in matrix_rows:
    if r['operationId'] == 'markInvestorNotificationRead':
        r['guards'] = ['InvestorInboxFeatureGuard', 'InvestorInboxNoStoreGuard', 'AccessTokenGuard', 'RolesGuard(INVESTOR)', 'CookieMutationGuard',
                       f'KeyedRateLimitGuard({MARK_READ.group(2)}/{MARK_READ.group(3)}s per user)']

err_desc = {
    400: 'VALIDATION_FAILED (malformed body, unknown fields, unknown or repeated query parameters, bad UUIDs / dates / timestamps — including a '
         'scheduledFor with a +01:00 offset) / IDEMPOTENCY_KEY_REQUIRED',
    401: 'UNAUTHENTICATED (admin: signed BFF call without a verified staff session; investor: missing / invalid / revoked access token or a '
         'non-investor token). Unsigned or invalid BFF calls get the generic unknown-route 404 instead.',
    403: 'FORBIDDEN (missing route or maker permission; context.requiredPermission) / CSRF_REJECTED / STEP_UP_REQUIRED / STEP_UP_INVALID / '
         'SELF_APPROVAL_FORBIDDEN (decision) / investor: role other than INVESTOR (RolesGuard) or a failed cookie-mutation check',
    404: 'NOT_FOUND (also the generic unknown-route 404 for unsigned BFF calls, a disabled admin API, and the investor inbox while '
         'INVESTOR_INBOX_ENABLED is off; another owner\'s message)',
    409: 'RESOURCE_VERSION_STALE (If-Match differs; context.currentVersion) / APPROVAL_ALREADY_PENDING (context.approvalRequestId) / CONFLICT '
         '(duplicate templateKey). Approval decisions use the A2 endpoints (STALE / APPROVAL_EXPIRED → 409).',
    422: 'ACTION_BLOCKED (context.blockers: A7Blocker[]) / IDEMPOTENCY_KEY_REUSED',
    428: 'PRECONDITION_REQUIRED (required If-Match missing or unparsable)',
    429: 'RATE_LIMITED (investor mark-read: more than the per-user limit in the window). no-store.',
    503: 'FEATURE_UNAVAILABLE (context.feature) — after authentication (session + CSRF) and before the permission check. NOTIFICATIONS needs '
         'ADMIN_NOTIFICATIONS_ENABLED + ADMIN_STAFF_GOVERNANCE_ENABLED; CAMPAIGNS additionally ADMIN_CAMPAIGNS_ENABLED; A6 finance reads need '
         'the full A5 gate (FINANCIAL_LEDGER), A6 obligations the full A4 gate (PRODUCTS_INVESTMENTS). Under the A4/A5 limited read-only inspection '
         'mode (ADMIN_A4A5_READ_ONLY_ENABLED=approved-v1, David\'s V2 patch, not merged) the full gates are forced off, so the three A6 routes answer '
         '503 and are NOT on the inspection allowlist.',
}
responses = {f'E{c}': {'description': d, 'content': {'application/json': {'schema': ref('Error')}}} for c, d in err_desc.items()}
params = {
    'IdempotencyKey': {'name': 'Idempotency-Key', 'in': 'header', 'required': True, 'schema': {'type': 'string', 'pattern': '^[A-Za-z0-9_-]{16,64}$'},
                       'description': 'Fresh random key per user intent; reuse it ONLY to retry the exact same body bytes.'},
    'IfMatch': {'name': 'If-Match', 'in': 'header', 'required': True, 'schema': {'type': 'string', 'pattern': r'^(W/)?"?[0-9]{1,9}"?$', 'example': '"1"'},
                'description': 'The `etag` (quoted version) the user saw.'},
    'StepUp': {'name': 'X-SF-Step-Up', 'in': 'header', 'required': True, 'schema': {'type': 'string'},
               'description': 'Single-use step-up token bound to operation / targetType / targetId / targetVersion / SHA-256 of the body bytes.'},
    'CsrfToken': {'name': 'X-CSRF-Token', 'in': 'header', 'required': True, 'schema': {'type': 'string'}, 'description': 'Echo of the __Host-sf_admin_csrf cookie.'},
    'InvestorCsrf': {'name': 'X-CSRF-Token', 'in': 'header', 'required': True, 'schema': {'type': 'string'}, 'description': 'Echo of the investor sf_csrf cookie (with sf_refresh and an allowed Origin).'},
    'Page': {'name': 'page', 'in': 'query', 'required': False, 'schema': {'type': 'integer', 'minimum': 1, 'maximum': 100000, 'default': 1}},
    'PageSize': {'name': 'pageSize', 'in': 'query', 'required': False, 'schema': {'type': 'integer', 'minimum': 1, 'maximum': LIM['pageSizeMax'], 'default': LIM['pageSizeDefault']}},
    'InboxPageSize': {'name': 'pageSize', 'in': 'query', 'required': False, 'schema': {'type': 'integer', 'minimum': 1, 'maximum': LIM['inboxPageSizeMax'], 'default': LIM['pageSizeDefault']}},
    'A4A5Page': {'name': 'page', 'in': 'query', 'required': False, 'schema': {'type': 'integer', 'minimum': 1, 'default': 1}},
    'A4A5PageSize': {'name': 'pageSize', 'in': 'query', 'required': False, 'schema': {'type': 'integer', 'minimum': 1, 'maximum': A45_PAGE, 'default': A45_PAGE_DEFAULT}},
}

action_matrix = [{
    'action': k, 'makerPermission': v['maker'], 'checkerPermission': v['checker'], 'targetType': v['targetType'], 'feature': v['feature'],
    'route': next(f"{m.upper()} {p}" for p, ops in paths.items() for m, o in ops.items() if (o.get('x-starfetch-approval-actions') or [None])[0] == k),
    'stepUp': f'governance.request.{k}', 'decision': 'POST /admin/approvals/{id}/approve | reject (A2, step-up governance.approve / governance.reject)',
    'independence': 'checker ≠ maker (SELF_APPROVAL_FORBIDDEN); one PENDING request per action and target',
    'effect': {'NOTIFICATION_TEMPLATE_APPROVE': 'version APPROVED + active; previous SUPERSEDED',
               'NOTIFICATION_SEND': 'request APPROVED → SCHEDULED (scheduledFor) or DISPATCHING; outbox fan-out by the worker (DISPATCH flag)',
               'CAMPAIGN_APPROVE': 'campaign APPROVED (publication separately BLOCKED by D-37)',
               'NOTIFICATION_RETRY': 'a new generation of the FAILED e-mail delivery is QUEUED',
               'NOTIFICATION_SETTINGS_CHANGE': 'a new immutable settings version'}[k]} for k, v in ACTIONS.items()]
flag_matrix = [
    {'flag': FLAGS['NOTIFICATIONS'], 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': 'All /admin/notifications/* routes (incl. staff inbox).', 'dependsOn': ['ADMIN_STAFF_GOVERNANCE_ENABLED'], 'offResponse': '503 FEATURE_UNAVAILABLE {feature: NOTIFICATIONS}'},
    {'flag': FLAGS['CAMPAIGNS'], 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': 'All /admin/campaigns/* routes. Never enables marketing delivery.', 'dependsOn': [FLAGS['NOTIFICATIONS'], 'ADMIN_STAFF_GOVERNANCE_ENABLED'], 'offResponse': '503 FEATURE_UNAVAILABLE {feature: CAMPAIGNS}'},
    {'flag': FLAGS['EVENTS'], 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': 'Outbox event production from committed domain evidence (same transaction).', 'dependsOn': [], 'offResponse': 'no events (no API change)'},
    {'flag': FLAGS['DISPATCH'], 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': 'The bounded notification worker (fan-out, e-mail sending, sweeper).', 'dependsOn': [], 'offResponse': 'worker exits without work'},
    {'flag': FLAGS['EMAIL'], 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': 'E-mail channel (needs a valid SMTP_* configuration, TLS ≥ 1.2).', 'dependsOn': ['SMTP_HOST'], 'offResponse': 'channels: EMAIL DISABLED / NOT_CONFIGURED / MISCONFIGURED'},
    {'flag': FLAGS['INVESTOR_INBOX'], 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': '/me/notifications* (investor realm).', 'dependsOn': [], 'offResponse': 'generic unknown-route 404 before authentication'},
    {'flag': FLAGS['MARKETING_DELIVERY'], 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': 'Nothing while D-37 is unresolved: marketing stays BLOCKED (code constant + database guard).', 'dependsOn': ['D37_CONSENT_STANDARD_APPROVED (code constant, false)'], 'offResponse': 'publish 422 MARKETING_DELIVERY_BLOCKED (also when on)'},
    {'flag': 'A7_NOTIFICATION_DISPATCH_SCHEDULE_ENABLED', 'value': 'true (GitHub Actions repository variable)', 'default': 'OFF', 'gates': 'The scheduled workflow .github/workflows/admin-a7-notification-dispatch.yml (cron).', 'dependsOn': [FLAGS['DISPATCH']], 'offResponse': 'scheduled job skipped'},
    {'flag': 'ADMIN_FINANCIAL_LEDGER_ENABLED', 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': 'A6 trial balance + account balances (with every A5 route).', 'dependsOn': FEATURES['FINANCIAL_LEDGER']['flags'][1:], 'offResponse': '503 {feature: FINANCIAL_LEDGER}'},
    {'flag': 'ADMIN_PRODUCTS_INVESTMENTS_ENABLED', 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': 'A6 obligations (with every A4 route).', 'dependsOn': FEATURES['PRODUCTS_INVESTMENTS']['flags'][1:], 'offResponse': '503 {feature: PRODUCTS_INVESTMENTS}'},
    {'flag': 'ADMIN_A4A5_READ_ONLY_ENABLED (David V2, NOT merged)', 'value': ENABLED_VALUE, 'default': 'OFF', 'gates': 'Limited A4/A5 inspection: forces both full A4/A5 gates off; only allowlisted A4/A5 GET handlers answer. A6 routes are NOT allowlisted → 503 (compat FL-28).', 'dependsOn': [], 'offResponse': 'invalid value → 503 fail-closed'},
]

doc = {
    'openapi': '3.1.0',
    'info': {
        'title': 'Starfetch Admin API — Phase A6 (finance reads) + Phase A7 (notifications, campaigns, inboxes)',
        'version': VERSION,
        'summary': 'Targeted A6 finance reads on the A4/A5 ledger; A7 templates, manual notifications, campaigns (D-37 blocked), deliveries, settings, staff and investor inboxes.',
        'description': (
            'Companion to ADMIN_A1/A2/A3 and ADMIN_A4_A5_OPENAPI (0.5.1, unchanged). Paths are relative to /api/v1: admin routes under /admin '
            '(BFF HMAC SF-ADMIN-HMAC-V1, X-Request-ID, staff session cookie, CSRF echo on writes), investor routes under /me (investor bearer token). '
            '`{data, meta}` / `{error}` envelopes, Cache-Control: no-store on success AND denial, UTC timestamps (display WAT).\n\n'
            '* IMPLEMENTED, NOT DEPLOYED. Every gate defaults OFF (x-starfetch-flags); exact value `approved-v1`, anything else = off.\n'
            '* No route moves or posts money. A6 is read-only on the A4/A5 ledger (POSTED journals only, exact integer minor units as strings, one '
            'explicit currency, no FX).\n'
            '* Every A7 effect that reaches people is maker-checker: template approval, send, campaign approval, retry and settings changes are '
            'maker REQUESTS (202 + PENDING A2 approval) decided in the A2 Approval Center (x-starfetch-action-matrix). Direct writes only stage '
            'drafts (templates, request drafts) or cancel (step-up).\n'
            '* Marketing: campaigns can be drafted and approved, never published or delivered while D-37 (marketing consent standard) is unresolved.\n'
            '* Channels: IN_APP (DELIVERED → READ) and EMAIL (at most ACCEPTED = relay acceptance). SMS / PUSH unsupported.\n'
            '* Blockers are code strings (A7Blocker). Lists return {items, page, pageSize, total}.'),
        'license': {'name': 'Proprietary — Starfetch Invest Ltd', 'identifier': 'LicenseRef-Proprietary'}},
    'servers': [{'url': 'https://starfetch-api.vercel.app/api/v1', 'description': 'Production backend — A6/A7 NOT deployed. Never use for integration testing.'}],
    'tags': [{'name': n} for n in TAGS],
    'security': SEC,
    'paths': paths,
    'components': {
        'securitySchemes': {
            'bffSignature': {'type': 'apiKey', 'in': 'header', 'name': 'X-SF-Admin-Signature', 'description': 'See ADMIN_A1_OPENAPI.yaml (SF-ADMIN-HMAC-V1).'},
            'bffKeyId': {'type': 'apiKey', 'in': 'header', 'name': 'X-SF-Admin-Key-Id'},
            'staffSession': {'type': 'apiKey', 'in': 'cookie', 'name': '__Host-sf_admin_session'},
            'investorBearer': {'type': 'http', 'scheme': 'bearer', 'description': 'Investor access token (investor realm). Staff credentials are never accepted.'}},
        'parameters': params, 'responses': responses, 'schemas': schemas},
    'x-starfetch-route-matrix': matrix_rows,
    'x-starfetch-action-matrix': action_matrix,
    'x-starfetch-flags': flag_matrix,
    'x-starfetch-step-up-operations': sorted(STEP_OPS),
    'x-starfetch-delivery-status-labels': DELIVERY_LABELS,
    'x-starfetch-delivery-transitions': TRANSITIONS,
    'x-starfetch-dispatch-hold-reasons': HOLD_REASONS,
    'x-starfetch-suppression-reasons': SUPPRESSION_REASONS,
    'x-starfetch-event-types': [{'type': k, **v} for k, v in EVENTS.items()],
    'x-starfetch-declared-extension-events': L['DECLARED_EXTENSION_EVENTS'],
    'x-starfetch-template-variables': VARIABLES,
    'x-starfetch-maker-variables': MAKER_VARIABLES,
    'x-starfetch-default-settings': DEFAULTS,
    'x-starfetch-audit-actions': AUDIT,
    'x-starfetch-marketing': {'d37ConsentStandardApproved': D37, 'publication': 'BLOCKED', 'delivery': 'BLOCKED'},
    'x-starfetch-limits': {**LIM, 'markReadRateLimit': {'bucket': MARK_READ.group(1), 'limit': int(MARK_READ.group(2)), 'windowSeconds': int(MARK_READ.group(3))},
                           'trialBalanceMaxRangeDays': TB_MAX_DAYS},
    'x-starfetch-a6-ledger-accounts': LEDGER,
    'x-starfetch-a6-balance-definitions': BALANCE_DEFINITIONS,
}


class NoAlias(yaml.SafeDumper):
    def ignore_aliases(self, data):
        return True


JSON_OUT = OUT[:-5] + '.json' if OUT.endswith('.yaml') else OUT + '.json'
with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
    f.write('# GENERATED by docs/admin/tools/gen-a6a7-openapi.py — edit the generator, not this file.\n')
    yaml.dump(doc, f, Dumper=NoAlias, sort_keys=False, allow_unicode=True, width=140)
with open(JSON_OUT, 'w', encoding='utf-8', newline='\n') as f:
    json.dump(doc, f, indent=1, ensure_ascii=False)
    f.write('\n')
if yaml.safe_load(open(OUT, encoding='utf-8')) != json.load(open(JSON_OUT, encoding='utf-8')):
    raise SystemExit('YAML/JSON parity failed')
print('paths', len(paths), 'operations', sum(len(v) for v in paths.values()), 'schemas', len(schemas), 'actions', len(action_matrix),
      'blockers', len(BLOCKERS), 'flags', len(flag_matrix))
