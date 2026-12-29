#!/usr/bin/env python3
"""Generates docs/admin/ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml from one table of the 13 implemented Phase A3 operations
(Investor & Account Management + read-only Portfolio Management).
Kept in sync with the controller by src/modules/admin/investor-accounts/admin-a3-openapi-parity.spec.ts (unit test).
    python3 docs/admin/tools/gen-a3-openapi.py docs/admin/ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml"""
import sys, yaml

OUT = sys.argv[1]

uuid = {'type': 'string', 'format': 'uuid'}
nuuid = {'type': ['string', 'null'], 'format': 'uuid'}
str_ = {'type': 'string'}
nstr = {'type': ['string', 'null']}
ts = {'type': 'string', 'format': 'date-time', 'description': 'UTC ISO-8601'}
nts = {'type': ['string', 'null'], 'format': 'date-time'}
int_ = {'type': 'integer'}
bool_ = {'type': 'boolean'}
minor = {'type': 'string', 'pattern': '^-?[0-9]+$', 'description': 'Integer amount in minor units (kobo), as a string'}
open_obj = {'type': 'object', 'additionalProperties': True}
reason = {'type': 'string', 'minLength': 8, 'maxLength': 2000, 'description': 'Trimmed; 8–2000 characters. Shown to the checker.'}
enum = lambda *v: {'type': 'string', 'enum': list(v)}
ref = lambda n: {'$ref': f'#/components/schemas/{n}'}

ACCOUNT_STATUSES = ['PENDING_ACTIVATION', 'ACTIVE', 'RESTRICTED', 'SUSPENDED', 'CLOSED']
KYC = ['NOT_STARTED', 'DRAFT', 'SUBMITTED', 'UNDER_REVIEW', 'INFO_REQUIRED', 'APPROVED', 'REJECTED']
DEACT_CODES = ['INVESTOR_REQUEST', 'DECEASED', 'REGULATORY_INSTRUCTION', 'FRAUD_RISK', 'DUPLICATE_PROFILE', 'OTHER']
SUSP_CODES = ['COMPLIANCE_REVIEW', 'REGULATORY_INSTRUCTION', 'FRAUD_RISK', 'INVESTOR_REQUEST', 'OTHER']
CLOSE_CODES = ['INVESTOR_REQUEST', 'DECEASED', 'REGULATORY_INSTRUCTION', 'DUPLICATE_ACCOUNT', 'OTHER']
METHODS = ['MANUAL_BANK_STATEMENT', 'MANUAL_BANK_LETTER', 'MANUAL_CANCELLED_CHEQUE', 'MANUAL_OTHER_DOCUMENT']
import os, re
_CONST = os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', '..', '..', 'src', 'modules', 'admin', 'investor-accounts', 'investor-accounts.constants.ts')
_src = open(_CONST, encoding='utf-8').read()
_LINE = re.compile(r"""^\s+([A-Z0-9_]+): (?:'([^']*)'|"([^"]*)"),\s*$""")
def _block(name):
    """Reads `export const NAME ... = { KEY: 'value', ... }` from the runtime constants (single source of truth)."""
    m = re.search(r'export const ' + name + r'[^=]*= \{\n(.*?)\n\}', _src, re.S)
    if not m: raise SystemExit('cannot read ' + name + ' from investor-accounts.constants.ts')
    out = {}
    for line in m.group(1).split('\n'):
        mm = _LINE.match(line)
        if not mm: raise SystemExit('unparsable line in ' + name + ': ' + line)
        out[mm.group(1)] = mm.group(2) if mm.group(2) is not None else mm.group(3)
    return out
BLOCKERS = list(_block('BLOCKERS').keys())
BLOCKER_LABELS = _block('BLOCKER_LABELS')
BLOCKER_FALLBACK_LABEL = re.search(r"export const BLOCKER_FALLBACK_LABEL = '([^']*)'", _src).group(1)
if sorted(BLOCKER_LABELS) != sorted(BLOCKERS): raise SystemExit('BLOCKER_LABELS must label every blocker exactly once')
IDENTITY_TYPES = ['INDIVIDUAL', 'CORPORATE', 'UNCLASSIFIED']
INVESTOR_ACCOUNT_STATUSES = ACCOUNT_STATUSES + ['NO_ACCOUNT', 'QUARANTINED', 'NOT_ELIGIBLE']
INVESTOR_ACCOUNT_STATUS_DESC = ('The primary account\'s status; otherwise QUARANTINED (an open reconciliation finding), NOT_ELIGIBLE (UNCLASSIFIED '
    'investor — never provisioned until a type is chosen) or NO_ACCOUNT (eligible, not provisioned yet — the next reconciliation run creates it).')
A3_ACTIONS = ['INVESTOR_DEACTIVATE', 'ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE', 'ACCOUNT_QUARANTINE_RESOLVE']
QUAR_REASONS = ['JOINT_ACCOUNT_WITHOUT_MEMBERS', 'CORPORATE_ACCOUNT_WITHOUT_APPLICATION', 'PORTFOLIO_OWNER_AMBIGUOUS', 'PORTFOLIO_OWNER_MISSING',
                'PORTFOLIO_OWNER_NOT_INVESTOR', 'PORTFOLIO_OWNER_UNRESOLVED', 'CORPORATE_PORTFOLIO_*', 'ACCOUNT_CLOSED', 'ACCOUNT_ALREADY_HAS_PORTFOLIO']

H = {
    'idem': {'$ref': '#/components/parameters/IdempotencyKey'},
    'ifm': {'$ref': '#/components/parameters/IfMatch'},
    'ifmOpt': {'$ref': '#/components/parameters/IfMatchOptional'},
    'stepup': {'$ref': '#/components/parameters/StepUp'},
    'csrf': {'$ref': '#/components/parameters/CsrfToken'},
    'page': {'$ref': '#/components/parameters/Page'},
    'pageSize': {'$ref': '#/components/parameters/PageSize'},
}
pathp = lambda n: {'name': n, 'in': 'path', 'required': True, 'schema': uuid}
qp = lambda n, schema, d=None: {'name': n, 'in': 'query', 'schema': schema, **({'description': d} if d else {})}
E = lambda *codes: {str(c): {'$ref': f'#/components/responses/E{c}'} for c in codes}
SEC = [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}]

def ok(schema_ref, desc='OK', status='200'):
    return {status: {'description': desc, 'content': {'application/json': {'schema': {
        'type': 'object', 'required': ['data'], 'properties': {'data': ref(schema_ref), 'meta': ref('Meta')}}}}}}

def body(schema_ref):
    return {'required': True, 'content': {'application/json': {'schema': ref(schema_ref)}}}

def get(tag, summary, perm, data, params=(), extra=''):
    return {'tags': [tag], 'summary': summary, 'operationId': None, 'description': f'Requires permission `{perm}`.' + extra,
            'security': SEC, 'x-starfetch-permission': perm, 'parameters': list(params),
            'responses': {**ok(data), **E(400, 401, 403, 404, 503)}}

def maker(tag, summary, perm, actions, req, params=(), ifmatch='ifm', extra=''):
    p = list(params) + [H['csrf'], H['idem'], H[ifmatch], H['stepup']]
    acts = ', '.join(f'`{a}`' for a in actions)
    return {'tags': [tag], 'summary': summary, 'operationId': None,
            'description': (f'Maker request for {acts}. Creates a PENDING approval request in the A2 Approval Center and returns **202**; '
                            'nothing changes until a different eligible staff member approves via POST /approvals/{id}/approve. Step-up '
                            'operation `governance.request.<ACTION>`, bound to the target type/id, its version (the `etag` without quotes) '
                            'and the SHA-256 of these exact body bytes. The action is re-validated when approved (blockers re-checked; a '
                            'target whose version moved turns the request STALE). Same maker + same Idempotency-Key + same body → the '
                            'original request (202); different body → 422 IDEMPOTENCY_KEY_REUSED. ' + extra),
            'security': SEC, 'x-starfetch-permission': perm, 'x-starfetch-approval-actions': list(actions),
            'parameters': p, 'requestBody': body(req),
            'responses': {**ok('ApprovalRequest', 'Accepted — PENDING approval request created (or idempotent replay)', '202'),
                          **E(400, 401, 403, 404, 409, 422, 428, 503)}}

paths = {
    '/investors': {'get': get('Investors', 'List investors (paged, searchable)', 'investors.read', 'InvestorPage', params=[
        H['page'], H['pageSize'],
        qp('q', {'type': 'string', 'minLength': 2, 'maxLength': 80}, 'Name, email or account reference (SFI-/SFJ-/SFC-…; exact match).'),
        qp('accountType', enum(*IDENTITY_TYPES), 'The person\'s identity type (users.primaryAccountType): INDIVIDUAL, CORPORATE or UNCLASSIFIED '
           '(no type chosen yet — never counted as INDIVIDUAL). A person is never JOINT: accountType=JOINT → 400 VALIDATION_FAILED; use jointMember.'),
        qp('jointMember', enum('true', 'false'), 'Member of at least one joint account (jointMemberships > 0) / of none.'),
        qp('accountStatus', enum(*INVESTOR_ACCOUNT_STATUSES), INVESTOR_ACCOUNT_STATUS_DESC),
        qp('kycStatus', enum(*KYC)),
        qp('deactivated', enum('true', 'false'))],
        extra=(' Unknown query parameters → 400 VALIDATION_FAILED. Ordered by createdAt desc. Filters, row values and `total` come from ONE '
               'projection: every value shown on a row is a filter value that returns that row, and `total` counts exactly the filtered rows. '
               'A corporate investor\'s kycStatus / corporateAccountId come from the SELECTED corporate application (the most recent APPROVED '
               'one, otherwise the most recent one) — the same application for the filter and the row.'))},
    '/investors/{investorId}': {'get': get('Investors', 'Investor detail with accounts, deactivation, portfolio, quarantine and available actions',
        'investors.read', 'InvestorDetail', params=[pathp('investorId')])},
    '/investors/{investorId}/deactivation-requests': {'post': maker('Investors', 'Request investor deactivation', 'investors.deactivate.request',
        ['INVESTOR_DEACTIVATE'], 'DeactivationBody', params=[pathp('investorId')],
        extra='targetType `investor_user`; If-Match = InvestorDetail.etag (0 until deactivated). On approval the investor can no longer sign in, '
              'every investor session and refresh token is revoked, and the deactivation is permanent (insert-only record). Blocked (422) while '
              'the investor owns an ACTIVE account or is a member of an ACTIVE joint account: suspend or close those first.')},
    '/accounts/{accountId}': {'get': get('Accounts', 'Investment account detail (lifecycle, owner, bank summary, available actions)',
        'accounts.read', 'AccountDetail', params=[pathp('accountId')])},
    '/accounts/{accountId}/activation-requests': {'post': maker('Accounts', 'Request account activation (PENDING_ACTIVATION or SUSPENDED → ACTIVE)',
        'accounts.activate.request', ['ACCOUNT_ACTIVATE'], 'ReasonBody', params=[pathp('accountId')],
        extra='targetType `investment_account`. Requires approved KYC (every member for JOINT), a VERIFIED bank record, valid ownership, '
              'no open quarantine and no deactivated owner; otherwise 422 ACCOUNT_ACTION_BLOCKED with context.blockers.')},
    '/accounts/{accountId}/change-requests': {'post': maker('Accounts', 'Request an account change: UPDATE (display name), SUSPEND or CLOSE',
        'accounts.read', ['ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE'], 'AccountChangeBody', params=[pathp('accountId')],
        extra='Route permission `accounts.read`; the service then requires the change-specific maker permission: UPDATE → '
              '`accounts.update.request`, SUSPEND → `accounts.suspend.request`, CLOSE → `accounts.close.request` (403 FORBIDDEN otherwise). '
              'CLOSE is final and is blocked while the linked portfolio still has holdings (PORTFOLIO_HAS_HOLDINGS).')},
    '/accounts/{accountId}/bank-details': {'get': get('Bank details', 'Bank details history (masked) and the investor\'s current verified source',
        'bank-details.read', 'BankDetails', params=[pathp('accountId')],
        extra=' Only the last four digits are ever stored or returned (accountNumberMasked).')},
    '/accounts/{accountId}/bank-details/change-requests': {'post': maker('Bank details', 'Request to adopt the investor\'s current bank details source',
        'bank-details.change.request', ['BANK_DETAILS_CHANGE'], 'ReasonBody', params=[pathp('accountId')],
        extra='The body carries ONLY `reason`: bank details are taken from the investor\'s own verified source, never typed by staff (any other '
              'field → 400). If-Match (the account `etag`, = BankDetails.accountVersion) is REQUIRED: missing → 428 PRECONDITION_REQUIRED, stale → 409. '
              'Blocked (422) while the account is ACTIVE or RESTRICTED (ACCOUNT_MUST_BE_SUSPENDED_FOR_BANK_CHANGE): an approved ACCOUNT_SUSPEND must come '
              'first — nothing is suspended or reactivated automatically. On approval a new bank '
              'record is created in PENDING_VERIFICATION and must then be verified by an independent verifier, unless the recorded single-actor policy applies (POST /bank-details/{bankDetailsId}/verification).')},
    '/bank-details/{bankDetailsId}/verification': {'post': {
        'tags': ['Bank details'], 'summary': 'Independent manual verification of a PENDING_VERIFICATION bank record (direct action, 200)',
        'operationId': None,
        'description': ('Requires `bank-details.verify`. The ONE direct (non maker-checker) A3 action: the verifier must be independent of the '
                        'standard change request (neither its maker nor its checker → 403 SELF_APPROVAL_FORBIDDEN). For a request recorded as '
                        'SUPER_ADMIN_SINGLE_ACTOR_V1, only its currently active Super Admin maker may verify, while the full-authority gate is enabled; '
                        'the same step-up, source and version rules still apply. Step-up operation '
                        '`accounts.bank-details.verify`, targetType `bank_account_record`, bound to the record id, its version and the body digest. '
                        'Requires Idempotency-Key and If-Match = the record `etag` (missing → 428; stale → 409 RESOURCE_VERSION_STALE). '
                        'Replaying the same key + body returns the record with `idempotentReplay: true`. VERIFIED supersedes the previous '
                        'record; REJECTED leaves it in place.'),
        'security': SEC, 'x-starfetch-permission': 'bank-details.verify',
        'parameters': [pathp('bankDetailsId'), H['csrf'], H['idem'], H['ifm'], H['stepup']], 'requestBody': body('BankVerificationBody'),
        'responses': {**ok('BankRecord'), **E(400, 401, 403, 404, 409, 422, 428, 503)}}},
    '/account-quarantine': {'get': get('Account quarantine', 'Backfill reconciliation findings', 'accounts.read', 'QuarantinePage',
        params=[H['page'], H['pageSize'], qp('status', enum('OPEN', 'RESOLVED'))])},
    '/account-quarantine/{quarantineId}/resolution-requests': {'post': maker('Account quarantine', 'Request resolution of a quarantine finding',
        'accounts.update.request', ['ACCOUNT_QUARANTINE_RESOLVE'], 'QuarantineResolutionBody', params=[pathp('quarantineId')],
        extra='targetType `account_quarantine`; If-Match = quarantine etag. LINK_EXISTING_ACCOUNT links the portfolio to `accountId` '
              '(same owner, not CLOSED); CREATE_ACCOUNT creates a PENDING_ACTIVATION account for the subject; NO_ACCOUNT closes the finding.')},
    '/portfolios': {'get': get('Portfolios (read-only)', 'List portfolios with holdings/transaction aggregates', 'portfolios.read', 'PortfolioPage',
        params=[H['page'], H['pageSize'], qp('accountId', uuid), qp('investorId', uuid, 'Owner or joint member.'),
                qp('linked', enum('true', 'false')), qp('accountReference', str_)],
        extra=' Read-only: no portfolio mutation exists in the admin API.')},
    '/portfolios/{portfolioId}': {'get': get('Portfolios (read-only)', 'Portfolio detail: holdings (max 200) and paged transactions',
        'portfolios.read', 'PortfolioDetail', params=[pathp('portfolioId'), H['page'], H['pageSize']],
        extra=' page/pageSize page the transactions.')},
}
for p in paths.values():
    for m, op in p.items():
        op['operationId'] = None
ids = {
    ('/investors', 'get'): 'listInvestors', ('/investors/{investorId}', 'get'): 'getInvestor',
    ('/investors/{investorId}/deactivation-requests', 'post'): 'requestInvestorDeactivation',
    ('/accounts/{accountId}', 'get'): 'getAccount', ('/accounts/{accountId}/activation-requests', 'post'): 'requestAccountActivation',
    ('/accounts/{accountId}/change-requests', 'post'): 'requestAccountChange', ('/accounts/{accountId}/bank-details', 'get'): 'getBankDetails',
    ('/accounts/{accountId}/bank-details/change-requests', 'post'): 'requestBankDetailsChange',
    ('/bank-details/{bankDetailsId}/verification', 'post'): 'verifyBankDetails', ('/account-quarantine', 'get'): 'listAccountQuarantine',
    ('/account-quarantine/{quarantineId}/resolution-requests', 'post'): 'requestQuarantineResolution',
    ('/portfolios', 'get'): 'listPortfolios', ('/portfolios/{portfolioId}', 'get'): 'getPortfolio',
}
for (path, m), oid in ids.items():
    paths[path][m]['operationId'] = oid

def a2_approval_request():
    """The A2 Approval Center view, copied verbatim from ADMIN_A2_GOVERNANCE_OPENAPI.yaml (unchanged A2 transport), with `action`
    narrowed to the A3 actions and `details` typed as A3ApprovalDetails."""
    a2 = yaml.safe_load(open(os.path.join(os.path.dirname(os.path.abspath(__file__)), '..', 'ADMIN_A2_GOVERNANCE_OPENAPI.yaml'), encoding='utf-8'))
    sch = a2['components']['schemas']
    import copy
    out = copy.deepcopy(sch['ApprovalRequest'])
    out['description'] = 'The A2 Approval Center view (ADMIN_A2_GOVERNANCE_OPENAPI.yaml#/components/schemas/ApprovalRequest), unchanged.'
    out['properties']['action'] = enum(*A3_ACTIONS)
    out['properties']['status'] = copy.deepcopy(sch['ApprovalStatus'])
    out['properties']['decisionMode'] = copy.deepcopy(sch['DecisionMode'])
    # Keep the standalone A3 contract self-contained as A2 gains authorization metadata.
    out['properties']['authorizationMode'] = copy.deepcopy(sch['AuthorizationMode'])
    out['properties']['authorizationPolicy']['oneOf'][0] = copy.deepcopy(sch['AuthorizationPolicy'])
    out['properties']['details'] = ref('A3ApprovalDetails')
    return out

def page_of(item):
    return {'type': 'object', 'required': ['items', 'page', 'pageSize', 'total'], 'properties': {
        'items': {'type': 'array', 'items': ref(item)}, 'page': int_, 'pageSize': int_, 'total': int_},
        'description': 'Paged list. The frontend maps it to PageMeta {page, pageSize, total, totalPages = ceil(total / pageSize)}.'}

blocker = {**enum(*BLOCKERS), 'description': ('Blocker CODE (a plain string — the contract is a string union, not an object). Render it with '
    '`x-starfetch-blocker-labels` (deterministic English labels); a code the client does not know yet must be shown with '
    '`x-starfetch-blocker-fallback-label`, never hidden and never treated as available.')}
step = {'type': 'object', 'description': 'Exact binding for POST /governance/step-up (payloadHash = SHA-256 of the body you will send).',
        'properties': {'operation': str_, 'targetType': str_, 'targetId': str_, 'targetVersion': int_}}
action = {'type': 'object', 'required': ['state', 'blockers'], 'properties': {
    'state': enum('AVAILABLE', 'DENIED', 'BLOCKED', 'PENDING_APPROVAL', 'UNAVAILABLE'),
    'requiredPermission': str_, 'checkerPermission': str_, 'approvalRequestId': uuid,
    'blockers': {'type': 'array', 'items': ref('Blocker')}},
    'description': 'Drive the button from `state`, never from role names. PENDING_APPROVAL links to the open request.'}
investor_item = {'type': 'object', 'required': ['investorId', 'displayName', 'accountType', 'accountStatus', 'createdAt'], 'properties': {
    'investorId': uuid, 'accountId': nuuid, 'accountReference': nstr, 'displayName': str_, 'emailMasked': str_,
    'accountType': {**enum(*IDENTITY_TYPES), 'description': 'Identity type (never JOINT; see jointMember).'},
    'accountStatus': {**enum(*INVESTOR_ACCOUNT_STATUSES), 'description': INVESTOR_ACCOUNT_STATUS_DESC},
    'kycStatus': {'type': ['string', 'null'], 'enum': KYC + [None]},
    'kycSource': {**enum('INDIVIDUAL_KYC', 'CORPORATE_APPLICATION'), 'description': 'Where kycStatus comes from.'},
    'corporateAccountId': {**nuuid, 'description': 'CORPORATE only: the corporate account of the selected application.'},
    'jointMember': bool_, 'jointMemberships': int_, 'deactivated': bool_,
    'createdAt': ts, 'updatedAt': ts}}
quarantine = {'type': 'object', 'properties': {
    'quarantineId': uuid, 'subjectKind': str_,
    'subject': {'type': 'object', 'properties': {'portfolioId': nuuid, 'investorId': nuuid, 'jointAccountId': nuuid, 'corporateAccountId': nuuid}},
    'reasonCode': {'type': 'string', 'description': 'One of: ' + ', '.join(QUAR_REASONS)}, 'details': open_obj,
    'holdingsCount': int_, 'transactionsCount': int_,
    'holdingsValueMinorSum': {**minor, 'description': 'In totalsCurrency. 0 when totalsCurrency is MIXED or NONE — read totalsByCurrency.'},
    'transactionsAmountMinorSum': {**minor, 'description': 'In totalsCurrency. 0 when totalsCurrency is MIXED or NONE — read totalsByCurrency.'},
    'totalsCurrency': {'type': 'string', 'pattern': '^([A-Z]{3}|MIXED|NONE)$', 'description': (
        'Currency of the two sums: an ISO code, MIXED (several currencies — never added up) or NONE (no amounts). Frozen at detection.')},
    'totalsByCurrency': {'type': 'object', 'description': 'Frozen per-currency totals keyed by ISO currency code ({} when NONE).',
        'additionalProperties': {'type': 'object', 'required': ['holdingsCount', 'transactionsCount', 'holdingsValueMinorSum', 'transactionsAmountMinorSum'],
            'properties': {'holdingsCount': int_, 'transactionsCount': int_, 'holdingsValueMinorSum': minor, 'transactionsAmountMinorSum': minor}}},
    'backfillRunId': uuid, 'status': enum('OPEN', 'RESOLVED'),
    'resolution': {'type': ['string', 'null'], 'enum': ['LINKED_EXISTING', 'CREATED_ACCOUNT', 'NO_ACCOUNT', None], 'description': (
        'Recorded OUTCOME of a RESOLVED finding (the request body uses LINK_EXISTING_ACCOUNT / CREATE_ACCOUNT / NO_ACCOUNT): '
        'LINK_EXISTING_ACCOUNT → LINKED_EXISTING, CREATE_ACCOUNT → CREATED_ACCOUNT, NO_ACCOUNT → NO_ACCOUNT. null while OPEN.')},
    'pendingApprovalRequestId': {**nuuid, 'description': 'The open ACCOUNT_QUARANTINE_RESOLVE request for this finding, if any.'},
    'availableActions': {'type': 'object', 'properties': {'RESOLVE': ref('AvailableAction')}},
    'resolvedAccountId': nuuid, 'resolutionApprovalRequestId': nuuid, 'resolvedAt': nts, 'version': int_, 'etag': str_, 'createdAt': ts,
    'stepUp': {'type': 'object', 'properties': {'RESOLVE': step}}}}
bank_record = {'type': 'object', 'properties': {
    'bankDetailsId': uuid, 'status': enum('PENDING_VERIFICATION', 'VERIFIED', 'REJECTED', 'SUPERSEDED'), 'bankName': str_,
    'accountId': {**uuid, 'description': 'Only on the verification response.'},
    'accountNumberMasked': {'type': 'string', 'pattern': '^[*]{6}[0-9]{4}$', 'example': '******1234'},
    'source': enum('INDIVIDUAL_KYC', 'CORPORATE_PROFILE'),
    'sourceVersion': {'type': ['integer', 'null'], 'description': 'Version of the source row the record was adopted from (identity = source row + version; the last 4 digits are display only).'},
    'matchesSource': {**bool_, 'description': 'The record still matches the CURRENT approved source revision (false → a later revision exists; it cannot be VERIFIED and cannot back an activation).'},
    'version': int_, 'etag': str_, 'changeApprovalRequestId': nuuid,
    'verification': {'type': ['object', 'null'], 'properties': {'decision': enum('VERIFIED', 'REJECTED'), 'decidedAt': ts, 'verifiedByStaffId': uuid,
        'method': enum(*METHODS), 'reference': str_, 'note': nstr}},
    'supersededAt': nts, 'createdAt': ts, 'idempotentReplay': bool_,
    'verify': {'type': 'object', 'description': 'Availability of the independent verification for THIS viewer.', 'properties': {
        'state': enum('AVAILABLE', 'DENIED', 'BLOCKED', 'UNAVAILABLE'), 'blockers': {'type': 'array', 'items': ref('Blocker')},
        'allowedDecisions': {'type': 'array', 'items': enum('VERIFIED', 'REJECTED'), 'description': (
            'Decisions the server will accept now. A record whose source moved on is BLOCKED with allowedDecisions = [REJECTED] (fail closed).')},
        'requiredPermission': str_, 'stepUp': step}}}}
portfolio_item = {'type': 'object', 'properties': {
    'portfolioId': uuid, 'accountId': nuuid, 'accountReference': nstr, 'accountStatus': nstr, 'accountType': enum('INDIVIDUAL', 'JOINT', 'CORPORATE'),
    'owner': {'type': 'object', 'properties': {'investorId': nuuid, 'jointAccountId': nuuid}}, 'linked': bool_, 'quarantined': bool_,
    'holdingsCount': int_, 'holdingsValueMinor': {**minor, 'description': (
        'Sum of the NGN holdings ONLY, at recorded book value (minor units). Holdings in other currencies are never converted or added: '
        'when multiCurrency is true, show holdingsValueByCurrency and label this figure "NGN only".')},
    'holdingsCurrencies': {'type': 'array', 'items': str_}, 'currency': {**enum('NGN'), 'description': 'Currency of holdingsValueMinor.'},
    'holdingsValueByCurrency': {'type': 'array', 'description': 'One entry per currency held (sorted by currency).', 'items': {'type': 'object',
        'required': ['currency', 'holdingsCount', 'valueMinor'], 'properties': {'currency': str_, 'holdingsCount': int_, 'valueMinor': minor}}},
    'multiCurrency': {**bool_, 'description': 'More than one currency is held — never present a single cross-currency total.'}, 'transactionsCount': int_, 'lastTransactionAt': nts,
    'valuationStatus': enum('BOOK_VALUE_AS_RECORDED'), 'createdAt': ts, 'updatedAt': ts}}

schemas = {
    'Error': {'type': 'object', 'required': ['error'], 'properties': {'error': {'type': 'object', 'required': ['code', 'message'], 'properties': {
        'code': str_, 'message': str_, 'requestId': str_,
        'context': {'type': 'object', 'additionalProperties': True, 'description': 'Code-specific context (A3 keys documented; A2 keys unchanged).', 'properties': {
            'blockers': {'type': 'array', 'items': ref('Blocker'), 'description': 'ACCOUNT_ACTION_BLOCKED (422): every blocker that applies, as code strings.'},
            'currentVersion': {**int_, 'description': 'RESOURCE_VERSION_STALE (409) on a request: the version to reload.'},
            'status': {'type': 'string', 'description': 'RESOURCE_VERSION_STALE (409) on a decision: STALE — the request was closed.'},
            'staleReason': {'type': 'string', 'description': 'RESOURCE_VERSION_STALE (409) on a decision: the blocker / reason that closed it.'}}}}}}},
    'Meta': {'type': 'object', 'properties': {'requestId': str_}},
    'Blocker': blocker,
    'AvailableAction': action,
    'StepUpBinding': step,
    'ReasonBody': {'type': 'object', 'required': ['reason'], 'additionalProperties': False, 'properties': {'reason': reason}},
    'DeactivationBody': {'type': 'object', 'required': ['reasonCode', 'reason'], 'properties': {'reasonCode': enum(*DEACT_CODES), 'reason': reason}},
    'AccountChangeBody': {'oneOf': [
        {'type': 'object', 'title': 'UPDATE', 'required': ['change', 'reason', 'displayName'], 'additionalProperties': False, 'properties': {
            'change': enum('UPDATE'), 'reason': reason,
            'displayName': {'type': ['string', 'null'], 'minLength': 2, 'maxLength': 120, 'description': 'null clears the custom name.'}}},
        {'type': 'object', 'title': 'SUSPEND', 'required': ['change', 'reason', 'reasonCode'], 'properties': {
            'change': enum('SUSPEND'), 'reason': reason, 'reasonCode': enum(*SUSP_CODES)}},
        {'type': 'object', 'title': 'CLOSE', 'required': ['change', 'reason', 'reasonCode'], 'properties': {
            'change': enum('CLOSE'), 'reason': reason, 'reasonCode': enum(*CLOSE_CODES)}}]},
    'BankVerificationBody': {'type': 'object', 'required': ['decision', 'method', 'reference'], 'properties': {
        'decision': enum('VERIFIED', 'REJECTED'), 'method': enum(*METHODS),
        'reference': {'type': 'string', 'minLength': 3, 'maxLength': 120, 'description': 'The document or case reference checked.'},
        'note': {'type': ['string', 'null'], 'maxLength': 500}}},
    'QuarantineResolutionBody': {'type': 'object', 'required': ['resolution', 'reason'], 'properties': {
        'resolution': enum('LINK_EXISTING_ACCOUNT', 'CREATE_ACCOUNT', 'NO_ACCOUNT'), 'reason': reason,
        'accountId': {**uuid, 'description': 'Required for LINK_EXISTING_ACCOUNT; forbidden otherwise.'}}},
    'InvestorItem': investor_item,
    'InvestorPage': page_of('InvestorItem'),
    'InvestorDetail': {'allOf': [ref('InvestorItem'), {'type': 'object', 'required': ['version', 'etag', 'availableActions'], 'properties': {
        'version': int_, 'etag': str_, 'emailVerified': bool_,
        'accounts': {'type': 'array', 'items': {'type': 'object', 'properties': {'accountId': uuid, 'accountReference': str_,
            'accountType': enum('INDIVIDUAL', 'JOINT', 'CORPORATE'), 'status': enum(*ACCOUNT_STATUSES),
            'relationship': enum('OWNER', 'JOINT_MEMBER', 'CORPORATE_INITIATOR')}}},
        'jointAccountIds': {'type': 'array', 'items': uuid}, 'corporateAccountIds': {'type': 'array', 'items': uuid},
        'deactivation': {'type': ['object', 'null'], 'properties': {'deactivatedAt': ts, 'reasonCode': enum(*DEACT_CODES),
            'approvalRequestId': uuid, 'sessionsRevoked': int_}},
        'portfolio': {'type': ['object', 'null'], 'properties': {'portfolioId': uuid, 'linkedAccountId': nuuid, 'holdingsCount': int_, 'transactionsCount': int_}},
        'quarantine': {'type': 'array', 'items': ref('QuarantineRecord')},
        'availableActions': {'type': 'object', 'properties': {'DEACTIVATE': ref('AvailableAction')}},
        'stepUp': {'type': 'object', 'properties': {'DEACTIVATE': ref('StepUpBinding')}}}}]},
    'AccountDetail': {'type': 'object', 'required': ['accountId', 'accountReference', 'accountType', 'status', 'version', 'etag'], 'properties': {
        'accountId': uuid, 'accountReference': {'type': 'string', 'pattern': '^SF[IJC]-'}, 'accountType': enum('INDIVIDUAL', 'JOINT', 'CORPORATE'),
        'displayName': str_, 'customDisplayName': nstr, 'status': enum(*ACCOUNT_STATUSES), 'currency': str_, 'version': int_, 'etag': str_,
        'origin': enum('BACKFILL', 'QUARANTINE_RESOLUTION'),
        'owner': {'type': 'object', 'properties': {'kind': str_, 'userId': nuuid, 'jointAccountId': nuuid, 'corporateAccountId': nuuid, 'valid': bool_}},
        'kycStatus': str_,
        'jointMembers': {'type': 'array', 'items': {'type': 'object', 'properties': {'investorId': uuid, 'kycStatus': str_, 'deactivated': bool_}}},
        'deactivatedOwnerIds': {'type': 'array', 'items': uuid}, 'quarantined': bool_,
        'bankDetails': {'type': ['object', 'null'], 'description': (
            'Summary of the current bank record. Viewers without `bank-details.read` get redacted = true with bankName and accountNumberMasked null.'),
            'properties': {'bankDetailsId': uuid, 'status': enum('PENDING_VERIFICATION', 'VERIFIED', 'REJECTED', 'SUPERSEDED'), 'bankName': nstr,
            'accountNumberMasked': {'type': ['string', 'null'], 'pattern': '^[*]{6}[0-9]{4}$'}, 'redacted': bool_, 'matchesSource': bool_, 'verifiedAt': nts}},
        'portfolio': {'type': ['object', 'null'], 'properties': {'portfolioId': uuid, 'holdingsCount': int_}},
        'lifecycle': {'type': 'object', 'properties': {k: (nts if k.endswith('At') else nuuid) for k in [
            'kycClearedAt', 'activatedAt', 'activationApprovalId', 'suspendedAt', 'suspensionApprovalId', 'closedAt', 'closureApprovalId', 'lastChangeApprovalId']}},
        'createdAt': ts, 'updatedAt': ts,
        'availableActions': {'type': 'object', 'properties': {k: ref('AvailableAction') for k in ['ACTIVATE', 'UPDATE', 'SUSPEND', 'CLOSE', 'BANK_DETAILS_CHANGE']}},
        'stepUp': {'type': 'object', 'description': ('Keyed by APPROVAL ACTION (not by the availableActions key): ACTIVATE → ACCOUNT_ACTIVATE, '
            'UPDATE → ACCOUNT_AMEND, SUSPEND → ACCOUNT_SUSPEND, CLOSE → ACCOUNT_CLOSE, BANK_DETAILS_CHANGE → BANK_DETAILS_CHANGE.'), 'properties': {k: ref('StepUpBinding') for k in [
            'ACCOUNT_ACTIVATE', 'ACCOUNT_AMEND', 'ACCOUNT_SUSPEND', 'ACCOUNT_CLOSE', 'BANK_DETAILS_CHANGE']}},
        'pendingRequests': {'type': 'array', 'items': {'type': 'object', 'properties': {'approvalRequestId': uuid, 'action': str_, 'createdAt': ts}}}}},
    'BankRecord': bank_record,
    'BankDetails': {'type': 'object', 'properties': {
        'accountId': uuid, 'accountReference': str_, 'accountStatus': enum(*ACCOUNT_STATUSES), 'accountVersion': {**int_, 'description': 'Account version — the If-Match / step-up targetVersion of a BANK_DETAILS_CHANGE request.'},
        'current': {'oneOf': [ref('BankRecord'), {'type': 'null'}]},
        'history': {'type': 'array', 'items': ref('BankRecord')},
        'source': {'type': 'object', 'required': ['state'], 'description': (
            'The investor\'s CURRENT bank-details source, read-only and masked: OK (approved and complete), MISSING, INCOMPLETE, NOT_APPROVED '
            '(KYC / corporate application not approved), UNAVAILABLE (cannot be read now — reason; JOINT_BANK_SOURCE_NOT_SUPPORTED for joint accounts). '
            'BANK_DETAILS_CHANGE availability follows it: MISSING → BANK_DETAILS_MISSING, INCOMPLETE → BANK_SOURCE_INCOMPLETE, NOT_APPROVED → '
            'BANK_SOURCE_NOT_APPROVED, UNAVAILABLE → BANK_SOURCE_UNAVAILABLE / JOINT_BANK_SOURCE_NOT_SUPPORTED.'),
            'properties': {'state': enum('OK', 'MISSING', 'INCOMPLETE', 'NOT_APPROVED', 'UNAVAILABLE'), 'source': enum('INDIVIDUAL_KYC', 'CORPORATE_PROFILE'),
            'sourceVersion': int_, 'bankName': str_, 'accountNumberMasked': {'type': 'string', 'pattern': '^[*]{6}[0-9]{4}$'}, 'matchesCurrent': bool_,
            'reason': enum('JOINT_BANK_SOURCE_NOT_SUPPORTED', 'OWNER_INVALID', 'KYC_ENCRYPTION_UNAVAILABLE', 'KYC_ENVELOPE_INCOMPLETE', 'KYC_DECRYPT_FAILED',
                           'CORPORATE_ENCRYPTION_UNAVAILABLE', 'CORPORATE_DECRYPT_FAILED')}},
        'availableActions': {'type': 'object', 'properties': {'BANK_DETAILS_CHANGE': ref('AvailableAction')}},
        'stepUp': {'type': 'object', 'properties': {'BANK_DETAILS_CHANGE': ref('StepUpBinding')}}}},
    'QuarantineRecord': quarantine,
    'QuarantinePage': page_of('QuarantineRecord'),
    'PortfolioItem': portfolio_item,
    'PortfolioPage': page_of('PortfolioItem'),
    'PortfolioDetail': {'allOf': [ref('PortfolioItem'), {'type': 'object', 'properties': {
        'readOnly': {'type': 'boolean', 'enum': [True]},
        'holdings': {'type': 'array', 'maxItems': 200, 'items': {'type': 'object', 'properties': {'holdingId': uuid, 'instrumentLabel': str_,
            'quantity': nstr, 'valueMinor': minor, 'currency': str_, 'asOf': ts}}},
        'transactions': {'type': 'object', 'properties': {'items': {'type': 'array', 'items': {'type': 'object', 'properties': {
            'transactionId': uuid, 'type': str_, 'status': str_, 'amountMinor': minor, 'currency': str_, 'description': nstr, 'occurredAt': ts}}},
            'page': int_, 'pageSize': int_, 'total': int_}},
        'quarantine': {'type': 'array', 'items': ref('QuarantineRecord')}}}]},
    'ApprovalRequest': a2_approval_request(),
}
err_desc = {400: 'VALIDATION_FAILED (also unknown query parameters / unexpected body fields) / IDEMPOTENCY_KEY_REQUIRED',
            401: 'UNAUTHENTICATED (no/expired session)',
            403: 'FORBIDDEN (missing permission, including the change-specific permission) / CSRF_REJECTED / STEP_UP_REQUIRED / STEP_UP_INVALID / SELF_APPROVAL_FORBIDDEN (bank verifier not independent)',
            404: 'NOT_FOUND (also the generic unknown-route 404 for unsigned/invalid BFF calls or a disabled admin API)',
            409: 'RESOURCE_VERSION_STALE (If-Match differs; context.currentVersion) / APPROVAL_ALREADY_PENDING (one open request per target and action). Decisions on A3 requests use the unchanged A2 approvals endpoints, where a request that went stale answers 409 RESOURCE_VERSION_STALE and an expired one 409 APPROVAL_EXPIRED (see the A2 contract).',
            422: 'ACCOUNT_ACTION_BLOCKED (context.blockers: Blocker[]) / IDEMPOTENCY_KEY_REUSED',
            428: 'PRECONDITION_REQUIRED (required If-Match missing or unparsable)',
            503: 'FEATURE_UNAVAILABLE (context.feature, e.g. INVESTOR_ACCOUNTS) — returned after authentication (session + CSRF) and before the permission check when ADMIN_INVESTOR_ACCOUNTS_ENABLED is not exactly approved-v1 (unset = off, the default) or ADMIN_STAFF_GOVERNANCE_ENABLED is not approved-v1'}
responses = {f'E{c}': {'description': d, 'content': {'application/json': {'schema': ref('Error')}}} for c, d in err_desc.items()}
params = {
    'IdempotencyKey': {'name': 'Idempotency-Key', 'in': 'header', 'required': True, 'schema': {'type': 'string', 'pattern': '^[A-Za-z0-9_-]{16,64}$'},
        'description': 'Fresh random key per user intent; reuse it ONLY to retry the same body.'},
    'IfMatch': {'name': 'If-Match', 'in': 'header', 'required': True, 'schema': {'type': 'string', 'example': '"1"'}, 'description': 'The `etag` (quoted version) the user saw.'},
    'IfMatchOptional': {'name': 'If-Match', 'in': 'header', 'required': False, 'schema': {'type': 'string', 'example': '"1"'},
        'description': 'Optional account `etag`; when absent the current account version is bound.'},
    'StepUp': {'name': 'X-SF-Step-Up', 'in': 'header', 'required': True, 'schema': {'type': 'string'}, 'description': 'Single-use step-up token bound to operation/target/version/body digest.'},
    'CsrfToken': {'name': 'X-CSRF-Token', 'in': 'header', 'required': True, 'schema': {'type': 'string'}, 'description': 'Echo of the __Host-sf_admin_csrf cookie.'},
    'Page': {'name': 'page', 'in': 'query', 'schema': {'type': 'integer', 'minimum': 1, 'default': 1}},
    'PageSize': {'name': 'pageSize', 'in': 'query', 'schema': {'type': 'integer', 'minimum': 1, 'maximum': 100, 'default': 25}},
}
doc = {
    'openapi': '3.1.0',
    'info': {'title': 'Starfetch Admin API — Phase A3 investor & account management (IMPLEMENTED, NOT DEPLOYED)', 'version': '1.1.0-a3c',
        'summary': 'Investors, investment accounts, bank details, backfill quarantine and read-only portfolios.',
        'description': ('Companion to ADMIN_A1_OPENAPI.yaml and ADMIN_A2_GOVERNANCE_OPENAPI.yaml (all transport rules apply unchanged: BFF HMAC '
            'signing, X-Request-ID, CSRF cookie echo, `{data}` / `{error}` envelopes, Cache-Control: no-store, UTC timestamps).\n\n'
            '* Every A3 route answers 503 FEATURE_UNAVAILABLE (after authentication) unless BOTH ADMIN_INVESTOR_ACCOUNTS_ENABLED=approved-v1 and '
            'ADMIN_STAFF_GOVERNANCE_ENABLED=approved-v1. GET /governance/capabilities reports the A3 actions with feature ENABLED/UNAVAILABLE.\n'
            '* Every mutation is a maker REQUEST (202 + PENDING approval). Decisions happen ONLY in the A2 Approval Center '
            '(POST /approvals/{id}/approve|reject). Standard requests retain independent approval and verification; the explicitly recorded '
            'SUPER_ADMIN_SINGLE_ACTOR_V1 path is conditional on an active Super Admin maker and the full-authority release gate. '
            'The single direct action is bank-detail verification (200).\n'
            '* Approval actions: INVESTOR_DEACTIVATE, ACCOUNT_ACTIVATE, ACCOUNT_AMEND, ACCOUNT_SUSPEND, ACCOUNT_CLOSE, BANK_DETAILS_CHANGE, '
            'ACCOUNT_QUARANTINE_RESOLVE. Target types: investor_user, investment_account, account_quarantine, bank_account_record.\n'
            '* Business-rule refusals are 422 ACCOUNT_ACTION_BLOCKED with context.blockers; the same blockers are pre-computed in '
            'availableActions so the UI can disable buttons before the user tries. A blocker is a CODE STRING (string union `Blocker`), '
            'never an object. Labels: `x-starfetch-blocker-labels` (deterministic English, generated from the runtime constants); unknown '
            'codes → `x-starfetch-blocker-fallback-label`.\n'
            '* Step-up bindings are returned ready to use: InvestorDetail.stepUp.DEACTIVATE; AccountDetail.stepUp keyed by approval action '
            '(ACCOUNT_ACTIVATE, ACCOUNT_AMEND, ACCOUNT_SUSPEND, ACCOUNT_CLOSE, BANK_DETAILS_CHANGE — availableActions uses ACTIVATE, UPDATE, '
            'SUSPEND, CLOSE, BANK_DETAILS_CHANGE); BankDetails.stepUp.BANK_DETAILS_CHANGE; BankRecord.verify.stepUp; QuarantineRecord.stepUp.RESOLVE. '
            'payloadHash = SHA-256 of the exact body bytes you will send (the signed request bytes are not re-serialized).\n'
            '* Multi-currency: amounts are never added across currencies. Portfolio holdingsValueMinor is NGN only (see '
            'holdingsValueByCurrency / multiCurrency); quarantine sums are in totalsCurrency (MIXED / NONE → read totalsByCurrency).\n'
            '* Amounts are integer minor units as strings. Bank account numbers are masked (last four digits only).\n'
            '* Portfolios are read-only. Lists return {items, page, pageSize, total} inside `data`.\n'
            '* Parity with the controller is enforced by src/modules/admin/investor-accounts/admin-a3-openapi-parity.spec.ts.'),
        'license': {'name': 'Proprietary — Starfetch Invest Ltd', 'identifier': 'LicenseRef-Proprietary'}},
    'servers': [{'url': 'https://starfetch-api.vercel.app/api/v1/admin', 'description': 'Production backend — A3 not deployed. Do not use for integration testing.'}],
    'tags': [{'name': n} for n in ['Investors', 'Accounts', 'Bank details', 'Account quarantine', 'Portfolios (read-only)']],
    'security': SEC,
    'paths': paths,
    'components': {
        'securitySchemes': {
            'bffSignature': {'type': 'apiKey', 'in': 'header', 'name': 'X-SF-Admin-Signature', 'description': 'See ADMIN_A1_OPENAPI.yaml (SF-ADMIN-HMAC-V1).'},
            'bffKeyId': {'type': 'apiKey', 'in': 'header', 'name': 'X-SF-Admin-Key-Id'},
            'staffSession': {'type': 'apiKey', 'in': 'cookie', 'name': '__Host-sf_admin_session'}},
        'parameters': params, 'responses': responses, 'schemas': schemas},
    'x-starfetch-blocker-labels': BLOCKER_LABELS,
    'x-starfetch-blocker-fallback-label': BLOCKER_FALLBACK_LABEL,
}

a3_details_keys = {'accountReference': str_, 'ownerKind': enum('INDIVIDUAL', 'JOINT', 'CORPORATE'), 'change': enum('UPDATE', 'SUSPEND', 'CLOSE'),
    'fromStatus': enum(*ACCOUNT_STATUSES), 'toStatus': enum(*ACCOUNT_STATUSES), 'reasonCode': str_, 'displayName': nstr, 'previousDisplayName': nstr,
    'bankName': str_, 'accountNumberMasked': {'type': 'string', 'pattern': '^\\*{6}[0-9]{4}$'}, 'source': enum('INDIVIDUAL_KYC', 'CORPORATE_PROFILE'),
    'resolution': enum('LINK_EXISTING_ACCOUNT', 'CREATE_ACCOUNT', 'NO_ACCOUNT'), 'linkAccountReference': str_, 'subjectKind': str_}
schemas['A3ApprovalDetails'] = {'type': 'object', 'required': ['action'], 'description': (
    'The `details` object of an A2 Approval Center request (GET /approvals, GET /approvals/{id}) for an A3 action: the action plus the '
    'safe summary fields of the stored payload (masked / reference values only — never a full account number, a digest or a source id).'),
    'properties': {'action': enum(*A3_ACTIONS), **a3_details_keys}}

class NoAlias(yaml.SafeDumper):
    def ignore_aliases(self, data): return True
with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
    f.write('# GENERATED by docs/admin/tools/gen-a3-openapi.py — edit the generator, not this file.\n')
    yaml.dump(doc, f, Dumper=NoAlias, sort_keys=False, allow_unicode=True, width=140)
import json
with open(OUT[:-5] + '.json' if OUT.endswith('.yaml') else OUT + '.json', 'w', encoding='utf-8', newline='\n') as f:
    json.dump(doc, f, indent=1, ensure_ascii=False)
    f.write('\n')
print('paths', len(paths), 'operations', sum(len(v) for v in paths.values()))
