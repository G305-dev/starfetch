#!/usr/bin/env python3
"""Generates docs/admin/ADMIN_A4_A5_OPENAPI.yaml and the IDENTICAL .json (same document, two encodings) for the combined
Phase A4 (products, investment instructions, maturities) + Phase A5 (transactions, ledger, statements, reconciliation)
admin API, from ONE operation table. Blockers and labels are read from the runtime constants
(src/modules/admin/a4a5/a4a5.constants.ts); the action matrix is emitted as `x-starfetch-action-matrix`.
Kept in sync with the controllers and constants by src/modules/admin/a4a5/admin-a4a5-openapi-parity.spec.ts.

    python3 docs/admin/tools/gen-a4a5-openapi.py docs/admin/ADMIN_A4_A5_OPENAPI.yaml [--version X] [--stage LABEL]
"""
import copy, json, os, re, sys
import yaml

args = sys.argv[1:]
OUT = args[0]
VERSION = args[args.index('--version') + 1] if '--version' in args else '1.0.0-a4a5'
STAGE = args[args.index('--stage') + 1] if '--stage' in args else 'IMPLEMENTED, NOT DEPLOYED'
HERE = os.path.dirname(os.path.abspath(__file__))
CONST = os.path.join(HERE, '..', '..', '..', 'src', 'modules', 'admin', 'a4a5', 'a4a5.constants.ts')
_src = open(CONST, encoding='utf-8').read()
_LINE = re.compile(r"""^\s+([A-Z0-9_]+): (?:'([^']*)'|"([^"]*)"),\s*$""")


def _block(name):
    """Reads `export const NAME ... = { KEY: 'value', ... }` from the runtime constants (single source of truth)."""
    m = re.search(r'export const ' + name + r'[^=]*= \{\n(.*?)\n\}', _src, re.S)
    if not m:
        raise SystemExit('cannot read ' + name + ' from a4a5.constants.ts')
    out = {}
    for line in m.group(1).split('\n'):
        mm = _LINE.match(line)
        if not mm:
            raise SystemExit('unparsable line in ' + name + ': ' + line)
        out[mm.group(1)] = mm.group(2) if mm.group(2) is not None else mm.group(3)
    return out


def _list(name):
    m = re.search(r'export const ' + name + r' = \[([^\]]*)\] as const;', _src)
    if not m:
        raise SystemExit('cannot read list ' + name)
    return re.findall(r"'([^']*)'", m.group(1))


def _actions():
    m = re.search(r'export const A4A5_APPROVAL_ACTIONS = \{\n(.*?)\n\} as const;', _src, re.S)
    out = {}
    for line in m.group(1).split('\n'):
        mm = re.match(r"^\s+([A-Z_]+): \{ maker: '([^']+)', checker: '([^']+)', targetType: '([^']+)', feature: '([^']+)', independentOf: \[([^\]]*)\], policies: \[([^\]]*)\], effect: '([^']*)' \},$", line)
        if not mm:
            raise SystemExit('unparsable action line: ' + line)
        out[mm.group(1)] = {'maker': mm.group(2), 'checker': mm.group(3), 'targetType': mm.group(4), 'feature': mm.group(5),
                            'independentOf': re.findall(r"'([^']*)'", mm.group(6)), 'policies': re.findall(r"'([^']*)'", mm.group(7)),
                            'effect': mm.group(8)}
    return out


def _policies():
    m = re.search(r'export const A4A5_POLICY_REGISTER = \{\n(.*?)\n\} as const;', _src, re.S)
    out = {}
    for line in m.group(1).split('\n'):
        mm = re.match(r"^\s+'(POL-\d\d)': \{ status: '([A-Z_]+)', owner: '([^']+)', source: '([^']*)', title: '(.*)' \},$", line)
        if not mm:
            raise SystemExit('unparsable policy line: ' + line)
        out[mm.group(1)] = {'status': mm.group(2), 'owner': mm.group(3), 'source': mm.group(4) or None, 'title': mm.group(5)}
    return out


def _transitions():
    m = re.search(r'export const A4A5_TRANSITIONS = \[\n(.*?)\n\] as const;', _src, re.S)
    out = []
    for line in m.group(1).split('\n'):
        mm = re.match(r"^\s+\{ subject: '([a-z_]+)', via: '([A-Z_]+)', from: \[([^\]]*)\], to: '([A-Z_ |]+)', note: '([^']*)' \},$", line)
        if not mm:
            raise SystemExit('unparsable transition line: ' + line)
        out.append({'subject': mm.group(1), 'via': mm.group(2), 'from': re.findall(r"'([^']*)'", mm.group(3)), 'to': mm.group(4), 'note': mm.group(5)})
    return out


TRANSITIONS = _transitions()
BLOCKERS = list(_block('BLOCKERS').keys())
BLOCKER_LABELS = _block('BLOCKER_LABELS')
BLOCKER_FALLBACK_LABEL = re.search(r"export const BLOCKER_FALLBACK_LABEL = '([^']*)'", _src).group(1)
if sorted(BLOCKER_LABELS) != sorted(BLOCKERS):
    raise SystemExit('BLOCKER_LABELS must label every blocker exactly once')
ACTIONS = _actions()
POLICIES = _policies()
L = {n: _list(n) for n in ['SOLUTION_CODES', 'PRODUCT_STATUSES', 'TERM_STATUSES', 'ELIGIBLE_ACCOUNT_TYPES', 'INVESTMENT_STATUSES',
                           'VALUATION_STATUSES', 'MATURITY_STATUSES', 'TRANSACTION_TYPES', 'TRANSACTION_STATUSES', 'SETTLEMENT_OUTCOMES',
                           'SETTLEMENT_METHODS', 'SETTLEMENT_FAILURE_CODES', 'STATEMENT_STATUSES', 'LINE_DIRECTIONS', 'LINE_MATCH_STATUSES',
                           'RECONCILIATION_STATUSES', 'RECONCILIATION_REASONS', 'RECONCILIATION_RESOLUTIONS', 'JOURNAL_SOURCE_TYPES',
                           'ENTRY_DIRECTIONS', 'AVAILABLE_ACTION_STATES', 'SUPPORTED_CURRENCIES', 'A4A5_PROPOSED_PERMISSION_KEYS',
                           'ADJUSTMENT_ALLOWED_ACCOUNTS', 'A4A5_TARGET_TYPES', 'FUNDING_RELEASE_REASONS',
                           'REVERSAL_REASONS', 'ADJUSTMENT_REASONS', 'INTEREST_PAYMENT_FREQUENCIES', 'ROLLOVER_OPTIONS',
                           'CONSENT_METHODS', 'REDEMPTION_TYPES', 'WHT_BASES', 'A4A5_THREE_PERSON_ACTIONS', 'INTEREST_PERIOD_STATUSES',
                           'INTEREST_SCHEDULE_ENTRY_STATES', 'SUPPORTED_INTEREST_PAYMENT_FREQUENCIES', 'DAY_COUNT_CONVENTIONS', 'ROUNDING_MODES']}
THREE = L['A4A5_THREE_PERSON_ACTIONS']


def _decisions():
    m = re.search(r'export const A4A5_DECISIONS = \[\n(.*?)\n\] as const;', _src, re.S)
    out = []
    for line in m.group(1).split('\n'):
        mm = re.match(r"^\s+\{ id: '(DEC-\d)', recorded: '([0-9-]+)', source: '([^']+)', items: \[(.*)\] \},$", line)
        if not mm:
            raise SystemExit('unparsable decision line: ' + line)
        out.append({'id': mm.group(1), 'recorded': mm.group(2), 'source': mm.group(3), 'items': re.findall(r"'([^']*)'", mm.group(4))})
    return out


DECISIONS = _decisions()
_CP = re.search(r'export const CALCULATION_POLICIES = \{\n(.*?)\n\} as const;', _src, re.S).group(1)
CALC_POLICY_TABLE = {k: {'status': st, 'dayCount': dc, 'rounding': rd} for k, st, dc, rd in re.findall(
    r"^  ([A-Z0-9_]+): \{\n    status: '([A-Z_]+)',\n    dayCount: '([A-Z0-9_]+)',\n    rounding: '([A-Z_]+)',", _CP, re.M)}
DEFAULT_CALC = re.search(r"export const DEFAULT_CALCULATION_POLICY = '([A-Z0-9_]+)'", _src).group(1)
LIMITS = {k: int(v) for k, v in re.findall(r'^\s+([a-zA-Z]+): (\d+),$', re.search(r'export const A4A5_LIMITS = \{\n(.*?)\n\} as const;', _src, re.S).group(1), re.M)}
LEDGER_CODES = re.findall(r"^\s+'(\d{4})': \{ name:", _src, re.M)
def _keys(name):
    m = re.search(r'export const ' + name + r'[^=]*= \{\n(.*?)\n\} as const;', _src, re.S)
    if not m:
        raise SystemExit('cannot read ' + name)
    return re.findall(r'^  ([A-Z][A-Z0-9_]+): \{$', m.group(1), re.M)


CALC_POLICIES = _keys('CALCULATION_POLICIES')
WHT_CODES = _keys('WHT_POLICIES')
if not CALC_POLICIES or not WHT_CODES:
    raise SystemExit('no calculation / WHT policies read')
if sorted(CALC_POLICY_TABLE) != sorted(CALC_POLICIES):
    raise SystemExit('calculation policy table unreadable')
ROUTE_ACTIONS = {k: re.findall(r"'([A-Z_]+)'", v) for k, v in re.findall(r"^\s+([a-z]+): \[([^\]]*)\],$", re.search(r'export const A4A5_ROUTE_ACTIONS = \{\n(.*?)\n\} as const;', _src, re.S).group(1), re.M)}

# ── primitives ─────────────────────────────────────────────────────────────────────────────────────────────────────
uuid = {'type': 'string', 'format': 'uuid'}
nuuid = {'type': ['string', 'null'], 'format': 'uuid'}
str_ = {'type': 'string'}
nstr = {'type': ['string', 'null']}
ts = {'type': 'string', 'format': 'date-time', 'description': 'UTC ISO-8601'}
nts = {'type': ['string', 'null'], 'format': 'date-time', 'description': 'UTC ISO-8601 or null'}
date = {'type': 'string', 'pattern': r'^\d{4}-\d{2}-\d{2}$', 'description': 'Calendar date YYYY-MM-DD'}
ndate = {'type': ['string', 'null'], 'pattern': r'^\d{4}-\d{2}-\d{2}$', 'description': 'Calendar date YYYY-MM-DD or null'}
int_ = {'type': 'integer'}
nint = {'type': ['integer', 'null']}
bool_ = {'type': 'boolean'}
amount_pattern = r'^[1-9][0-9]{0,%d}$' % (LIMITS['amountMaxDigits'] - 1)
minor_pos = {'type': 'string', 'pattern': amount_pattern,
             'description': f'Positive integer amount in minor units (kobo for NGN) as a decimal STRING, 1 to {LIMITS["amountMaxDigits"]} digits. Never a JSON number.'}
minor = {'type': 'string', 'pattern': r'^(0|-?[1-9][0-9]*)$', 'description': 'Integer amount in minor units as a decimal string (sign only where documented).'}
nminor = {'type': ['string', 'null'], 'pattern': r'^(0|-?[1-9][0-9]*)$', 'description': 'Integer minor units as a string; null = not measured / not available (never zero).'}
currency = {'type': 'string', 'pattern': '^[A-Z]{3}$', 'description': 'ISO 4217 code. New A4/A5 records accept NGN only.'}
new_currency = {'type': 'string', 'enum': L['SUPPORTED_CURRENCIES'], 'description': 'Only NGN is accepted for new records (CURRENCY_NOT_SUPPORTED otherwise).'}
reason = {'type': 'string', 'minLength': 8, 'maxLength': 2000, 'description': 'Trimmed; 8–2000 characters. Shown to the checker.'}
enum = lambda *v: {'type': 'string', 'enum': list(v)}
ref = lambda n: {'$ref': f'#/components/schemas/{n}'}
etag = {'type': 'string', 'pattern': r'^"[0-9]+"$', 'description': 'Quoted version, e.g. "3". Send it back as If-Match.'}
version = {'type': 'integer', 'minimum': 0, 'description': 'Monotonic version of the mutable resource.'}
safe_ref = {'type': 'string', 'minLength': LIMITS['referenceMin'], 'maxLength': LIMITS['referenceMax'], 'pattern': r'^[A-Za-z0-9][A-Za-z0-9/_.: -]*$'}
masked = {'type': ['string', 'null'], 'pattern': r'^\*+[A-Za-z0-9]{1,4}$', 'description': 'Masked reference: asterisks + last ≤4 characters. The full reference is never stored or returned.'}

H = {
    'idem': {'$ref': '#/components/parameters/IdempotencyKey'},
    'ifm': {'$ref': '#/components/parameters/IfMatch'},
    'stepup': {'$ref': '#/components/parameters/StepUp'},
    'csrf': {'$ref': '#/components/parameters/CsrfToken'},
    'page': {'$ref': '#/components/parameters/Page'},
    'pageSize': {'$ref': '#/components/parameters/PageSize'},
}
pathp = lambda n: {'name': n, 'in': 'path', 'required': True, 'schema': uuid}
qp = lambda n, schema, d=None: {'name': n, 'in': 'query', 'required': False, 'schema': schema, **({'description': d} if d else {})}
E = lambda *codes: {str(c): {'$ref': f'#/components/responses/E{c}'} for c in codes}
SEC = [{'bffSignature': [], 'bffKeyId': [], 'staffSession': []}]
FEATURE_OF_TAG = {'Products': 'PRODUCTS_INVESTMENTS', 'Investments': 'PRODUCTS_INVESTMENTS', 'Maturities': 'PRODUCTS_INVESTMENTS',
                  'Transactions': 'FINANCIAL_LEDGER', 'Finance — ledger': 'FINANCIAL_LEDGER', 'Finance — statements & reconciliation': 'FINANCIAL_LEDGER',
                  'Finance — adjustments': 'FINANCIAL_LEDGER', 'Governance — capabilities': 'NONE', 'Interest periods': 'PRODUCTS_INVESTMENTS',
                  'Money-flow verification': 'FINANCIAL_LEDGER'}


def ok(schema_ref, desc='OK', status='200'):
    return {status: {'description': desc, 'content': {'application/json': {'schema': {
        'type': 'object', 'required': ['data', 'meta'], 'additionalProperties': False,
        'properties': {'data': ref(schema_ref), 'meta': ref('Meta')}}}}}}


def body(schema_ref):
    return {'required': True, 'content': {'application/json': {'schema': ref(schema_ref)}}}


def op(tag, oid, summary, perm, desc, params, responses, request=None, actions=None):
    o = {'tags': [tag], 'summary': summary, 'operationId': oid, 'description': desc, 'security': SEC,
         'x-starfetch-permission': perm, 'x-starfetch-feature': FEATURE_OF_TAG[tag], 'parameters': list(params), 'responses': responses}
    if request:
        o['requestBody'] = body(request)
    if actions:
        o['x-starfetch-approval-actions'] = list(actions)
    return o


def get(tag, oid, summary, perm, data, params=(), extra=''):
    return op(tag, oid, summary, perm, f'Requires `{perm}`. Read-only.' + extra, params, {**ok(data), **E(400, 401, 403, 404, 503)})


def list_get(tag, oid, summary, perm, data, filters, extra=''):
    return get(tag, oid, summary, perm, data, [H['page'], H['pageSize'], *filters],
               ' Unknown query parameters → 400 VALIDATION_FAILED. Deterministic order (newest first, then id).' + extra)


def maker(tag, oid, summary, route_perm, family, req, params, extra=''):
    acts = ROUTE_ACTIONS[family]
    lines = '; '.join(f'`{a}` → maker `{ACTIONS[a]["maker"]}`' for a in acts)
    desc = (f'Maker request ({", ".join(acts)}). Route permission `{route_perm}`; the service then requires the action-specific maker '
            f'permission ({lines}) — 403 FORBIDDEN with context.requiredPermission otherwise. Creates a PENDING request in the A2 Approval '
            'Center and returns **202** with the unchanged A2 ApprovalRequest view; NOTHING changes until a different eligible person '
            'approves it with POST /approvals/{id}/approve (If-Match = request etag, step-up governance.approve). Step-up for this request: '
            'operation `governance.request.<ACTION>`, the target type of the action, the target id (path), the target `version` (= If-Match '
            'without quotes) and the SHA-256 of these exact body bytes — use the ready `stepUp.<ACTION>` binding of the detail. Blockers are '
            're-checked on approval (a blocker or a moved version closes the request STALE: 409). Same maker + same Idempotency-Key + same '
            'body → the original request (202); different body → 422 IDEMPOTENCY_KEY_REUSED. One PENDING request per action and target '
            '(409 APPROVAL_ALREADY_PENDING). ' + extra)
    return op(tag, oid, summary, route_perm, desc, list(params) + [H['csrf'], H['idem'], H['ifm'], H['stepup']],
              {**ok('ApprovalRequest', 'Accepted — PENDING approval request created (or idempotent replay)', '202'),
               **E(400, 401, 403, 404, 409, 422, 428, 503)}, req, acts)


paths = {
    # ── A2 transport, documented for 0.4.0 (Emmanuel finding 4) ──
    '/governance/capabilities': {'get': op(
        'Governance — capabilities', 'getCapabilities', 'Viewer, feature state (with dependencies) and collection-level direct actions',
        'NONE (any authenticated staff session; self-service)',
        'Always answers 200 for an authenticated session (even with every feature off — it is how the UI learns what is off). No CSRF, no '
        'idempotency (read). `features`: each feature with `state` and `dependsOn`; INVESTMENT_LIFECYCLE = PRODUCTS_INVESTMENTS AND '
        'FINANCIAL_LEDGER (funding verification, booking, maturity settlement, redemption, rollover post to the ledger). `directActions`: '
        'actions that have no target yet (create / prepare / import) — drive the "New …" buttons from `state`, never from role names. '
        '`actions`: every approval action (A2, A3, A4/A5) with request/decide flags. `viewer`: the signed-in staff identity and roles.',
        [], {**ok('Capabilities'), **E(401)})},
    # ── A4 products ──
    '/products': {
        'get': list_get('Products', 'listProducts', 'List products', 'products.read', 'ProductPage', [
            qp('q', {'type': 'string', 'minLength': LIMITS['searchMin'], 'maxLength': LIMITS['searchMax']}, 'Name or exact product reference.'),
            qp('status', enum(*L['PRODUCT_STATUSES'])), qp('solutionCode', enum(*L['SOLUTION_CODES']))]),
        'post': op('Products', 'createProduct', 'Create a DRAFT product with its first DRAFT term version (no step-up, no approval)', 'products.draft',
                   'Requires `products.draft`. Creates a product (status DRAFT, version 1) and term version 1 (DRAFT). Nothing is offered to anyone '
                   'until PRODUCT_APPROVE and PRODUCT_PUBLISH are approved by a different person. Idempotency-Key required (same key + same body → '
                   'the same product, 201; different body → 422 IDEMPOTENCY_KEY_REUSED). Terms are validated (TERMS_INCOMPLETE etc. → 422 '
                   'ACTION_BLOCKED) but never invented: synthetic values are for synthetic environments only.',
                   [H['csrf'], H['idem']], {**ok('ProductDetail', 'Created', '201'), **E(400, 401, 403, 422, 503)}, 'ProductCreateBody'),
    },
    '/products/{productId}': {'get': get('Products', 'getProduct', 'Product detail with draft / published / all term versions and available actions',
                                         'products.read', 'ProductDetail', [pathp('productId')])},
    '/products/{productId}/draft': {'patch': op(
        'Products', 'updateProductDraft', 'Change a DRAFT product (name and/or the DRAFT term version) — 200', 'products.draft',
        'Requires `products.draft`. Only while the product is DRAFT (otherwise 422 ACTION_BLOCKED [PRODUCT_NOT_DRAFT]); approved term versions '
        'are immutable (database-enforced). If-Match = product etag (missing → 428, stale → 409). `terms` replaces the whole draft term '
        'version (same id; contentHash recomputed). Idempotency-Key required (same key + same body → the original result; different body → 422 '
        'IDEMPOTENCY_KEY_REUSED). No step-up: a draft changes nothing anyone can invest in.',
        [pathp('productId'), H['csrf'], H['idem'], H['ifm']], {**ok('ProductDetail'), **E(400, 401, 403, 404, 409, 422, 428, 503)}, 'ProductDraftPatchBody')},
    '/products/{productId}/change-requests': {'post': maker('Products', 'requestProductChange', 'Request PRODUCT_APPROVE / PUBLISH / DEACTIVATE / TERMS_CHANGE',
                                                            'products.read', 'product', 'ProductChangeBody', [pathp('productId')],
                                                            'targetType `product`; If-Match = product etag.')},
    # ── A4 investments ──
    '/investments': {
        'get': list_get('Investments', 'listInvestments', 'List investment instructions / investments', 'investments.read', 'InvestmentPage', [
            qp('accountId', uuid, 'A3 investment account id.'), qp('productId', uuid), qp('status', enum(*L['INVESTMENT_STATUSES'])), qp('currency', currency),
            qp('q', {'type': 'string', 'minLength': LIMITS['searchMin'], 'maxLength': LIMITS['searchMax']}, 'Exact investment or account reference.')]),
        'post': op('Investments', 'createInvestment', 'Prepare a DRAFT investment instruction for an A3 account (no step-up, no money)', 'investments.prepare',
                   'Requires `investments.prepare`. Binds the instruction to the A3 investment account (accountId — never an investor user id), '
                   'the product and the EXACT published term version (productTermVersionId must be the product\'s publishedTermVersionId: '
                   'otherwise PRODUCT_TERMS_CHANGED). Eligibility (account ACTIVE, owner not deactivated, no open quarantine, KYC, verified '
                   'bank record, not JOINT, account type eligible, linked portfolio), currency and min/max are checked now and again on '
                   'every approval. Idempotency-Key required. 422 ACTION_BLOCKED with every blocker that applies.',
                   [H['csrf'], H['idem']], {**ok('InvestmentDetail', 'Created', '201'), **E(400, 401, 403, 404, 422, 503)}, 'InvestmentCreateBody'),
    },
    '/investments/{investmentId}': {'get': get('Investments', 'getInvestment', 'Investment detail: pinned terms, funding, booking, maturity, history, actions',
                                               'investments.read', 'InvestmentDetail', [pathp('investmentId')])},
    '/investments/{investmentId}/change-requests': {'post': maker(
        'Investments', 'requestInvestmentChange', 'Request INVESTMENT_APPROVE / FUNDING_VERIFY / BOOK / REDEMPTION / ROLLOVER', 'investments.read',
        'investment', 'InvestmentChangeBody', [pathp('investmentId')],
        'targetType `investment`; If-Match = investment etag. FUNDING_VERIFY, BOOK, REDEMPTION and ROLLOVER also need the financial ledger: when '
        'ADMIN_FINANCIAL_LEDGER_ENABLED is off they answer 503 FEATURE_UNAVAILABLE {feature: FINANCIAL_LEDGER} (availableActions: UNAVAILABLE + '
        'FEATURE_DEPENDENCY_UNAVAILABLE). REDEMPTION (0.4.0) needs `principalMinor` + the `quoteHash` of GET redemption-quote; ROLLOVER needs '
        '`option`, `targetTermVersionId`, recorded `consent`, `rolloverPrincipalMinor` (CUSTOM_PARTIAL_PRINCIPAL only, 0.5.0) and the `quoteHash` of GET rollover-quote. REDEMPTION and ROLLOVER are THREE-PERSON flows (0.5.0): before approval an independent verifier must record POST /money-flow-verifications (INDEPENDENT_VERIFICATION_REQUIRED otherwise); the approver must differ from maker and verifier. The server recomputes the quote under '
        'lock when the request is made AND again on approval: any difference (other day, other version, other policy) → 422 ACTION_BLOCKED '
        '[QUOTE_CHANGED] (re-quote). Production: BLOCKED until POL-16 (WHT) / POL-17 (accounts) / POL-18 (consent standard) / POL-03 / POL-08 '
        'are approved; synthetic-test-only mode exercises the full flow. One open REDEMPTION / ROLLOVER / MATURITY_SETTLEMENT per investment '
        '(CONFLICTING_REQUEST_PENDING). 0.5.0: an investment whose periodic interest was already credited cannot be redeemed early '
        '[PAID_INTEREST_PENALTY_POLICY_PENDING] until POL-25 is decided.')},
    '/investments/{investmentId}/redemption-quote': {'get': op(
        'Investments', 'getRedemptionQuote', 'Server quote for an early FULL or PARTIAL redemption (read-only)', 'investments.read',
        'Requires `investments.read`; needs BOTH flags (503 {feature} otherwise). `principalMinor` omitted → the full outstanding principal. '
        'Interest = round(principal × annualRateBps × yearFraction / 10000) on the REDEEMED principal only, start date inclusive, value date '
        '(today, UTC calendar date — POL-08) exclusive; yearFraction and round per the term calculation policy (`dayCountConvention`, '
        '`roundingMode`: 0.4.0 codes FLOOR / ACT_365, 0.5.0 codes HALF_UP with ACT_365 | ACT_360 | ACT_366_LEAP); penalty = round(interest × '
        'penaltyBps / 10000) — never on principal; tax = round(gross interest × whtRateBps / 10000) — BEFORE the penalty (DEC-2 #3); net = '
        'principal + interest − penalty − tax. Returns `quote` (null when no quote can be computed), every blocker, '
        '`canRequest` and the `quoteHash` to send with the REDEMPTION request. A quote is valid for the same calendar day, investment version '
        'and maturity version only.',
        [pathp('investmentId'), qp('principalMinor', minor_pos, 'Principal to redeem (omit = the full outstanding principal).')],
        {**ok('RedemptionQuoteResponse'), **E(400, 401, 403, 404, 503)})},
    '/investments/{investmentId}/rollover-quote': {'get': op(
        'Investments', 'getRolloverQuote', 'Server quote for a rollover at maturity into a published term version (read-only)', 'investments.read',
        'Requires `investments.read`; needs BOTH flags. Without parameters: the options the approved terms allow and the maturity figures. With '
        '`option` + `targetTermVersionId` (the CURRENT published, approved FIXED_NOTE version of an available product): new principal, cash '
        'credit, new maturity date and expected return, and the `quoteHash`. Consent is NOT part of the quote: it is recorded with the request '
        '(consent.termsContentHash must equal target.contentHash). Never automatic. 0.5.0: option CUSTOM_PARTIAL_PRINCIPAL needs '
        '`rolloverPrincipalMinor` (1 ≤ amount ≤ source principal, within the target minimum / maximum — ROLLOVER_AMOUNT_INVALID, '
        'AMOUNT_BELOW_MINIMUM, AMOUNT_ABOVE_MAXIMUM); the rest of the principal plus the remaining net interest is credited to investor cash '
        '(2010), never paid to a bank by this step. With periodic interest only the REMAINING interest (life-time − already credited) is settled.',
        [pathp('investmentId'), qp('option', enum(*L['ROLLOVER_OPTIONS'])), qp('targetTermVersionId', uuid),
         qp('rolloverPrincipalMinor', minor_pos, 'CUSTOM_PARTIAL_PRINCIPAL only: the principal to roll over (integer minor units).')],
        {**ok('RolloverQuoteResponse'), **E(400, 401, 403, 404, 503)})},
    '/investments/{investmentId}/interest-schedule': {'get': get(
        'Interest periods', 'getInterestSchedule', 'Periodic interest schedule (monthly / quarterly terms): interim periods + the final period',
        'investments.read', 'InterestSchedule', [pathp('investmentId')],
        ' 0.5.0 (DEC-2 #1, POL-19). AT_MATURITY terms → `frequency` AT_MATURITY and no entries. Interim periods are rows created when the '
        'investment was booked / rolled over; the FINAL period (last interim end → maturity) is shown with state FINAL and settles with '
        'MATURITY_SETTLEMENT / INVESTMENT_ROLLOVER. Each interim entry carries its own etag, availableActions.INTEREST_PAYMENT_SETTLEMENT and '
        'step-up binding. Figures of an unsettled entry are an ESTIMATE on today\'s outstanding principal (cumulative-difference method); '
        'the settled figures are the posted ones. Needs BOTH flags.')},
    '/interest-periods/{periodId}/change-requests': {'post': maker(
        'Interest periods', 'requestInterestPaymentSettlement', 'Request INTEREST_PAYMENT_SETTLEMENT for a due period (credits investor cash; never pays out)',
        'investments.read', 'interest', 'InterestPeriodChangeBody', [pathp('periodId')],
        'targetType `investment_interest_period`; If-Match = period etag. Needs both flags. Due (period end ≤ today, UTC business date — '
        'POL-08), every earlier period SETTLED, investment BOOKED, no conflicting redemption / rollover / maturity request. Period interest = '
        'cumulative interest from the start date to the period end − interest already credited (same for tax): rounding never drifts. '
        'THREE-PERSON: an independent verifier records POST /money-flow-verifications first; the approver differs from maker and verifier. '
        'Production BLOCKED (POL-19 detail, POL-16 tax, POL-01/02/17 accounts) until approved.')},
    '/money-flow-verifications': {'post': op(
        'Money-flow verification', 'verifyMoneyFlow', 'Record the independent verification of a pending three-person money-flow request (201)',
        'money-flows.verify',
        '0.5.0 (DEC-2 #6, POL-27): initiator → VERIFIER → approver. Applies to ' + ', '.join(THREE) + ' (VERIFICATION_NOT_APPLICABLE otherwise). '
        'The verifier independently checks the request figures, evidence and quote, then records this verification bound to the request id, '
        'the request payloadHash (`requestPayloadHash` must equal it — 409 RESOURCE_VERSION_STALE otherwise) and the target version. The '
        'verifier must not be the maker or the affected staff member (403 VERIFIER_NOT_INDEPENDENT); the later approver must differ from both '
        '(INDEPENDENT_ACTOR_REQUIRED). Insert-only, one per request (409 VERIFICATION_ALREADY_RECORDED; same Idempotency-Key + same body → the '
        'original, 201). Step-up: operation `finance.money-flow.verify`, targetType `admin_approval_request`, targetId = request id, '
        'targetVersion = request version, payloadHash = SHA-256 of the body bytes. Verification never moves money; the database refuses an '
        'approval of these actions without a matching independent verification.',
        [H['csrf'], H['idem'], H['stepup']], {**ok('MoneyFlowVerification', 'Created', '201'), **E(400, 401, 403, 404, 409, 422, 503)}, 'MoneyFlowVerificationBody')},
    '/money-flow-verifications/{approvalRequestId}': {'get': get(
        'Money-flow verification', 'getMoneyFlowVerification', 'Verification state of an approval request (required? recorded? can I verify?)',
        'finance.read', 'MoneyFlowVerificationStatus', [pathp('approvalRequestId')],
        ' `required` = the action is a three-person flow. `canVerify` + `blockers` tell the viewer whether they may verify now (permission, '
        'independence, request PENDING, not yet verified); `stepUp` is the exact binding.')},
    # ── A4 maturities ──
    '/maturities': {'get': list_get('Maturities', 'listMaturities', 'List scheduled / settled maturities', 'maturities.read', 'MaturityPage', [
        qp('dueFrom', date), qp('dueTo', date), qp('accountId', uuid), qp('status', enum(*L['MATURITY_STATUSES']))])},
    '/maturities/{maturityId}': {'get': get('Maturities', 'getMaturity', 'Maturity detail: expected vs settled values, linked investment and journal',
                                            'maturities.read', 'MaturityDetail', [pathp('maturityId')])},
    '/maturities/{maturityId}/change-requests': {'post': maker(
        'Maturities', 'requestMaturitySettlement', 'Request MATURITY_SETTLEMENT (credits investor cash; never pays out)', 'maturities.read', 'maturity',
        'MaturityChangeBody', [pathp('maturityId')],
        'targetType `investment_maturity`; If-Match = maturity etag. Needs both flags (503 {feature: FINANCIAL_LEDGER} otherwise). Settles '
        'principal + the return computed by the term version\'s calculation policy, less withholding tax (0.4.0: CR 2310, policy WHT_* of the term; '
        'production BLOCKED [TAX_POLICY_NOT_CONFIRMED] until POL-16 is confirmed) into investor cash (2010). Paying it out is a separate '
        'WITHDRAWAL with its own approval and evidence. 0.5.0: with periodic interest, every interim period must be SETTLED first '
        '[INTEREST_PERIOD_UNPAID] and the journal posts only the remaining interest / tax; THREE-PERSON flow (POST /money-flow-verifications).')},
    # ── A5 transactions ──
    '/transactions': {
        'get': list_get('Transactions', 'listTransactions', 'List deposit / withdrawal transactions', 'transactions.read', 'TransactionPage', [
            qp('accountId', uuid), qp('type', enum(*L['TRANSACTION_TYPES'])), qp('status', enum(*L['TRANSACTION_STATUSES'])), qp('currency', currency),
            qp('dateFrom', date, 'createdAt ≥ this UTC date.'), qp('dateTo', date, 'createdAt ≤ this UTC date (inclusive).'),
            qp('q', {'type': 'string', 'minLength': LIMITS['searchMin'], 'maxLength': LIMITS['searchMax']}, 'Exact transaction or account reference.')]),
        'post': op('Transactions', 'createTransaction', 'Prepare a DRAFT DEPOSIT or WITHDRAWAL (no step-up; never posts)', 'transactions.prepare',
                   'Requires `transactions.prepare`. Direction is derived from `type` by the server (DEPOSIT credits investor cash, WITHDRAWAL '
                   'debits it) — never from client input. A WITHDRAWAL pays only to the account\'s current VERIFIED A3 bank record (bound on '
                   'approval); staff never type payout details. Idempotency-Key required. 422 ACTION_BLOCKED with blockers.',
                   [H['csrf'], H['idem']], {**ok('TransactionDetail', 'Created', '201'), **E(400, 401, 403, 404, 422, 503)}, 'TransactionCreateBody'),
    },
    '/transactions/{transactionId}': {'get': get('Transactions', 'getTransaction', 'Transaction detail: approval, settlement evidence, reservation, journal, reversal',
                                                 'transactions.read', 'TransactionDetail', [pathp('transactionId')])},
    '/transactions/{transactionId}/change-requests': {'post': maker(
        'Transactions', 'requestTransactionChange', 'Request TRANSACTION_APPROVE / SETTLE / REVERSE', 'transactions.read', 'transaction',
        'TransactionChangeBody', [pathp('transactionId')],
        'targetType `financial_transaction`; If-Match = transaction etag. Approval never credits money. SETTLE with outcome SETTLED verifies '
        'the evidence and posts ONE balanced journal in the same database transaction (status POSTED); outcome FAILED posts nothing. 0.5.0: '
        'REVERSE is a THREE-PERSON flow (POST /money-flow-verifications before approval).')},
    # ── A5 finance ──
    '/finance/summary': {'get': get('Finance — ledger', 'getFinanceSummary', 'Per-currency posted ledger totals, reconciliation counts, pending policies',
                                    'finance.read', 'FinanceSummary', [], ' Totals come only from posted journal entries (no AUM, no returns, no '
                                    'fabricated metrics); currencies are never added together.')},
    '/finance/ledger': {'get': list_get('Finance — ledger', 'listJournals', 'List posted journals', 'finance.read', 'JournalPage', [
        qp('accountId', uuid, 'Journals with an entry for this A3 account.'), qp('currency', currency), qp('dateFrom', date), qp('dateTo', date),
        qp('journalReference', {'type': 'string', 'minLength': 3, 'maxLength': 40}), qp('sourceType', enum(*L['JOURNAL_SOURCE_TYPES']))])},
    '/finance/ledger/{journalId}': {'get': get('Finance — ledger', 'getJournal', 'Journal with its balanced entries and reversal lineage', 'finance.read',
                                               'JournalDetail', [pathp('journalId')])},
    '/finance/statements': {
        'get': list_get('Finance — statements & reconciliation', 'listStatements', 'List imported bank statements', 'finance.read', 'StatementPage', [
            qp('status', enum(*L['STATEMENT_STATUSES'])), qp('currency', currency), qp('dateFrom', date), qp('dateTo', date)]),
        'post': op('Finance — statements & reconciliation', 'importStatement', 'Import (stage) a bank statement — never posts to the ledger', 'finance.statement-import',
                   f'Requires `finance.statement-import`. Strict JSON only (no file upload): ≤{LIMITS["statementMaxLines"]} lines and within the '
                   'admin transport body limit (64 KiB); unknown fields → 400. The statement fingerprint (canonical content SHA-256) is unique: '
                   'the same content again → 409 STATEMENT_ALREADY_IMPORTED {statementId} (same Idempotency-Key + same body → the original, 201). '
                   'Each line gets a line fingerprint; a line already seen in another statement is stored as DUPLICATE (reconciliation EXCEPTION '
                   'DUPLICATE_STATEMENT_LINE). References are stored only as a keyed, domain-separated HMAC-SHA256 digest (server-held '
                   'ADMIN_LEDGER_REFERENCE_DIGEST_KEY, key id recorded per line; decisions D-20 rev. / CC-17 rotation) + masked tail; raw '
                   'references never reach logs or responses. Exact candidates (same reference digest, amount, currency, direction, one POSTED transaction) become CANDIDATE; '
                   'several → EXCEPTION RECONCILIATION_AMBIGUOUS (never auto-matched); none → UNMATCHED.',
                   [H['csrf'], H['idem']], {**ok('StatementDetail', 'Created', '201'), **E(400, 401, 403, 409, 422, 503)}, 'StatementImportBody'),
    },
    '/finance/statements/{statementId}': {'get': get('Finance — statements & reconciliation', 'getStatement', 'Statement summary and redacted lines (paged)',
                                                     'finance.read', 'StatementDetail', [pathp('statementId'), H['page'], H['pageSize']],
                                                     ' page/pageSize page the lines (lineNo order).')},
    '/finance/reconciliation': {'get': list_get('Finance — statements & reconciliation', 'listReconciliationItems', 'Reconciliation queue', 'finance.read',
                                                'ReconciliationPage', [qp('status', enum(*L['RECONCILIATION_STATUSES'])), qp('currency', currency),
                                                                       qp('statementId', uuid), qp('dateFrom', date), qp('dateTo', date)])},
    '/finance/reconciliation/{itemId}': {'get': get('Finance — statements & reconciliation', 'getReconciliationItem', 'Reconciliation item in context with exact candidates',
                                                    'finance.read', 'ReconciliationDetail', [pathp('itemId')])},
    '/finance/reconciliation/{itemId}/change-requests': {'post': maker(
        'Finance — statements & reconciliation', 'requestReconciliationChange', 'Request RECONCILIATION_MATCH / RESOLVE (never creates money)', 'finance.read',
        'reconciliation', 'ReconciliationChangeBody', [pathp('itemId')],
        'targetType `reconciliation_item`; If-Match = item etag. The checker must also differ from the person who imported the statement '
        '(INDEPENDENT_ACTOR_REQUIRED). A match records that a statement line and an already POSTED transaction agree exactly; it never posts.')},
    '/finance/adjustment-requests': {'post': op(
        'Finance — adjustments', 'requestLedgerAdjustment', 'Request a balanced LEDGER_ADJUSTMENT journal (202)', 'finance.adjustment.request',
        'Requires `finance.adjustment.request`; checker `finance.approve`. targetType `ledger_currency`, targetId = the currency code (e.g. '
        '`NGN`), If-Match = the per-currency adjustment version from GET /finance/summary (`adjustments[].etag`) — one PENDING adjustment per '
        'currency. Lines may use only the allowed accounts (' + ', '.join(L['ADJUSTMENT_ALLOWED_ACCOUNTS']) + '); investor accounts can never be '
        'adjusted (use a reversal). Debits must equal credits (LEDGER_UNBALANCED). On approval exactly one ADJUSTMENT journal is posted; there '
        'is no balance overwrite. Step-up `governance.request.LEDGER_ADJUSTMENT` bound to (ledger_currency, currency, version, body digest). '
        '0.5.0: THREE-PERSON flow (POST /money-flow-verifications before approval).',
        [H['csrf'], H['idem'], H['ifm'], H['stepup']],
        {**ok('ApprovalRequest', 'Accepted — PENDING approval request created (or idempotent replay)', '202'), **E(400, 401, 403, 409, 422, 428, 503)},
        'AdjustmentBody', ['LEDGER_ADJUSTMENT'])},
}

# ── schemas ────────────────────────────────────────────────────────────────────────────────────────────────────────
blocker = {**enum(*BLOCKERS), 'description': ('Blocker CODE (string union — never an object). Render with `x-starfetch-blocker-labels`; a code the '
                                               'client does not know must be shown with `x-starfetch-blocker-fallback-label` and treated as BLOCKED.')}
step = {'type': 'object', 'required': ['operation', 'targetType', 'targetId', 'targetVersion'], 'additionalProperties': False,
        'description': 'Exact binding for POST /governance/step-up (add payloadHash = SHA-256 of the exact body bytes you will send).',
        'properties': {'operation': {'type': 'string', 'pattern': r'^governance\.request\.[A-Z_]+$'}, 'targetType': enum(*L['A4A5_TARGET_TYPES']),
                       'targetId': {'type': 'string', 'minLength': 1, 'maxLength': 80}, 'targetVersion': {'type': 'integer', 'minimum': 0}}}
action = {'type': 'object', 'required': ['state', 'blockers'], 'additionalProperties': False, 'properties': {
    'state': enum(*L['AVAILABLE_ACTION_STATES']), 'requiredPermission': str_, 'checkerPermission': str_, 'approvalRequestId': uuid,
    'blockers': {'type': 'array', 'items': ref('Blocker')}},
    'description': ('Drive the button from `state`, never from role names. AVAILABLE = you may make the request now; DENIED = you lack '
                    'requiredPermission; BLOCKED = blockers apply; PENDING_APPROVAL = an open request exists (approvalRequestId); UNAVAILABLE '
                    '= the feature/dependency is off or the step does not apply to this resource. Precedence: UNAVAILABLE > PENDING_APPROVAL > '
                    'DENIED > BLOCKED > AVAILABLE.')}


def actions_of(*names, direct=()):
    return {'type': 'object', 'additionalProperties': False, 'required': list(names) + list(direct),
            'properties': {**{n: ref('AvailableAction') for n in names}, **{n: ref('AvailableAction') for n in direct}}}


def steps_of(*names):
    return {'type': 'object', 'additionalProperties': False, 'required': list(names), 'properties': {n: ref('StepUpBinding') for n in names}}


def obj(props, required=None, extra=None):
    o = {'type': 'object', 'additionalProperties': False, 'properties': props, 'required': list(props.keys()) if required is None else required}
    if extra:
        o.update(extra)
    return o


def merge(item, part):
    """Detail = list item + extra fields as ONE closed object (no allOf: additionalProperties:false parts would reject every
    object under standard JSON Schema semantics)."""
    return obj({**item['properties'], **part['properties']}, required=list(dict.fromkeys(item['required'] + part['required'])))


def page_of(item):
    return {'type': 'object', 'required': ['items', 'page', 'pageSize', 'total'], 'additionalProperties': False, 'properties': {
        'items': {'type': 'array', 'items': ref(item)}, 'page': {'type': 'integer', 'minimum': 1},
        'pageSize': {'type': 'integer', 'minimum': 1, 'maximum': LIMITS['pageSizeMax']}, 'total': {'type': 'integer', 'minimum': 0}},
        'description': 'Paged list. Frontend PageMeta {page, pageSize, total, totalPages = ceil(total / pageSize)}.'}


history = {'type': 'array', 'maxItems': 50, 'items': obj({'occurredAt': ts, 'event': str_, 'approvalRequestId': nuuid, 'fromStatus': nstr, 'toStatus': nstr}),
           'description': 'Immutable lifecycle events, oldest first (max 50).'}

terms_input = obj({
    'currency': new_currency,
    'minAmountMinor': minor_pos,
    'maxAmountMinor': {**minor_pos, 'type': ['string', 'null'], 'description': 'null = no product maximum. Must be ≥ minAmountMinor.'},
    'tenorDays': {'type': ['integer', 'null'], 'minimum': 1, 'maximum': LIMITS['tenorDaysMax'], 'description': 'Required for FIXED_NOTE; null otherwise.'},
    'annualRateBps': {'type': ['integer', 'null'], 'minimum': 0, 'maximum': LIMITS['rateBpsMax'],
                      'description': 'Integer basis points. Required for FIXED_NOTE; null otherwise. null = no rate (never 0 by default).'},
    'calculationPolicyCode': {'type': ['string', 'null'], 'enum': CALC_POLICIES + [None],
                              'description': f'FIXED_NOTE: omitted → {DEFAULT_CALC} (DEC-2 #1 default: actual days / 365, nearest kobo). Options: SIMPLE_ACT360_HALFUP_V1 (actual / 360) and SIMPLE_ACT366LEAP_HALFUP_V1 (leap-year days / 366, split at 1 January — cross-year treatment proposed). SIMPLE_ACT365_FLOOR_V1 is SUPERSEDED (kept for versions that recorded it; a new version answers CALCULATION_POLICY_SUPERSEDED). SYNTHETIC_* work only in synthetic mode. Production BLOCKED (POLICY_NOT_CONFIGURED) until POL-03 / POL-08 details are approved. Policy table: x-starfetch-calculation-policies.'},
    'eligibility': {'type': 'array', 'minItems': 1, 'maxItems': 3, 'uniqueItems': True, 'items': enum(*L['ELIGIBLE_ACCOUNT_TYPES']),
                    'description': 'Account types that may invest. JOINT may be listed but JOINT accounts stay blocked (A3 joint activation is blocked).'},
    'effectiveFrom': ndate,
    'termsReference': {'type': ['string', 'null'], 'minLength': 3, 'maxLength': LIMITS['termsReferenceMax'], 'pattern': r'^[A-Za-z0-9][A-Za-z0-9/_.: -]*$',
                       'description': 'Term sheet / mandate reference recorded with the approved version (metadata only; no document is generated or claimed signed).'},
    # 0.4.0 policy fields (optional; omitted → management defaults per solution: FIXED_NOTE AT_MATURITY, early + partial redemption at
    # 3000 bps, WHT_10PCT_V1, no rollover options; DPM/NDPM: none of them)
    'interestPaymentFrequency': {**enum(*L['INTEREST_PAYMENT_FREQUENCIES']), 'description': 'AT_MATURITY (default, POL-22). MONTHLY / QUARTERLY (0.5.0, DEC-2 #1): interim interest periods are scheduled at booking and each is settled to investor cash by an INTEREST_PAYMENT_SETTLEMENT approval (never automatic, no compounding). SEMI_ANNUAL / ANNUAL stay BLOCKED [INTEREST_FREQUENCY_NOT_SUPPORTED].'},
    'earlyRedemptionAllowed': {**bool_, 'description': 'FIXED_NOTE only (POL-04).'},
    'earlyRedemptionPenaltyBps': {'type': ['integer', 'null'], 'minimum': 0, 'maximum': 10000, 'description': 'Required iff earlyRedemptionAllowed. The approved value is 3000 (30 % of the attributable interest); any other value blocks approval (POLICY_NOT_CONFIGURED).'},
    'partialRedemptionAllowed': {**bool_, 'description': 'Requires earlyRedemptionAllowed.'},
    'minRedemptionMinor': {**minor_pos, 'type': ['string', 'null'], 'description': 'Minimum principal of a PARTIAL redemption (null = none). Requires partialRedemptionAllowed.'},
    'minRemainingPrincipalMinor': {**minor_pos, 'type': ['string', 'null'], 'description': 'Minimum outstanding principal after a PARTIAL redemption (null = none).'},
    'rolloverOptions': {'type': 'array', 'uniqueItems': True, 'maxItems': 3, 'items': enum(*L['ROLLOVER_OPTIONS']), 'description': 'Rollover options the approved terms offer (empty = no rollover). CUSTOM_PARTIAL_PRINCIPAL (0.5.0, DEC-2 #2): roll over a chosen part of the principal; the rest plus net interest goes to investor cash. Which options each product offers is POL-18.'},
    'withholdingTaxPolicyCode': {'type': ['string', 'null'], 'enum': WHT_CODES + [None], 'description': 'Versioned WHT policy (POL-16). FIXED_NOTE requires one. WHT_10PCT_V1 = 10 % of gross attributable interest before any penalty (base decided, DEC-2 #3); applicability / exemptions / deduction point / remittance PENDING confirmation → applying it is BLOCKED in production [TAX_POLICY_NOT_CONFIRMED].'},
}, required=['currency', 'minAmountMinor', 'eligibility'])
terms = obj({
    'productTermVersionId': uuid, 'version': {'type': 'integer', 'minimum': 1}, 'status': enum(*L['TERM_STATUSES']),
    'currency': currency, 'minAmountMinor': minor_pos, 'maxAmountMinor': {**minor_pos, 'type': ['string', 'null']},
    'tenorDays': nint, 'annualRateBps': nint, 'calculationPolicyCode': nstr,
    'calculationPolicyStatus': {'type': ['string', 'null'], 'enum': ['SYNTHETIC_TEST_ONLY', 'SUPERSEDED', 'PRINCIPLE_APPROVED', 'APPROVED', None],
                                'description': '0.5.0: PRINCIPLE_APPROVED = management principle approved, POL-03 detail pending (blocked in production); APPROVED only once POL-03 is APPROVED.'},
    'dayCountConvention': {'type': ['string', 'null'], 'enum': L['DAY_COUNT_CONVENTIONS'] + [None]},
    'roundingMode': {'type': ['string', 'null'], 'enum': L['ROUNDING_MODES'] + [None]},
    'eligibility': {'type': 'array', 'items': enum(*L['ELIGIBLE_ACCOUNT_TYPES'])}, 'effectiveFrom': ndate, 'termsReference': nstr,
    'interestPaymentFrequency': enum(*L['INTEREST_PAYMENT_FREQUENCIES']), 'earlyRedemptionAllowed': bool_, 'earlyRedemptionPenaltyBps': nint,
    'partialRedemptionAllowed': bool_, 'minRedemptionMinor': nminor, 'minRemainingPrincipalMinor': nminor,
    'rolloverOptions': {'type': 'array', 'items': enum(*L['ROLLOVER_OPTIONS'])},
    'withholdingTaxPolicyCode': {'type': ['string', 'null'], 'enum': WHT_CODES + [None]},
    'withholdingTaxPolicyStatus': {'type': ['string', 'null'], 'enum': ['PENDING_CONFIRMATION', 'SYNTHETIC_TEST_ONLY', 'CONFIRMED', None]},
    'contentHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$', 'description': 'SHA-256 of the canonical term fields; frozen when APPROVED.'},
    'approvedAt': nts, 'approvedByStaffId': {**nuuid, 'description': 'Staff id of the checker who approved this version (null while DRAFT).'},
    'approvalRequestId': nuuid, 'createdAt': ts})
product_item = obj({'productId': uuid, 'productReference': {'type': 'string', 'pattern': '^SFP-[0-9A-HJKMNP-TV-Z]{10}$'}, 'name': str_,
                    'solutionCode': enum(*L['SOLUTION_CODES']), 'status': enum(*L['PRODUCT_STATUSES']), 'version': version, 'etag': etag,
                    'publishedTermVersionId': nuuid, 'publishedTermVersion': nint, 'createdAt': ts, 'updatedAt': ts})
PRODUCT_ACTIONS = ROUTE_ACTIONS['product']
product_detail = merge(product_item, obj({
    'terms': obj({'draft': {'oneOf': [ref('ProductTerms'), {'type': 'null'}]}, 'published': {'oneOf': [ref('ProductTerms'), {'type': 'null'}]},
                  'latestApproved': {'oneOf': [ref('ProductTerms'), {'type': 'null'}]},
                  'versions': {'type': 'array', 'maxItems': 50, 'items': ref('ProductTerms'), 'description': 'All versions, newest first (max 50).'}}),
    'publishedAt': nts, 'deactivatedAt': nts, 'investmentCount': int_, 'history': history,
    'availableActions': actions_of(*PRODUCT_ACTIONS, direct=('EDIT_DRAFT',)), 'stepUp': steps_of(*PRODUCT_ACTIONS)}))

account_ref = {'accountId': uuid, 'accountReference': {'type': 'string', 'pattern': '^SF[IJC]-[0-9A-HJKMNP-TV-Z]{10}$'}}
investment_item = obj({
    'investmentId': uuid, 'investmentReference': {'type': 'string', 'pattern': '^SFV-[0-9A-HJKMNP-TV-Z]{10}$'}, **account_ref,
    'productId': uuid, 'productReference': str_, 'productTermVersionId': uuid, 'termVersion': {'type': 'integer', 'minimum': 1},
    'solutionCode': enum(*L['SOLUTION_CODES']), 'solutionName': {'type': 'string', 'description': 'Product name at the pinned version.'},
    'requestedAmountMinor': minor_pos, 'amountInvestedMinor': {**nminor, 'description': 'Booked principal only (null until BOOKED).'},
    'currency': currency, 'status': enum(*L['INVESTMENT_STATUSES']), 'startDate': ndate, 'maturityDate': ndate,
    'currentValueMinor': {**nminor, 'description': 'BOOK_VALUE_PRINCIPAL: the OUTSTANDING principal at book value (invested − redeemed). null when no approved valuation exists (UNAVAILABLE) — never 0.'},
    'redeemedPrincipalMinor': {**minor, 'description': 'Principal redeemed so far (partial redemptions add up; never double counted).'},
    'outstandingPrincipalMinor': {**nminor, 'description': 'invested − redeemed while BOOKED; null otherwise.'},
    'rolledOverFromInvestmentId': {**nuuid, 'description': 'Set on the successor investment created by a rollover.'},
    'closedAt': {**nts, 'description': 'When a FULL redemption or a rollover closed this investment.'},
    'totalReturnMinor': {**nminor, 'description': 'Posted (settled) return only; null until a maturity settlement posted it. Expected return is on the maturity.'},
    'valuationStatus': enum(*L['VALUATION_STATUSES']), 'valuationAsOf': nts, 'version': version, 'etag': etag, 'createdAt': ts, 'updatedAt': ts})
INV_ACTIONS = ROUTE_ACTIONS['investment']
investment_detail = merge(investment_item, obj({
    'terms': ref('ProductTerms'),
    'funding': {'oneOf': [obj({'reservationId': uuid, 'status': enum('ACTIVE', 'CONSUMED', 'RELEASED'), 'amountMinor': minor_pos, 'currency': currency,
                               'reservedAt': ts, 'approvalRequestId': uuid}), {'type': 'null'}]},
    'booking': {'oneOf': [obj({'journalId': uuid, 'journalReference': str_, 'bookedAt': ts, 'approvalRequestId': uuid}), {'type': 'null'}]},
    'maturity': {'oneOf': [obj({'maturityId': uuid, 'dueDate': date, 'status': enum(*L['MATURITY_STATUSES']), 'principalMinor': minor_pos, 'expectedReturnMinor': nminor}), {'type': 'null'}]},
    'redemptions': {'type': 'array', 'items': ref('RedemptionRecord'), 'description': 'Approved redemptions, oldest first (append-only).'},
    'rollover': {'oneOf': [ref('RolloverRecord'), {'type': 'null'}]},
    'periodicInterest': obj({'frequency': enum(*L['INTEREST_PAYMENT_FREQUENCIES']), 'interimPeriodCount': int_, 'settledPeriodCount': int_,
                             'paidGrossMinor': minor, 'paidTaxMinor': minor, 'paidNetMinor': minor, 'nextDueDate': ndate},
                            extra={'description': '0.5.0: periodic interest credited so far (all "0" for AT_MATURITY). Full schedule: GET interest-schedule.'}),
    'history': history, 'availableActions': actions_of(*INV_ACTIONS), 'stepUp': steps_of(*INV_ACTIONS)}))

redemption_record = obj({'redemptionId': uuid, 'redemptionReference': {'type': 'string', 'pattern': '^SFR-[0-9A-HJKMNP-TV-Z]{10}$'},
                         'type': enum(*L['REDEMPTION_TYPES']), 'valueDate': date, 'principalMinor': minor_pos, 'accruedInterestMinor': minor,
                         'penaltyMinor': minor, 'taxWithheldMinor': minor, 'netPayableMinor': minor_pos, 'outstandingAfterMinor': minor,
                         'approvalRequestId': uuid, 'createdAt': ts})
rollover_record = obj({'rolloverId': uuid, 'role': enum('SOURCE', 'SUCCESSOR'), 'sourceInvestmentId': uuid, 'newInvestmentId': uuid,
                       'option': enum(*L['ROLLOVER_OPTIONS']), 'valueDate': date, 'sourcePrincipalMinor': minor_pos, 'grossInterestMinor': minor,
                       'taxWithheldMinor': minor, 'newPrincipalMinor': minor_pos, 'cashCreditMinor': minor, 'consentMethod': enum(*L['CONSENT_METHODS']),
                       'consentReference': str_, 'consentedAt': ts, 'approvalRequestId': uuid,
                       'periodicInterestPaidMinor': {**minor, 'description': '0.5.0: periodic interest credited before the rollover ("0" if none).'},
                       'periodicTaxPaidMinor': minor})
nint_ = {'type': ['integer', 'null']}
redemption_quote = obj({
    'investmentId': uuid, 'investmentReference': str_, 'investmentVersion': int_, 'maturityId': uuid, 'maturityVersion': int_, 'currency': currency,
    'redemptionType': enum(*L['REDEMPTION_TYPES']), 'valueDate': date, 'startDate': date, 'maturityDate': date,
    'daysElapsed': {'type': 'integer', 'minimum': 0, 'description': 'Days from startDate (inclusive) to valueDate (exclusive).'},
    'annualRateBps': int_, 'calculationPolicyCode': str_, 'dayCountConvention': enum(*L['DAY_COUNT_CONVENTIONS']), 'roundingMode': enum(*L['ROUNDING_MODES']),
    'productTermVersionId': uuid, 'termContentHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$'},
    'principalMinor': {**minor_pos, 'description': 'Principal redeemed now.'}, 'outstandingBeforeMinor': minor_pos, 'outstandingAfterMinor': minor,
    'accruedInterestMinor': {**minor, 'description': 'Simple interest attributable to the REDEEMED principal only.'},
    'penaltyBps': int_, 'penaltyMinor': {**minor, 'description': 'round(accruedInterest × penaltyBps / 10000) per roundingMode. Never charged on principal.'},
    'whtPolicyCode': nstr, 'whtPolicyStatus': nstr, 'whtRateBps': nint_, 'whtBase': {'type': ['string', 'null'], 'enum': L['WHT_BASES'] + [None]},
    'taxableInterestMinor': {**nminor, 'description': 'null when no usable (confirmed or synthetic) WHT policy applies.'},
    'taxWithheldMinor': nminor, 'netInterestMinor': nminor,
    'netPayableMinor': {**nminor, 'description': 'principal + interest − penalty − tax, credited to investor cash (2010) on approval. No payout.'},
    'remainingExpectedReturnMinor': {**nminor, 'description': 'PARTIAL: full-tenor expected return of the remaining principal (its terms are unchanged).'},
    'quoteHash': {'type': ['string', 'null'], 'pattern': '^[0-9a-f]{64}$', 'description': 'Send with the request; null while blocked.'}})
rollover_quote = obj({
    'investmentId': uuid, 'investmentReference': str_, 'investmentVersion': int_, 'maturityId': uuid, 'currency': currency, 'dueDate': date, 'valueDate': date,
    'rolloverOptions': {'type': 'array', 'items': enum(*L['ROLLOVER_OPTIONS'])}, 'option': {'type': ['string', 'null'], 'enum': L['ROLLOVER_OPTIONS'] + [None]},
    'sourcePrincipalMinor': minor_pos, 'grossInterestMinor': {**nminor, 'description': 'Life-time interest of the source (whole tenor).'},
    'whtPolicyCode': nstr, 'whtPolicyStatus': nstr, 'whtRateBps': nint_,
    'taxableInterestMinor': nminor, 'taxWithheldMinor': {**nminor, 'description': 'Life-time tax.'}, 'netInterestMinor': nminor,
    'periodicInterestPaidMinor': {**minor, 'description': '0.5.0: interest already credited by settled periods ("0" for AT_MATURITY).'},
    'periodicTaxPaidMinor': minor,
    'remainingInterestMinor': {**nminor, 'description': 'grossInterest − periodic interest paid: what this rollover settles.'},
    'remainingTaxMinor': nminor,
    'rolloverPrincipalMinor': {**nminor, 'description': 'CUSTOM_PARTIAL_PRINCIPAL: the requested amount; null otherwise.'},
    'newPrincipalMinor': {**nminor, 'description': 'PRINCIPAL_ONLY: the source principal; PRINCIPAL_PLUS_NET_INTEREST: principal + remaining net interest; CUSTOM_PARTIAL_PRINCIPAL: rolloverPrincipalMinor.'},
    'cashCreditMinor': {**nminor, 'description': 'Credited to investor cash (2010): source principal + remaining net interest − new principal. Never a bank payment.'},
    'target': {'oneOf': [obj({'productTermVersionId': uuid, 'productId': uuid, 'termVersion': int_, 'contentHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$'},
                              'annualRateBps': nint_, 'tenorDays': nint_, 'calculationPolicyCode': nstr, 'newStartDate': date, 'newMaturityDate': ndate,
                              'newExpectedReturnMinor': nminor}), {'type': 'null'}]},
    'quoteHash': {'type': ['string', 'null'], 'pattern': '^[0-9a-f]{64}$'}})
quote_resp = lambda q, extra=None: obj({'quote': {'oneOf': [ref(q), {'type': 'null'}]}, 'blockers': {'type': 'array', 'items': ref('Blocker')},
                                        'requiredPermission': str_, 'checkerPermission': str_, 'canRequest': bool_,
                                        'policyMode': enum('PRODUCTION', 'SYNTHETIC_TEST_ONLY'), 'quotedAt': ts, **(extra or {})})
consent_input = obj({'method': enum(*L['CONSENT_METHODS']), 'reference': {**safe_ref, 'description': 'Reference of the recorded consent (case / call / document id). No personal data.'},
                     'termsContentHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$', 'description': 'contentHash of the EXACT target term version the investor consented to.'},
                     'consentedAt': {**ts, 'description': 'When the investor consented: after booking, not in the future.'}})

maturity_item = obj({
    'maturityId': uuid, 'investmentId': uuid, 'investmentReference': str_, **account_ref, 'currency': currency, 'dueDate': date,
    'principalMinor': minor_pos,
    'expectedReturnMinor': {**nminor, 'description': 'Computed by the pinned calculation policy; null when no supported policy applies. EXPECTED ≠ settled.'},
    'payableMinor': {**nminor, 'description': 'principal + expectedReturn, or null.'},
    'actualReturnMinor': {**nminor, 'description': 'Return actually posted at settlement (null until SETTLED).'},
    'taxableReturnMinor': nminor, 'taxWithheldMinor': {**nminor, 'description': 'Withholding tax recorded at settlement / rollover (null before, or when no confirmed policy applied).'},
    'whtPolicyCode': nstr, 'whtRateBps': {'type': ['integer', 'null']}, 'netReturnMinor': {**nminor, 'description': 'actualReturn − tax (null until settled).'},
    'periodicInterestPaidMinor': {**minor, 'description': '0.5.0: interest already credited by settled interim periods ("0" for AT_MATURITY); the settlement posts expected − this.'},
    'periodicTaxPaidMinor': minor,
    'calculationPolicyCode': nstr, 'status': enum(*L['MATURITY_STATUSES']), 'settlementJournalId': nuuid, 'settledAt': nts,
    'version': version, 'etag': etag, 'createdAt': ts})
maturity_detail = merge(maturity_item, obj({'history': history, 'availableActions': actions_of('MATURITY_SETTLEMENT'),
                                                           'stepUp': steps_of('MATURITY_SETTLEMENT')}))

transaction_item = obj({
    'transactionId': uuid, 'transactionReference': {'type': 'string', 'pattern': '^SFT-[0-9A-HJKMNP-TV-Z]{10}$'}, **account_ref,
    'type': enum(*L['TRANSACTION_TYPES']),
    'direction': {**enum('CREDIT', 'DEBIT'), 'description': 'Effect on investor cash (server-derived from type: DEPOSIT → CREDIT, WITHDRAWAL → DEBIT).'},
    'status': enum(*L['TRANSACTION_STATUSES']), 'amountMinor': minor_pos, 'currency': currency,
    'occurredAt': {**nts, 'description': 'Settlement time (null until POSTED / FAILED).'}, 'createdAt': ts, 'updatedAt': ts,
    'version': version, 'etag': etag, 'approvalRequestId': {**nuuid, 'description': 'The approved TRANSACTION_APPROVE request.'},
    'settlementReferenceMasked': masked, 'journalId': nuuid})
TX_ACTIONS = ROUTE_ACTIONS['transaction']
transaction_detail = merge(transaction_item, obj({
    'note': nstr,
    'settlement': {'oneOf': [obj({'outcome': enum(*L['SETTLEMENT_OUTCOMES']), 'valueDate': ndate, 'method': {'type': ['string', 'null'], 'enum': L['SETTLEMENT_METHODS'] + [None]},
                                  'referenceMasked': masked, 'evidenceReference': str_, 'failureCode': {'type': ['string', 'null'], 'enum': L['SETTLEMENT_FAILURE_CODES'] + ['ACCOUNT_NOT_TRANSACTABLE', None]},
                                  'verifiedByStaffId': uuid, 'approvalRequestId': uuid, 'settledAt': ts}), {'type': 'null'}]},
    'payoutBankDetails': {'oneOf': [obj({'bankDetailsId': uuid, 'bankName': str_, 'accountNumberMasked': {'type': 'string', 'pattern': r'^\*{6}[0-9]{4}$'}}), {'type': 'null'}],
                          'description': 'WITHDRAWAL only: the VERIFIED A3 bank record bound on approval (masked). Never typed by staff.'},
    'reservation': {'oneOf': [obj({'reservationId': uuid, 'status': enum('ACTIVE', 'CONSUMED', 'RELEASED'), 'amountMinor': minor_pos}), {'type': 'null'}]},
    'journal': {'oneOf': [obj({'journalId': uuid, 'journalReference': str_, 'postedAt': ts}), {'type': 'null'}]},
    'reversal': {'oneOf': [obj({'journalId': uuid, 'journalReference': str_, 'reversedAt': ts, 'approvalRequestId': uuid}), {'type': 'null'}]},
    'history': history, 'availableActions': actions_of(*TX_ACTIONS), 'stepUp': steps_of(*TX_ACTIONS)}))

entry = obj({'entryId': uuid, 'lineNo': {'type': 'integer', 'minimum': 1}, 'ledgerAccountCode': enum(*LEDGER_CODES), 'ledgerAccountName': str_,
             'direction': enum(*L['ENTRY_DIRECTIONS']), 'amountMinor': minor_pos, 'investmentAccountId': nuuid, 'accountReference': nstr, 'investmentId': nuuid})
journal_item = obj({'journalId': uuid, 'journalReference': {'type': 'string', 'pattern': '^SFL-[0-9A-HJKMNP-TV-Z]{10}$'},
                    'sourceType': enum(*L['JOURNAL_SOURCE_TYPES']), 'sourceId': uuid, 'sourceReference': nstr, 'postingTemplate': str_, 'currency': currency,
                    'totalDebitMinor': minor_pos, 'totalCreditMinor': minor_pos, 'entryCount': {'type': 'integer', 'minimum': 2}, 'postedAt': ts,
                    'reversalOfJournalId': nuuid, 'reversedByJournalId': nuuid})
journal_detail = merge(journal_item, obj({'approvalRequestId': uuid, 'entries': {'type': 'array', 'minItems': 2, 'items': ref('JournalEntry')}}))

statement_item = obj({'statementId': uuid, 'statementReference': {'type': 'string', 'pattern': '^SFS-[0-9A-HJKMNP-TV-Z]{10}$'}, 'currency': currency,
                      'sourceLabel': str_, 'periodFrom': date, 'periodTo': date, 'importedAt': ts, 'importedByStaffId': uuid,
                      'lineCount': int_, 'duplicateLineCount': int_, 'openItemCount': int_, 'status': enum(*L['STATEMENT_STATUSES']), 'version': version})
statement_line = obj({'statementLineId': uuid, 'lineNo': {'type': 'integer', 'minimum': 1}, 'occurredAt': date, 'currency': currency,
                      'direction': enum(*L['LINE_DIRECTIONS']), 'amountMinor': minor_pos, 'referenceMasked': masked, 'matchStatus': enum(*L['LINE_MATCH_STATUSES']),
                      'matchedTransactionId': nuuid, 'reconciliationItemId': uuid})
statement_detail = merge(statement_item, obj({'lines': page_of('StatementLine')}))
recon_item = obj({'itemId': uuid, 'status': enum(*L['RECONCILIATION_STATUSES']), 'statementId': uuid, 'statementReference': str_, 'statementLineId': uuid,
                  'lineDate': date, 'direction': enum(*L['LINE_DIRECTIONS']), 'amountMinor': minor_pos, 'currency': currency, 'referenceMasked': masked,
                  'candidateTransactionId': nuuid, 'matchedTransactionId': nuuid,
                  'mismatchReasonCode': {'type': ['string', 'null'], 'enum': L['RECONCILIATION_REASONS'] + [None]},
                  'resolutionCode': {'type': ['string', 'null'], 'enum': L['RECONCILIATION_RESOLUTIONS'] + [None]},
                  'version': version, 'etag': etag, 'createdAt': ts, 'resolvedAt': nts})
recon_detail = merge(recon_item, obj({
    'candidates': {'type': 'array', 'maxItems': 10, 'items': obj({'transactionId': uuid, 'transactionReference': str_, 'amountMinor': minor_pos,
                                                                  'currency': currency, 'status': enum(*L['TRANSACTION_STATUSES'])}),
                   'description': 'Exact candidates only (reference digest, amount, currency, direction). No fuzzy matching.'},
    'history': history, 'availableActions': actions_of(*ROUTE_ACTIONS['reconciliation']), 'stepUp': steps_of(*ROUTE_ACTIONS['reconciliation'])}))

acct_balance = obj({'ledgerAccountCode': enum(*LEDGER_CODES), 'name': str_, 'class': enum('ASSET', 'LIABILITY', 'EQUITY', 'INCOME', 'EXPENSE'),
                    'normalBalance': enum('DEBIT', 'CREDIT'), 'debitMinor': minor, 'creditMinor': minor,
                    'balanceMinor': {**minor, 'description': 'Normal-side balance (debit − credit for DEBIT accounts, credit − debit for CREDIT accounts).'}})
summary = obj({
    'asOf': ts, 'policyMode': enum('PRODUCTION', 'SYNTHETIC_TEST_ONLY'),
    'totalsByCurrency': {'type': 'array', 'items': obj({'currency': currency, 'journalCount': int_, 'postedDebitMinor': minor, 'postedCreditMinor': minor,
                                                        'accounts': {'type': 'array', 'items': ref('LedgerAccountBalance')},
                                                        'investorCashMinor': minor, 'investorPrincipalMinor': minor, 'reservedMinor': minor,
                                                        'availableInvestorCashMinor': minor})},
    'reconciliationCounts': obj({'unmatched': int_, 'candidate': int_, 'exceptions': int_, 'matched': int_, 'resolved': int_}),
    'adjustments': {'type': 'array', 'description': 'One entry per supported currency.', 'items': obj({
        'currency': currency, 'version': version, 'etag': etag, 'availableActions': actions_of('LEDGER_ADJUSTMENT'), 'stepUp': steps_of('LEDGER_ADJUSTMENT')})},
    'pendingPolicies': {'type': 'array', 'description': 'The full policy register (APPROVED entries carry their approval source).',
                        'items': obj({'id': {'type': 'string', 'pattern': r'^POL-\d\d$'}, 'status': enum('PENDING', 'PRINCIPLE_APPROVED', 'UNSUPPORTED', 'APPROVED'),
                                      'owner': str_, 'source': {**nstr, 'description': 'Approval source (APPROVED / PRINCIPLE_APPROVED); null otherwise.'}, 'title': str_})}})

direct_cap = obj({'state': enum('AVAILABLE', 'DENIED', 'UNAVAILABLE'), 'available': bool_, 'requiredPermission': str_, 'hasPermission': bool_,
                  'feature': enum('PRODUCTS_INVESTMENTS', 'FINANCIAL_LEDGER'), 'featureState': enum('ENABLED', 'UNAVAILABLE'),
                  'blockers': {'type': 'array', 'items': ref('Blocker')},
                  'completionDependsOn': {'type': ['string', 'null'], 'enum': ['INVESTMENT_LIFECYCLE', None], 'description': 'A draft can be made, but its lifecycle needs this feature too.'},
                  'completionAvailable': bool_, 'requiresStepUp': {'type': 'boolean', 'enum': [False]}, 'requiresIdempotencyKey': {'type': 'boolean', 'enum': [True]}})
feature_state = obj({'state': enum('ENABLED', 'UNAVAILABLE'), 'dependsOn': {'type': 'array', 'items': str_}})
FEATURES = ['GOVERNANCE', 'INVESTOR_ACCOUNTS', 'PRODUCTS_INVESTMENTS', 'FINANCIAL_LEDGER', 'INVESTMENT_LIFECYCLE']
DIRECT = ['PRODUCT_DRAFT_CREATE', 'INVESTMENT_PREPARE', 'TRANSACTION_PREPARE', 'STATEMENT_IMPORT']
capabilities = {'type': 'object', 'additionalProperties': True, 'required': ['viewer', 'features', 'directActions', 'governance', 'permissions', 'actions'],
                'description': 'A2 capabilities document. The A4/A5 0.4.0 keys are closed; the A2/A3 keys are unchanged (see ADMIN_A2_GOVERNANCE_OPENAPI.yaml).',
                'properties': {
                    'viewer': obj({'staffId': uuid, 'email': nstr, 'displayName': nstr, 'status': nstr, 'roles': {'type': 'array', 'items': str_}}),
                    'features': obj({f: ref('FeatureState') for f in FEATURES}),
                    'directActions': obj({d: ref('DirectActionCapability') for d in DIRECT}),
                    'governance': enum('ENABLED', 'UNAVAILABLE'), 'emergencyRecovery': enum('ENABLED', 'DISABLED'), 'credentialDelivery': str_,
                    'independentRecoveryAuthorization': {'type': 'object'},
                    'permissions': {'type': 'array', 'items': str_},
                    'actions': {'type': 'object', 'additionalProperties': {'type': 'object', 'required': ['request', 'decide', 'makerPermission', 'checkerPermission'],
                                                                         'properties': {'request': bool_, 'decide': bool_, 'makerPermission': str_, 'checkerPermission': str_,
                                                                                        'feature': enum('ENABLED', 'UNAVAILABLE')}}}}}

reason_only = lambda a, extra=None: obj({'action': enum(a), 'reason': reason, **(extra or {})})

schedule_entry = obj({
    'periodId': {**nuuid, 'description': 'null for the FINAL period (not a row; it settles with the maturity / rollover).'},
    'sequence': {'type': 'integer', 'minimum': 1}, 'periodStart': date, 'periodEnd': date, 'daysInPeriod': int_,
    'isFinal': bool_, 'state': enum(*L['INTEREST_SCHEDULE_ENTRY_STATES']),
    'status': {'type': ['string', 'null'], 'enum': L['INTEREST_PERIOD_STATUSES'] + [None], 'description': 'Stored status (null for FINAL).'},
    'principalMinor': {**nminor, 'description': 'Principal the figures are computed on (settled: as posted; otherwise today\'s outstanding).'},
    'grossInterestMinor': nminor, 'taxWithheldMinor': nminor, 'netInterestMinor': nminor,
    'cumulativeGrossMinor': nminor, 'cumulativeTaxMinor': nminor,
    'estimated': {**bool_, 'description': 'true = not yet settled (estimate on today\'s outstanding principal).'},
    'settlementJournalId': nuuid, 'settledAt': nts, 'approvalRequestId': nuuid,
    'version': {'type': ['integer', 'null'], 'minimum': 1}, 'etag': {**etag, 'type': ['string', 'null']},
    'availableActions': {'oneOf': [actions_of('INTEREST_PAYMENT_SETTLEMENT'), {'type': 'null'}]},
    'stepUp': {'oneOf': [steps_of('INTEREST_PAYMENT_SETTLEMENT'), {'type': 'null'}]}})
schedule = obj({'investmentId': uuid, 'investmentReference': str_, 'currency': currency, 'status': enum(*L['INVESTMENT_STATUSES']),
                'frequency': enum(*L['INTEREST_PAYMENT_FREQUENCIES']), 'calculationPolicyCode': nstr,
                'dayCountConvention': {'type': ['string', 'null'], 'enum': L['DAY_COUNT_CONVENTIONS'] + [None]},
                'roundingMode': {'type': ['string', 'null'], 'enum': L['ROUNDING_MODES'] + [None]},
                'annualRateBps': nint, 'startDate': ndate, 'maturityDate': ndate, 'outstandingPrincipalMinor': nminor,
                'lifetimeInterestMinor': {**nminor, 'description': 'Interest for the whole tenor on the outstanding principal; Σ entries = this exactly.'},
                'paidGrossMinor': minor, 'paidTaxMinor': minor,
                'entries': {'type': 'array', 'items': ref('InterestScheduleEntry')}, 'businessDate': date})
verification = obj({'verificationId': uuid, 'approvalRequestId': uuid, 'action': enum(*THREE), 'targetType': enum(*L['A4A5_TARGET_TYPES']),
                    'targetId': str_, 'targetVersion': int_, 'requestPayloadHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$'},
                    'outcome': enum('VERIFIED'), 'verifiedByStaffId': uuid, 'makerStaffId': uuid, 'reason': str_, 'verifiedAt': ts})
verification_status = obj({'approvalRequestId': uuid, 'action': str_, 'required': bool_, 'requestStatus': str_,
                           'requestVersion': {'type': 'integer', 'minimum': 1, 'description': 'Current approval-request version (the step-up targetVersion).'},
                           'requestPayloadHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$',
                                                  'description': 'SHA-256 payload hash of the maker request; echo it in the verification body (binds what was verified).'},
                           'verification': {'oneOf': [ref('MoneyFlowVerification'), {'type': 'null'}]},
                           'canVerify': bool_, 'blockers': {'type': 'array', 'items': ref('Blocker')},
                           'requiredPermission': enum('money-flows.verify'),
                           'stepUp': {'oneOf': [obj({'operation': enum('finance.money-flow.verify'), 'targetType': enum('admin_approval_request'),
                                                     'targetId': uuid, 'targetVersion': {'type': 'integer', 'minimum': 1}}), {'type': 'null'}]}})
schemas = {
    'Error': obj({'error': obj({'code': str_, 'message': str_, 'requestId': str_,
                                'context': {'type': 'object', 'additionalProperties': True, 'description': 'Code-specific context (documented keys below).', 'properties': {
                                    'blockers': {'type': 'array', 'items': ref('Blocker'), 'description': 'ACTION_BLOCKED (422): every blocker that applies.'},
                                    'currentVersion': {**int_, 'description': 'RESOURCE_VERSION_STALE (409): the version to reload.'},
                                    'feature': {'type': 'string', 'description': 'FEATURE_UNAVAILABLE (503): PRODUCTS_INVESTMENTS | FINANCIAL_LEDGER (or an A2/A3 feature).'},
                                    'requiredPermission': {'type': 'string', 'description': 'FORBIDDEN (403) on a maker request: the action-specific permission.'},
                                    'statementId': {**uuid, 'description': 'STATEMENT_ALREADY_IMPORTED (409).'},
                                    'approvalRequestId': {**uuid, 'description': 'APPROVAL_ALREADY_PENDING (409).'}}}},
                               required=['code', 'message'])}),
    'Meta': obj({'requestId': str_}, required=[]),
    'Blocker': blocker,
    'AvailableAction': action,
    'StepUpBinding': step,
    'ProductTermsInput': terms_input,
    'ProductTerms': terms,
    'ProductListItem': product_item,
    'ProductPage': page_of('ProductListItem'),
    'ProductDetail': product_detail,
    'ProductCreateBody': obj({'name': {'type': 'string', 'minLength': LIMITS['nameMin'], 'maxLength': LIMITS['nameMax']},
                              'solutionCode': enum(*L['SOLUTION_CODES']), 'terms': ref('ProductTermsInput')}),
    'ProductDraftPatchBody': {**obj({'name': {'type': 'string', 'minLength': LIMITS['nameMin'], 'maxLength': LIMITS['nameMax']}, 'terms': ref('ProductTermsInput')},
                                    required=[]), 'minProperties': 1},
    'ProductChangeBody': {'oneOf': [
        reason_only('PRODUCT_APPROVE', {'productTermVersionId': {**uuid, 'description': 'The DRAFT term version to approve.'}}),
        reason_only('PRODUCT_PUBLISH', {'productTermVersionId': {**uuid, 'description': 'An APPROVED term version to publish.'}}),
        reason_only('PRODUCT_DEACTIVATE'),
        reason_only('PRODUCT_TERMS_CHANGE', {'terms': ref('ProductTermsInput')}),
    ]},
    'InvestmentListItem': investment_item,
    'InvestmentPage': page_of('InvestmentListItem'),
    'InvestmentDetail': investment_detail,
    'InvestmentCreateBody': obj({'accountId': {**uuid, 'description': 'A3 investment account id.'}, 'productId': uuid,
                                 'productTermVersionId': {**uuid, 'description': "Must be the product's publishedTermVersionId."},
                                 'requestedAmountMinor': minor_pos, 'currency': new_currency}),
    'InvestmentChangeBody': {'oneOf': [reason_only(a, {'reasonCode': {**enum(*L['FUNDING_RELEASE_REASONS']), 'description': (
        'Why the funded instruction will not be booked. Approval releases the ACTIVE reservation (available cash restored); posts nothing; '
        'terminal FUNDING_RELEASED.')}}) if a == 'INVESTMENT_FUNDING_RELEASE' else
        reason_only(a, {'principalMinor': {**minor_pos, 'description': 'Principal to redeem (= outstanding → FULL; less → PARTIAL).'},
                        'quoteHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$', 'description': 'quote.quoteHash of GET redemption-quote for this amount.'}}) if a == 'INVESTMENT_REDEMPTION' else
        obj({'action': enum(a), 'reason': reason, 'option': enum(*L['ROLLOVER_OPTIONS']), 'targetTermVersionId': uuid,
             'quoteHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$', 'description': 'quote.quoteHash of GET rollover-quote for this option, target and amount.'},
             'consent': ref('RolloverConsent'),
             'rolloverPrincipalMinor': {**minor_pos, 'description': '0.5.0: REQUIRED for CUSTOM_PARTIAL_PRINCIPAL, forbidden otherwise.'}},
            required=['action', 'reason', 'option', 'targetTermVersionId', 'quoteHash', 'consent']) if a == 'INVESTMENT_ROLLOVER' else reason_only(a) for a in INV_ACTIONS]},
    'RedemptionRecord': redemption_record,
    'RolloverRecord': rollover_record,
    'RedemptionQuote': redemption_quote,
    'RolloverQuote': rollover_quote,
    'RedemptionQuoteResponse': quote_resp('RedemptionQuote'),
    'RolloverQuoteResponse': quote_resp('RolloverQuote', {'consentRequired': {'type': 'boolean', 'enum': [True]}, 'consentMethods': {'type': 'array', 'items': enum(*L['CONSENT_METHODS'])}}),
    'RolloverConsent': consent_input,
    'InterestScheduleEntry': schedule_entry,
    'InterestSchedule': schedule,
    'InterestPeriodChangeBody': reason_only('INTEREST_PAYMENT_SETTLEMENT'),
    'MoneyFlowVerification': verification,
    'MoneyFlowVerificationStatus': verification_status,
    'MoneyFlowVerificationBody': obj({'approvalRequestId': uuid, 'requestPayloadHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$',
                                                                                         'description': 'The `requestPayloadHash` returned by GET /money-flow-verifications/{approvalRequestId}; a mismatch → 409 RESOURCE_VERSION_STALE.'},
                                      'reason': {**reason, 'description': 'What the verifier checked (figures, evidence, quote). 8–2000 characters.'}}),
    'MaturityListItem': maturity_item,
    'MaturityPage': page_of('MaturityListItem'),
    'MaturityDetail': maturity_detail,
    'MaturityChangeBody': reason_only('MATURITY_SETTLEMENT'),
    'TransactionListItem': transaction_item,
    'TransactionPage': page_of('TransactionListItem'),
    'TransactionDetail': transaction_detail,
    'TransactionCreateBody': obj({'accountId': {**uuid, 'description': 'A3 investment account id.'}, 'type': enum(*L['TRANSACTION_TYPES']),
                                  'amountMinor': minor_pos, 'currency': new_currency,
                                  'note': {'type': ['string', 'null'], 'maxLength': 500, 'description': 'Optional internal note (no bank details).'}},
                                 required=['accountId', 'type', 'amountMinor', 'currency']),
    'SettlementEvidence': obj({
        'method': enum(*L['SETTLEMENT_METHODS']),
        'settlementReference': {**safe_ref, 'description': 'The bank reference of the movement (normalised: trimmed, upper-case). Stored only as a keyed, domain-separated HMAC-SHA256 digest (with its key id) + masked tail; unique across all settlements (DUPLICATE_SETTLEMENT_REFERENCE).'},
        'valueDate': date, 'amountMinor': minor_pos, 'currency': currency,
        'evidenceReference': {**safe_ref, 'description': 'Case / document reference of the supporting record checked (no personal data).'},
        'counterpartyMatchesVerifiedBankRecord': {'type': 'boolean', 'enum': [True],
                                                  'description': 'Attestation that the payer (DEPOSIT) / payee (WITHDRAWAL) is the account\'s VERIFIED A3 bank record. Must be true.'},
        'statementLineId': {**nuuid, 'description': 'Optional imported statement line that shows the movement (must match exactly).'}},
        required=['method', 'settlementReference', 'valueDate', 'amountMinor', 'currency', 'evidenceReference', 'counterpartyMatchesVerifiedBankRecord']),
    'TransactionChangeBody': {'oneOf': [
        reason_only('TRANSACTION_APPROVE'),
        {**reason_only('TRANSACTION_SETTLE', {'outcome': enum('SETTLED'), 'evidence': ref('SettlementEvidence')}), 'title': 'TRANSACTION_SETTLE (SETTLED)'},
        {**reason_only('TRANSACTION_SETTLE', {'outcome': enum('FAILED'), 'failureCode': enum(*L['SETTLEMENT_FAILURE_CODES']),
                                              'evidenceReference': safe_ref}), 'title': 'TRANSACTION_SETTLE (FAILED)'},
        reason_only('TRANSACTION_REVERSE', {'reasonCode': enum(*L['REVERSAL_REASONS'])}),
    ]},
    'JournalEntry': entry,
    'JournalListItem': journal_item,
    'JournalPage': page_of('JournalListItem'),
    'JournalDetail': journal_detail,
    'StatementListItem': statement_item,
    'StatementPage': page_of('StatementListItem'),
    'StatementLine': statement_line,
    'StatementDetail': statement_detail,
    'StatementImportBody': obj({
        'sourceLabel': {'type': 'string', 'minLength': 3, 'maxLength': 60, 'pattern': r'^[A-Za-z0-9][A-Za-z0-9 _.()-]*$',
                        'description': 'Non-sensitive label of the source account, e.g. "Client account (synthetic)". No account numbers.'},
        'currency': new_currency, 'periodFrom': date, 'periodTo': date,
        'lines': {'type': 'array', 'minItems': 1, 'maxItems': LIMITS['statementMaxLines'], 'items': obj({
            'lineNo': {'type': 'integer', 'minimum': 1, 'maximum': LIMITS['statementMaxLines']}, 'valueDate': date, 'direction': enum(*L['LINE_DIRECTIONS']),
            'amountMinor': minor_pos, 'reference': {**safe_ref, 'description': 'Bank reference; stored as a keyed HMAC-SHA256 digest (with its key id) + masked tail only.'}})}}),
    'ReconciliationListItem': recon_item,
    'ReconciliationPage': page_of('ReconciliationListItem'),
    'ReconciliationDetail': recon_detail,
    'ReconciliationChangeBody': {'oneOf': [
        reason_only('RECONCILIATION_MATCH', {'transactionId': {**uuid, 'description': 'A POSTED transaction that matches exactly.'}}),
        reason_only('RECONCILIATION_RESOLVE', {'resolutionCode': enum(*L['RECONCILIATION_RESOLUTIONS'])}),
    ]},
    'Capabilities': capabilities,
    'FeatureState': feature_state,
    'DirectActionCapability': direct_cap,
    'LedgerAccountBalance': acct_balance,
    'FinanceSummary': summary,
    'AdjustmentBody': obj({
        'currency': new_currency, 'reason': reason, 'reasonCode': enum(*L['ADJUSTMENT_REASONS']),
        'evidenceReference': safe_ref,
        'lines': {'type': 'array', 'minItems': 2, 'maxItems': 10, 'items': obj({'ledgerAccountCode': enum(*L['ADJUSTMENT_ALLOWED_ACCOUNTS']),
                                                                               'direction': enum(*L['ENTRY_DIRECTIONS']), 'amountMinor': minor_pos})}}),
}


def a2_approval_request():
    """The A2 Approval Center view (ADMIN_A2_GOVERNANCE_OPENAPI.yaml#/components/schemas/ApprovalRequest), unchanged transport, with
    `action` narrowed to the A4/A5 actions and `details` typed as A4A5ApprovalDetails."""
    a2 = yaml.safe_load(open(os.path.join(HERE, '..', 'ADMIN_A2_GOVERNANCE_OPENAPI.yaml'), encoding='utf-8'))
    sch = a2['components']['schemas']
    out = copy.deepcopy(sch['ApprovalRequest'])
    out['description'] = ('The A2 Approval Center view (ADMIN_A2_GOVERNANCE_OPENAPI.yaml#/components/schemas/ApprovalRequest), unchanged '
                          'except: `action` lists the A4/A5 actions, `details` is A4A5ApprovalDetails, and viewer.blockedReason may also be '
                          'INDEPENDENT_ACTOR_REQUIRED (the viewer performed an earlier step this action must be independent of, or a '
                          'three-person flow still needs its independent money-flow verification — GET /money-flow-verifications/{id}).')
    out['properties']['action'] = enum(*ACTIONS.keys())
    out['properties']['status'] = copy.deepcopy(sch['ApprovalStatus'])
    out['properties']['decisionMode'] = copy.deepcopy(sch['DecisionMode'])
    # Keep the standalone contract self-contained as A2 gains authorization metadata.
    out['properties']['authorizationMode'] = copy.deepcopy(sch['AuthorizationMode'])
    out['properties']['authorizationPolicy']['oneOf'][0] = copy.deepcopy(sch['AuthorizationPolicy'])
    out['properties']['details'] = ref('A4A5ApprovalDetails')
    viewer = out['properties'].get('viewer', {})
    br = viewer.get('properties', {}).get('blockedReason')
    if br and 'enum' in br and 'INDEPENDENT_ACTOR_REQUIRED' not in br['enum']:
        br['enum'] = [v for v in br['enum'] if v is not None] + ['INDEPENDENT_ACTOR_REQUIRED'] + ([None] if None in br['enum'] else [])
    return out


schemas['ApprovalRequest'] = a2_approval_request()
schemas['A4A5ApprovalDetails'] = {'type': 'object', 'required': ['action'], 'additionalProperties': False, 'description': (
    'Safe summary of the stored payload shown in the Approval Center (references, amounts and masked values only — never a full bank '
    'reference, digest, account number or evidence document).'), 'properties': {
    'action': enum(*ACTIONS.keys()), 'productReference': str_, 'productName': str_, 'termVersion': int_, 'solutionCode': str_,
    'investmentReference': str_, 'accountReference': str_, 'transactionReference': str_, 'transactionType': str_, 'maturityDueDate': date,
    'amountMinor': minor, 'currency': currency, 'outcome': str_, 'failureCode': str_, 'settlementReferenceMasked': masked, 'valueDate': date,
    'evidenceReference': str_, 'reasonCode': str_, 'resolutionCode': str_, 'statementReference': str_, 'lineCount': int_,
    'principalMinor': minor, 'expectedReturnMinor': nminor, 'payableMinor': nminor, 'fromStatus': str_, 'toStatus': str_,
    'journalLines': {'type': 'array', 'items': obj({'ledgerAccountCode': str_, 'direction': str_, 'amountMinor': minor})},
    # Runtime safe-summary keys (approval.service safePayload allowlist): ids, codes, dates and masked values only.
    'productTermVersionId': uuid, 'terms': {'type': 'object', 'description': 'The proposed term fields (PRODUCT_TERMS_CHANGE).'},
    'settlementMethod': enum(*L['SETTLEMENT_METHODS']), 'bankRecordId': nuuid, 'bankRecordVersion': {'type': ['integer', 'null']},
    'statementLineId': nuuid, 'lineNo': int_, 'matchTransactionReference': str_, 'dueDate': date, 'calculationPolicyCode': nstr,
    'lines': {'type': 'array', 'items': {'type': 'object'}}, 'reservationId': nuuid,
    # 0.4.0 redemption / rollover (server quote figures; consent reference only)
    'quoteHash': {'type': 'string', 'pattern': '^[0-9a-f]{64}$'}, 'redemptionType': {'type': ['string', 'null'], 'enum': L['REDEMPTION_TYPES'] + [None]},
    'daysElapsed': {'type': ['integer', 'null']}, 'outstandingBeforeMinor': nminor, 'outstandingAfterMinor': nminor, 'accruedInterestMinor': nminor,
    'penaltyBps': {'type': ['integer', 'null']}, 'penaltyMinor': nminor, 'whtPolicyCode': nstr, 'whtRateBps': {'type': ['integer', 'null']},
    'taxableInterestMinor': nminor, 'taxWithheldMinor': nminor, 'netPayableMinor': {'type': 'string', 'pattern': r'^(|0|[1-9][0-9]*)$'},
    'option': enum(*L['ROLLOVER_OPTIONS']), 'targetTermVersionId': uuid, 'consent': ref('RolloverConsent'), 'sourcePrincipalMinor': nminor,
    'grossInterestMinor': nminor, 'newPrincipalMinor': nminor, 'cashCreditMinor': nminor, 'newMaturityDate': ndate,
    # 0.5.0 periodic interest / custom rollover / three-person
    'rolloverPrincipalMinor': nminor, 'periodicInterestPaidMinor': nminor, 'periodicTaxPaidMinor': nminor, 'remainingInterestMinor': nminor,
    'remainingTaxMinor': nminor, 'periodId': uuid, 'sequence': int_, 'periodStart': date, 'periodEnd': date, 'cumulativeGrossMinor': nminor,
    'priorGrossMinor': nminor, 'cumulativeTaxMinor': nminor, 'priorTaxMinor': nminor, 'netInterestMinor': nminor,
    'requiresIndependentVerification': bool_}}

err_desc = {
    400: 'VALIDATION_FAILED (malformed body, unknown fields, unknown query parameters, bad UUIDs/amounts/dates) / IDEMPOTENCY_KEY_REQUIRED',
    401: 'UNAUTHENTICATED (no verified staff session). Unsigned or invalid BFF calls get the generic unknown-route 404 instead.',
    403: 'FORBIDDEN (missing route or action-specific permission; context.requiredPermission) / CSRF_REJECTED / STEP_UP_REQUIRED / STEP_UP_INVALID '
         '(wrong operation, target, version, body digest, replayed or expired grant) / SELF_APPROVAL_FORBIDDEN / INDEPENDENT_ACTOR_REQUIRED (decision only; '
         'context.blockers = [INDEPENDENT_ACTOR_REQUIRED] or [INDEPENDENT_VERIFICATION_REQUIRED]) / VERIFIER_NOT_INDEPENDENT (money-flow verification)',
    404: 'NOT_FOUND (also the generic unknown-route 404 for unsigned/invalid BFF calls or a disabled admin API)',
    409: 'RESOURCE_VERSION_STALE (If-Match differs; context.currentVersion; or requestPayloadHash differs) / APPROVAL_ALREADY_PENDING (context.approvalRequestId) / '
         'VERIFICATION_ALREADY_RECORDED (context.verificationId) / '
         'STATEMENT_ALREADY_IMPORTED (context.statementId). Decisions use the unchanged A2 approvals endpoints: a request that went stale → 409 '
         'RESOURCE_VERSION_STALE (request closed STALE; context.staleReason, e.g. INSUFFICIENT_AVAILABLE_BALANCE when two approvals race for the '
         'same cash — the loser is closed STALE and changes nothing), expired → 409 APPROVAL_EXPIRED.',
    422: 'ACTION_BLOCKED (context.blockers: Blocker[]) / IDEMPOTENCY_KEY_REUSED',
    428: 'PRECONDITION_REQUIRED (required If-Match missing or unparsable)',
    503: 'FEATURE_UNAVAILABLE (context.feature = PRODUCTS_INVESTMENTS or FINANCIAL_LEDGER) — after authentication (session + CSRF) and before '
         'the permission check. Products/investments/maturities need ADMIN_PRODUCTS_INVESTMENTS_ENABLED=approved-v1; transactions/finance need '
         'ADMIN_FINANCIAL_LEDGER_ENABLED=approved-v1; both also need ADMIN_STAFF_GOVERNANCE_ENABLED and ADMIN_INVESTOR_ACCOUNTS_ENABLED = '
         'approved-v1. Investment/maturity actions that post or reserve money answer 503 {feature: FINANCIAL_LEDGER} when only A5 is off.',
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
    'Page': {'name': 'page', 'in': 'query', 'required': False, 'schema': {'type': 'integer', 'minimum': 1, 'default': 1}},
    'PageSize': {'name': 'pageSize', 'in': 'query', 'required': False, 'schema': {'type': 'integer', 'minimum': 1, 'maximum': LIMITS['pageSizeMax'], 'default': LIMITS['pageSizeDefault']}},
}

def _si(p, bps, days):
    return p * bps * days // (10000 * 365)


def _redeem(outstanding, principal, bps, days, pen_bps=3000, wht_bps=1000):
    i = _si(principal, bps, days)
    pen = i * pen_bps // 10000
    tax = i * wht_bps // 10000
    return {'outstandingBeforeMinor': str(outstanding), 'principalMinor': str(principal), 'daysElapsed': days, 'annualRateBps': bps,
            'accruedInterestMinor': str(i), 'penaltyBps': pen_bps, 'penaltyMinor': str(pen), 'whtBase': 'GROSS_INTEREST', 'whtRateBps': wht_bps,
            'taxableInterestMinor': str(i), 'taxWithheldMinor': str(tax), 'netInterestMinor': str(i - pen - tax),
            'netPayableMinor': str(principal + i - pen - tax), 'outstandingAfterMinor': str(outstanding - principal),
            'redemptionType': 'FULL' if principal == outstanding else 'PARTIAL'}


_mi = _si(25000000, 1250, 182)
WORKED = {
    'description': ('SYNTHETIC worked examples (synthetic-test-only policy mode: SYNTHETIC_SIMPLE_ACT365_FLOOR + SYNTHETIC_WHT_10PCT_GROSS). '
                    'interest = floor(P × bps × days / 3,650,000); penalty = floor(interest × 3000 / 10000); tax = floor(taxable × 1000 / 10000), '
                    'taxable = gross interest (the production base is NOT confirmed — POL-16); net = P + interest − penalty − tax. Every value is '
                    're-derived from the runtime library by admin-a4a5-openapi-parity.spec.ts. Not a rate, product or tax determination.'),
    'fullRedemption': {'tenorDays': 182, **_redeem(40000000, 40000000, 1200, 100)},
    'partialRedemption': {'tenorDays': 182, **_redeem(40000000, 10000000, 1200, 100), 'remainingExpectedReturnMinor': str(_si(30000000, 1200, 182))},
    'repeatedPartialRedemption': {'tenorDays': 182, 'note': 'Second partial on day 150 after the first: interest accrues on the newly redeemed principal only (from the start date); the first partial is never re-counted.',
                                  **_redeem(30000000, 10000000, 1200, 150), 'remainingExpectedReturnMinor': str(_si(20000000, 1200, 182))},
    'maturitySettlementWithWht': {'principalMinor': '25000000', 'annualRateBps': 1250, 'tenorDays': 182, 'grossInterestMinor': str(_mi),
                                  'taxWithheldMinor': str(_mi * 1000 // 10000), 'netPayableMinor': str(25000000 + _mi - _mi * 1000 // 10000),
                                  'journal': [['2020', 'DEBIT', '25000000'], ['5010', 'DEBIT', str(_mi)], ['2310', 'CREDIT', str(_mi * 1000 // 10000)],
                                              ['2010', 'CREDIT', str(25000000 + _mi - _mi * 1000 // 10000)]]},
    'rolloverPrincipalOnly': {'option': 'PRINCIPAL_ONLY', 'sourcePrincipalMinor': '25000000', 'grossInterestMinor': str(_mi), 'taxWithheldMinor': str(_mi // 10),
                              'newPrincipalMinor': '25000000', 'cashCreditMinor': str(_mi - _mi // 10)},
    'rolloverPrincipalPlusNetInterest': {'option': 'PRINCIPAL_PLUS_NET_INTEREST', 'sourcePrincipalMinor': '25000000', 'grossInterestMinor': str(_mi),
                                         'taxWithheldMinor': str(_mi // 10), 'newPrincipalMinor': str(25000000 + _mi - _mi // 10), 'cashCreditMinor': '0'},
}

def _hu(num, den):
    return (2 * num + den) // (2 * den)


_q = [_hu(100000000 * 1200 * d, 3650000) for d in (90, 181, 273, 365)]
_qt = [_hu(c * 1000, 10000) for c in _q]
WORKED['policy050'] = {
    'description': ('0.5.0 (DEC-2 #1–#3) worked examples on the 0.5.0 policy codes (HALF_UP = nearest kobo, ties up; exact integers). '
                    'Re-derived from the runtime library by admin-a4a5-openapi-parity.spec.ts. Synthetic figures, not a rate or tax determination.'),
    'act365HalfUp': {'calculationPolicyCode': 'SIMPLE_ACT365_HALFUP_V2', 'principalMinor': '100000000', 'annualRateBps': 1200, 'from': '2027-01-01', 'to': '2027-07-02',
                     'days': 182, 'interestMinor': str(_hu(100000000 * 1200 * 182, 3650000)), 'floorWouldBe': str(100000000 * 1200 * 182 // 3650000)},
    'act360HalfUp': {'calculationPolicyCode': 'SIMPLE_ACT360_HALFUP_V1', 'principalMinor': '100000000', 'annualRateBps': 1200, 'from': '2027-01-01', 'to': '2027-07-02',
                     'days': 182, 'interestMinor': str(_hu(100000000 * 1200 * 182, 3600000))},
    'act366LeapSplit': {'calculationPolicyCode': 'SIMPLE_ACT366LEAP_HALFUP_V1', 'principalMinor': '100000000', 'annualRateBps': 1200, 'from': '2027-12-01', 'to': '2028-03-01',
                        'daysNonLeapYear': 31, 'daysLeapYear': 60, 'interestMinor': str(_hu(100000000 * 1200 * (366 * 31 + 365 * 60), 10000 * 133590))},
    'whtBeforePenalty': {'grossInterestMinor': '40000', 'penaltyBps': 3000, 'penaltyMinor': '12000', 'whtRateBps': 1000, 'taxableInterestMinor': '40000',
                         'taxWithheldMinor': '4000', 'netInterestMinor': '24000'},
    'customPartialRollover': {'option': 'CUSTOM_PARTIAL_PRINCIPAL', 'sourcePrincipalMinor': '1000000', 'grossInterestMinor': '100000', 'taxWithheldMinor': '10000',
                              'rolloverPrincipalMinor': '600000', 'newPrincipalMinor': '600000', 'cashCreditMinor': '490000'},
    'quarterlySchedule': {'calculationPolicyCode': 'SIMPLE_ACT365_HALFUP_V2', 'principalMinor': '100000000', 'annualRateBps': 1200, 'startDate': '2027-01-01',
                          'maturityDate': '2028-01-01', 'periodEnds': ['2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01 (final, settles with the maturity)'],
                          'cumulativeGrossMinor': [str(x) for x in _q], 'cumulativeTaxMinor': [str(x) for x in _qt],
                          'periodGrossMinor': [str(_q[0])] + [str(_q[i] - _q[i - 1]) for i in range(1, 4)],
                          'periodTaxMinor': [str(_qt[0])] + [str(_qt[i] - _qt[i - 1]) for i in range(1, 4)],
                          'note': 'Each period = cumulative to its end − already credited; Σ = life-time interest 12,000,000 and tax 1,200,000 exactly.'},
}

ROUTE_OF_FAMILY = {'product': 'POST /products/{productId}/change-requests', 'investment': 'POST /investments/{investmentId}/change-requests',
                   'maturity': 'POST /maturities/{maturityId}/change-requests', 'transaction': 'POST /transactions/{transactionId}/change-requests',
                   'reconciliation': 'POST /finance/reconciliation/{itemId}/change-requests', 'adjustment': 'POST /finance/adjustment-requests',
                   'interest': 'POST /interest-periods/{periodId}/change-requests'}
PEOPLE = {'INVESTMENT_BOOK': 'THREE (preparer, funding verifier, booker independent of both — since 0.3.0)',
          'TRANSACTION_SETTLE': 'THREE (preparer, approver, settlement verifier independent of both — since 0.3.0)',
          'RECONCILIATION_MATCH': 'TWO + importer independence (creates no money)', 'RECONCILIATION_RESOLVE': 'TWO + importer independence (creates no money)'}
# ── 0.7.0-a4a5-ops: operational closeout (additive) ─────────────────────────────────────────────────────────────────
# WHT liability schedule + controlled manual remittance, release-policy activation status, POL-13 opening state and the
# account balance contract. Read from the runtime constants like everything above; checked by admin-a4a5-openapi-parity.spec.ts.
_ops_list = lambda n: _list(n)
WHT_BATCH_STATUSES = _ops_list('WHT_BATCH_STATUSES')
WHT_FAILURE_CODES = _ops_list('WHT_FAILURE_CODES')
WHT_CANCEL_REASONS = _ops_list('WHT_CANCEL_REASONS')
WHT_CORRECTION_REASONS = _ops_list('WHT_CORRECTION_REASONS')
WHT_SOURCE_TYPES = _ops_list('WHT_SOURCE_TYPES')
WHT_CLASS = re.findall(r"[A-Z_]+: '([A-Z_]+)'", re.search(r'export const WHT_CLASSIFICATIONS = \{([^}]*)\}', _src).group(1))
_OPS = open(os.path.join(HERE, '..', '..', '..', 'src', 'modules', 'admin', 'a4a5', 'a4a5-operational.service.ts'), encoding='utf-8').read()
_WHT = open(os.path.join(HERE, '..', '..', '..', 'src', 'modules', 'admin', 'a4a5', 'wht.ts'), encoding='utf-8').read()
_lst = lambda src, n: re.findall(r"'([^']*)'", re.search(r'export const ' + n + r' = \[([^\]]*)\] as const;', src).group(1))
OPENING_READINESS = _lst(_OPS, 'OPENING_STATE_READINESS')
BALANCE_STATES = _lst(_OPS, 'BALANCE_AMOUNT_STATES')
WHT_LINE_STATES = _lst(_WHT, 'WHT_LINE_STATES')
OPENING_CHECKLIST = re.findall(r"\{ id: '(OS-\d)'", _OPS)
if not (WHT_BATCH_STATUSES and WHT_CLASS and OPENING_READINESS and BALANCE_STATES and WHT_LINE_STATES and len(OPENING_CHECKLIST) == 6):
    raise SystemExit('cannot read the operational closeout vocabularies')

TAG_WHT, TAG_REL = 'Finance — WHT remittance', 'Finance — release policy, opening state & balances'
FEATURE_OF_TAG[TAG_WHT] = 'FINANCIAL_LEDGER'
FEATURE_OF_TAG[TAG_REL] = 'FINANCIAL_LEDGER'
ROUTE_OF_FAMILY['wht'] = 'POST /finance/wht/remittance-batches/{batchId}/change-requests'
sha = {'type': 'string', 'pattern': '^[0-9a-f]{64}$'}
nsha = {'type': ['string', 'null'], 'pattern': '^[0-9a-f]{64}$'}
nblocker = {'oneOf': [ref('Blocker'), {'type': 'null'}]}
period_q = [qp('currency', currency, 'Required. NGN only.'), qp('periodStart', date, 'Required. Credits posted on or after this UTC date.'),
            qp('periodEnd', date, 'Required. Credits posted on or before this UTC date (inclusive).')]
for p in period_q:
    p['required'] = True
bal_q = [qp('currency', currency, 'Optional: one currency only.')]

paths.update({
    '/finance/release-policy': {'get': get(TAG_REL, 'getReleasePolicy', 'Release activation status of every policy-register entry and the policy blockers of every action',
        'finance.read', 'ReleasePolicy', [], ' No query parameters. `entries[].activation`: BASELINE_APPROVED (APPROVED in code by DEC-1/DEC-2, no '
        'release decision needed), ACTIVE (APPROVED in code AND the latest intact owner decision equals this release\'s pin), BLOCKED, or '
        'SYNTHETIC_TEST_ONLY (synthetic-test-only mode, never in production). A decision is recorded ONLY by the database owner with '
        'docs/admin/sql/ADMIN_A4A5_RELEASE_DECISION_RECORD.sql (insert-only, versioned, hashes recomputed on every read); no request, header '
        'or flag can declare a policy approved. `actions[].blockers` are exactly the policy blockers prepare / quote / verification / '
        'approval apply (RELEASE_POLICY_NOT_ACTIVE / _STALE / _MISMATCH / RELEASE_DECISION_INTEGRITY, POLICY_NOT_CONFIGURED, '
        'OPENING_STATE_NOT_RECORDED, …).')},
    '/finance/wht/schedule': {'get': get(TAG_WHT, 'getWhtSchedule', 'WHT payable (2310) liability roll-forward and the traced source schedule for one currency and period',
        'finance.read', 'WhtSchedule', [*period_q, qp('whtPolicyCode', {'type': 'string', 'minLength': 3, 'maxLength': 40},
                                                    'Optional: propose a batch for this WHT policy (proposal.amountMinor + proposal.scheduleHash to send to prepare).')],
        ' Every 2310 CREDIT in the period is traced to its source journal line, source (maturity / redemption / rollover / periodic '
        'interest), investment, A3 account, booked WHT policy version and rate, taxable base and classification. Roll-forward: opening + '
        'credits − remittances + corrections (− other debits + other credits, which must be 0) = closing; `liability.identityHolds` and '
        '`liability.negative` are recomputed from posted journals. Unknown classification (UNCLASSIFIED), a credit that disagrees with its '
        'source (SOURCE_MISMATCH), a negative liability, an open period or other 2310 movements are BLOCKERS — never shown as zero. '
        'Redaction: references and ids only — no TIN, no investor name, no bank details. `lines` is the generic reconciliation / tax '
        'schedule export (not a government form, not a filing).')},
    '/finance/wht/remittance-batches': {
        'get': list_get(TAG_WHT, 'listWhtRemittanceBatches', 'List WHT remittance batches', 'finance.read', 'WhtBatchPage',
                        [qp('status', enum(*WHT_BATCH_STATUSES)), qp('currency', currency)]),
        'post': op(TAG_WHT, 'prepareWhtRemittanceBatch', 'Prepare a DRAFT WHT remittance batch pinning the eligible schedule (201; no money, no journal)',
                   'finance.wht.prepare',
                   'Requires `finance.wht.prepare` (re-checked inside the transaction). Pins amount, currency, authority, period, WHT policy, '
                   'clearing account, the individual 2310 credit allocations (one active allocation per credit, database-unique) and the '
                   'schedule hash. The maker sends the amount and hash they reviewed in GET /finance/wht/schedule: any difference → 422 '
                   'ACTION_BLOCKED [WHT_SCHEDULE_STALE]. The period must be closed (periodEnd < today), the clearing account an ASSET account '
                   'that is not per-investor, and — in production — POL-26 must be released (authority, clearing account and WHT policy '
                   'codes inside the recorded owner decision; WHT_AUTHORITY_NOT_CONFIGURED / WHT_CLEARING_ACCOUNT_NOT_APPROVED / '
                   'RELEASE_POLICY_NOT_ACTIVE otherwise) together with every policy of WHT_REMITTANCE_AUTHORIZE / SETTLE. Nothing is '
                   'remitted: the transfer is manual and outside the app. Idempotency-Key required (same key + same body → the same batch, '
                   '201; different body → 422 IDEMPOTENCY_KEY_REUSED).',
                   [H['csrf'], H['idem']], {**ok('WhtBatchDetail', 'Created', '201'), **E(400, 401, 403, 422, 503)}, 'WhtBatchPrepareBody'),
    },
    '/finance/wht/remittance-batches/{batchId}': {'get': get(TAG_WHT, 'getWhtRemittanceBatch',
        'WHT batch detail: pinned allocations, lineage journals, immutable history, available actions and step-up bindings', 'finance.read', 'WhtBatchDetail',
        [pathp('batchId')], ' Allocations stay visible after release (active=false, releasedAt, releaseReason = CANCELLED / FAILED / CORRECTED).')},
    '/finance/wht/remittance-batches/{batchId}/change-requests': {'post': maker(
        TAG_WHT, 'requestWhtRemittanceChange', 'Request WHT_REMITTANCE_AUTHORIZE / SETTLE / CANCEL / CORRECTION', 'finance.read', 'wht',
        'WhtBatchChangeBody', [pathp('batchId')],
        'targetType `wht_remittance_batch`; If-Match = batch etag. DRAFT → AUTHORIZED (AUTHORIZE: three people — maker, independent '
        'money-flow verifier (POST /money-flow-verifications), approver `finance.wht.approve`; the batch preparer may not approve). '
        'Authorisation creates NO journal and claims no payment. AUTHORIZED → POSTED (SETTLE outcome POSTED, checker '
        '`transactions.settle.verify`, independent of the authoriser): only with an imported, unused DEBIT statement line that matches '
        'amount, currency, reference digest (any configured key) and value date; posts ONE journal DR 2310 / CR the pinned clearing '
        'account (template WHT_REMITTANCE_POSTED, source type WHT_REMITTANCE) in the same transaction; the bank reference can never be '
        'reused by a settlement, statement match or another remittance. AUTHORIZED → FAILED (SETTLE outcome FAILED) and DRAFT / '
        'AUTHORIZED → CANCELLED post nothing and release the allocations. POSTED → CORRECTED (CORRECTION, three people, checker '
        '`finance.approve`, independent of the settler): one compensating mirror journal DR clearing / CR 2310 (WHT_REMITTANCE_CORRECTED, '
        'source type WHT_CORRECTION); the original journal stays immutable; allocations released for a new batch. Policy release, the '
        'pinned schedule hash and the actors are re-checked on approval; a moved schedule closes the request STALE. Never blind-retry a '
        'remittance: reconcile the statement first.')},
    '/finance/opening-state': {'get': get(TAG_REL, 'getOpeningState', 'POL-13 opening-state comparison and signed-checklist status (read-only; never seeds or imports)',
        'finance.read', 'OpeningState', bal_q,
        ' Compares the reconciled opening position Finance recorded as the POL-13 owner decision (cut-off date; per currency and ledger '
        'account, signed balance) with the posted ledger at the cut-off. Without a decision: readiness NOT_RECORDED, every recorded figure '
        'null and ledger figures null when no ledger row exists — unknown, never zero; empty A4/A5 tables are not an opening balance. '
        'OS-5 / OS-6 are manual sign-offs (satisfied = null). Dry-run tool for Finance: node scripts/ops/release-value-hash.mjs '
        '--check POL-13 <value.json> (offline shape + hash check).')},
    '/finance/balance-contract/{accountId}': {'get': get(TAG_REL, 'getAccountBalanceContract',
        'Account balance contract `balance-contract/1`: available / posted / reserved, unit and scale, completeness, verified zero vs unknown, reservation dependencies',
        'finance.read', 'BalanceContract', [pathp('accountId'), *bal_q],
        ' The A6 projection is unchanged; this adds the states the screens need. `completeness`: COMPLETE (projection consistent AND the '
        'POL-13 opening state released), INCOMPLETE (consistent, opening state not released — figures are LEDGER_ONLY), UNKNOWN '
        '(projection INCONSISTENT — every amount UNKNOWN). Amount `state`: VERIFIED, VERIFIED_ZERO (a real, complete zero), LEDGER_ONLY, '
        'UNKNOWN (`minor` null). Never render UNKNOWN or LEDGER_ONLY as a verified 0. Each ACTIVE reservation names the action that '
        'consumes it (INVESTMENT_BOOK / TRANSACTION_SETTLE) and the one that releases it (INVESTMENT_FUNDING_RELEASE / TRANSACTION_SETTLE '
        'outcome FAILED) with their current blockers; releasing posts no journal (cash never left 2010).')},
})

PEOPLE.update({'WHT_REMITTANCE_SETTLE': 'TWO + independence (preparer ≠ settlement verifier; verifier ≠ authoriser)',
               'WHT_REMITTANCE_CANCEL': 'TWO (maker, checker finance.wht.approve)'})

decision_view = obj({'decisionId': uuid, 'effectiveVersion': {'type': 'integer', 'minimum': 1}, 'approvedValueSha256': sha, 'approverName': str_,
                     'approverRole': str_, 'decidedOn': date, 'scope': str_, 'evidenceReference': str_, 'intact': bool_})
schemas.update({
    'ReleasePolicy': obj({'mode': enum('PRODUCTION', 'SYNTHETIC_TEST_ONLY'), 'asOf': ts, 'decisionRecord': str_,
                          'entries': {'type': 'array', 'items': ref('ReleasePolicyEntry')}, 'actions': {'type': 'array', 'items': ref('ReleasePolicyAction')}}),
    'ReleasePolicyEntry': obj({'policyId': {'type': 'string', 'pattern': '^POL-[0-9]{2}$'}, 'registerStatus': str_,
                               'activation': enum('ACTIVE', 'BASELINE_APPROVED', 'SYNTHETIC_TEST_ONLY', 'BLOCKED'), 'blocker': nblocker,
                               'expected': {'oneOf': [obj({'effectiveVersion': {'type': 'integer', 'minimum': 1}, 'approvedValueSha256': sha}), {'type': 'null'}],
                                            'description': 'The pin of this release (A4A5_RELEASE_PINS); null = no decision expected / none pinned.'},
                               'recordedDecision': {'oneOf': [decision_view, {'type': 'null'}], 'description': 'Latest recorded owner decision; null = none recorded.'}}),
    'ReleasePolicyAction': obj({'action': enum(*ACTIONS.keys()), 'policies': {'type': 'array', 'items': str_}, 'dependsOn': {'type': 'array', 'items': enum(*ACTIONS.keys())},
                                'releasedBy': {'type': 'array', 'items': enum(*ACTIONS.keys())}, 'blockers': {'type': 'array', 'items': ref('Blocker')}}),
    'WhtLiability': obj({'currency': currency, **{k: minor for k in ['openingMinor', 'creditsMinor', 'remittancesMinor', 'correctionsMinor', 'otherDebitsMinor',
                                                                      'otherCreditsMinor', 'closingMinor']}, 'identityHolds': bool_, 'negative': bool_},
                        extra={'description': 'opening + credits − remittances + corrections − otherDebits + otherCredits = closing (ledger 2310, posted journals only).'}),
    'WhtScheduleLine': obj({'sourceJournalId': uuid, 'sourceJournalReference': str_, 'sourceLineNo': {'type': 'integer', 'minimum': 1},
                            'sourceType': enum(*L['JOURNAL_SOURCE_TYPES']), 'sourceId': str_,
                            'classification': {'type': ['string', 'null'], 'enum': WHT_CLASS + [None]}, 'investmentId': nuuid, 'investmentReference': nstr,
                            'accountId': nuuid, 'accountReference': nstr, 'currency': currency, 'amountMinor': minor_pos, 'sourceTaxMinor': nminor,
                            'taxableBaseMinor': nminor, 'whtPolicyCode': nstr, 'whtRateBps': nint, 'creditPostedOn': date, 'state': enum(*WHT_LINE_STATES),
                            'batchId': nuuid, 'batchReference': nstr, 'batchStatus': {'type': ['string', 'null'], 'enum': WHT_BATCH_STATUSES + [None]}}),
    'WhtSchedule': obj({'currency': currency, 'periodStart': date, 'periodEnd': date, 'unit': enum('MINOR'), 'minorUnitScale': nint,
                        'liability': ref('WhtLiability'),
                        'totals': obj({'creditCount': {'type': 'integer', 'minimum': 0}, **{k: minor for k in ['eligibleMinor', 'allocatedMinor', 'remittedMinor',
                                                                                                                'unclassifiedMinor', 'sourceMismatchMinor']}}),
                        'complete': bool_,
                        'proposal': {'oneOf': [obj({'whtPolicyCode': str_, 'allocationCount': {'type': 'integer', 'minimum': 0}, 'amountMinor': minor, 'scheduleHash': nsha}),
                                               {'type': 'null'}], 'description': 'Only with ?whtPolicyCode: what prepare would pin now.'},
                        'blockers': {'type': 'array', 'items': ref('Blocker')}, 'lines': {'type': 'array', 'items': ref('WhtScheduleLine')}}),
})
wht_item = obj({'id': uuid, 'batchReference': {'type': 'string', 'pattern': '^SFW-[0-9A-HJKMNP-TV-Z]{10}$'}, 'status': enum(*WHT_BATCH_STATUSES), 'version': version,
                'etag': etag, 'currency': currency, 'authorityCode': str_, 'periodStart': date, 'periodEnd': date, 'amountMinor': minor_pos,
                'allocationCount': {'type': 'integer', 'minimum': 1}, 'scheduleHash': sha, 'whtPolicyCode': str_,
                'policyBasis': enum('RELEASE_DECISION', 'SYNTHETIC_TEST_ONLY'), 'releaseDecisionId': nuuid, 'clearingAccountCode': {'type': 'string', 'pattern': '^[0-9]{4}$'},
                'preparedByStaffId': uuid, 'createdAt': ts, 'authorizedAt': nts, 'settledAt': nts,
                'failureCode': {'type': ['string', 'null'], 'enum': WHT_FAILURE_CODES + [None]}, 'referenceMasked': masked, 'valueDate': ndate, 'journalId': nuuid,
                'cancelReasonCode': {'type': ['string', 'null'], 'enum': WHT_CANCEL_REASONS + [None]}, 'cancelledAt': nts,
                'correctionReasonCode': {'type': ['string', 'null'], 'enum': WHT_CORRECTION_REASONS + [None]}, 'correctionJournalId': nuuid, 'correctedAt': nts})
WHT_ACTS = ROUTE_ACTIONS['wht']
schemas['WhtBatchItem'] = wht_item
schemas['WhtBatchPage'] = page_of('WhtBatchItem')
schemas['WhtBatchDetail'] = merge(wht_item, obj({
    'allocations': {'type': 'array', 'items': obj({'lineNo': {'type': 'integer', 'minimum': 1}, 'sourceJournalId': uuid, 'sourceLineNo': {'type': 'integer', 'minimum': 1},
                                                   'sourceType': str_, 'classification': enum(*WHT_CLASS), 'investmentId': nuuid, 'accountId': nuuid, 'currency': currency,
                                                   'amountMinor': minor_pos, 'whtPolicyCode': str_, 'whtRateBps': int_, 'taxableBaseMinor': minor, 'creditPostedOn': date,
                                                   'active': bool_, 'releasedAt': nts, 'releaseReason': {'type': ['string', 'null'], 'enum': ['CANCELLED', 'FAILED', 'CORRECTED', None]}})},
    'journals': {'type': 'array', 'maxItems': 2, 'items': obj({'id': uuid, 'journalReference': str_, 'postingTemplate': enum('WHT_REMITTANCE_POSTED', 'WHT_REMITTANCE_CORRECTED'), 'postedAt': ts})},
    'history': history, 'availableActions': actions_of(*WHT_ACTS), 'stepUp': steps_of(*WHT_ACTS)}))
schemas['WhtBatchPrepareBody'] = obj({'currency': new_currency, 'periodStart': date, 'periodEnd': date,
                                      'whtPolicyCode': {'type': 'string', 'minLength': 3, 'maxLength': 40}, 'authorityCode': {'type': 'string', 'pattern': '^[A-Z0-9][A-Z0-9_-]{1,39}$'},
                                      'clearingAccountCode': {'type': 'string', 'pattern': '^[0-9]{4}$'}, 'expectedAmountMinor': minor_pos, 'expectedScheduleHash': sha})
schemas['WhtBatchChangeBody'] = {'oneOf': [
    reason_only('WHT_REMITTANCE_AUTHORIZE'),
    reason_only('WHT_REMITTANCE_CANCEL', {'reasonCode': enum(*WHT_CANCEL_REASONS)}),
    reason_only('WHT_REMITTANCE_CORRECTION', {'reasonCode': enum(*WHT_CORRECTION_REASONS)}),
    reason_only('WHT_REMITTANCE_SETTLE', {'outcome': enum('POSTED'), 'evidence': obj({
        'statementLineId': {**uuid, 'description': 'The imported DEBIT statement line of the manual bank transfer.'},
        'bankReference': {**safe_ref, 'description': 'The bank reference as printed; stored only as keyed digests + masked tail, never returned.'},
        'valueDate': date, 'evidenceReference': {**safe_ref, 'maxLength': 200, 'description': 'Signed evidence / filing reference (metadata only).'}})}),
    reason_only('WHT_REMITTANCE_SETTLE', {'outcome': enum('FAILED'), 'failureCode': enum(*WHT_FAILURE_CODES), 'evidenceReference': safe_ref}),
]}
schemas['OpeningState'] = obj({'policyId': enum('POL-13'), 'registerStatus': str_, 'scope': str_, 'readiness': enum(*OPENING_READINESS), 'blocker': nblocker,
                               'decision': {'oneOf': [obj({k: v for k, v in decision_view['properties'].items() if k not in ('approvedValueSha256', 'scope')}), {'type': 'null'}]},
                               'cutoffDate': ndate, 'firstLedgerActivityAt': nts, 'unit': enum('MINOR'),
                               'rows': {'type': 'array', 'items': obj({'currency': currency, 'ledgerAccountCode': {'type': 'string', 'pattern': '^[0-9]{4}$'},
                                                                         'recordedMinor': nminor, 'ledgerMinor': nminor,
                                                                         'status': enum('NOT_RECORDED', 'NOT_IN_RECORD', 'MATCH', 'MISMATCH')})},
                               'checklist': {'type': 'array', 'minItems': 6, 'maxItems': 6, 'items': obj({'id': enum(*OPENING_CHECKLIST), 'item': str_,
                                                                                                         'satisfied': {'type': ['boolean', 'null'], 'description': 'null = manual sign-off, not derivable.'}})}})
amount_state = obj({'minor': {**nminor, 'description': 'null exactly when state = UNKNOWN.'}, 'state': enum(*BALANCE_STATES)})
schemas['BalanceAmount'] = amount_state
schemas['BalanceContract'] = obj({
    'accountId': uuid, 'accountReference': str_, 'accountStatus': str_, 'asOf': ts, 'contractVersion': enum('balance-contract/1'), 'unit': enum('MINOR'),
    'openingState': enum('RELEASED', 'NOT_RELEASED'),
    'balances': {'type': 'array', 'items': obj({'currency': currency, 'minorUnitScale': nint, 'projectionStatus': enum('CONSISTENT', 'NO_ACTIVITY', 'INCONSISTENT'),
                                                 'completeness': enum('COMPLETE', 'INCOMPLETE', 'UNKNOWN'),
                                                 'completenessReasons': {'type': 'array', 'items': enum('PROJECTION_INCONSISTENT', 'OPENING_STATE_NOT_RELEASED')},
                                                 'pendingMovementsExcluded': {'type': 'integer', 'minimum': 0}, 'available': ref('BalanceAmount'), 'posted': ref('BalanceAmount'),
                                                 'reserved': ref('BalanceAmount'), 'postedPrincipal': ref('BalanceAmount'), 'identity': str_,
                                                 'mismatches': {'type': 'array', 'items': str_}})},
    'reservations': {'type': 'array', 'items': obj({'reservationId': uuid, 'sourceType': enum('INVESTMENT', 'WITHDRAWAL'), 'sourceId': uuid, 'sourceReference': nstr,
                                                     'sourceStatus': nstr, 'currency': currency, 'amountMinor': minor_pos, 'reservedAt': ts,
                                                     'consumedBy': enum('INVESTMENT_BOOK', 'TRANSACTION_SETTLE'), 'consumeBlockers': {'type': 'array', 'items': ref('Blocker')},
                                                     'releasedBy': enum('INVESTMENT_FUNDING_RELEASE', 'TRANSACTION_SETTLE (outcome FAILED)'),
                                                     'releaseBlockers': {'type': 'array', 'items': ref('Blocker')}, 'ledgerEffectOnRelease': str_})},
    'viewerCanReadReservations': bool_})
# Approval Center safe summary: the WHT keys of approval.service safePayload (never the reference digests).
for k, v in {'batchReference': str_, 'authorityCode': str_, 'allocationCount': int_, 'scheduleHash': sha, 'clearingAccountCode': str_,
             'referenceMasked': masked, 'journalId': nuuid}.items():
    schemas['A4A5ApprovalDetails']['properties'][k] = v

matrix = []
for fam, acts in ROUTE_ACTIONS.items():
    for a in acts:
        s = ACTIONS[a]
        matrix.append({
            'action': a, 'route': ROUTE_OF_FAMILY[fam], 'targetType': s['targetType'], 'makerPermission': s['maker'],
            'checkerPermission': s['checker'], 'independentOf': s['independentOf'],
            'evidenceVerifier': ('checker (transactions.settle.verify) verifies the bound settlement evidence' if a == 'TRANSACTION_SETTLE' else
                                 'checker (investments.funding.verify) verifies posted available cash' if a == 'INVESTMENT_FUNDING_VERIFY' else
                                 'checker (maturities.settlement.verify)' if a == 'MATURITY_SETTLEMENT' else
                                 'checker (investments.redemption.approve) re-verifies the server quote (quoteHash)' if a == 'INVESTMENT_REDEMPTION' else
                                 'checker (investments.rollover.approve) verifies the recorded consent (consent verifier ≠ capturer) and the quote' if a == 'INVESTMENT_ROLLOVER' else
                                 'checker (transactions.settle.verify) verifies the imported bank DEBIT line (amount, currency, reference digest, value date) before the remittance posts' if a == 'WHT_REMITTANCE_SETTLE' else
                                 'independent money-flow verifier re-checks the pinned schedule hash and allocations' if a == 'WHT_REMITTANCE_AUTHORIZE' else None),
            'stepUp': {'maker': {'operation': f'governance.request.{a}', 'targetType': s['targetType'],
                                 'targetId': 'currency code' if s['targetType'] == 'ledger_currency' else f'{s["targetType"]} id (path)',
                                 'targetVersion': 'target version (If-Match)', 'payloadHash': 'SHA-256 of the exact request body bytes'},
                       'checker': {'operation': 'governance.approve | governance.reject', 'targetType': 'admin_approval_request',
                                   'targetId': 'approval request id', 'targetVersion': 'request version (If-Match)', 'payloadHash': 'SHA-256 of the decision body bytes'}},
            'feature': {'A4': ['PRODUCTS_INVESTMENTS'], 'A4_A5': ['PRODUCTS_INVESTMENTS', 'FINANCIAL_LEDGER'], 'A5': ['FINANCIAL_LEDGER']}[s['feature']],
            'policies': s['policies'], 'proposedPermissions': [p for p in (s['maker'], s['checker'], *(['money-flows.verify'] if a in THREE else [])) if p in L['A4A5_PROPOSED_PERMISSION_KEYS']],
            'independentVerification': ({'required': True, 'permission': 'money-flows.verify', 'route': 'POST /money-flow-verifications',
                                         'stepUp': {'operation': 'finance.money-flow.verify', 'targetType': 'admin_approval_request',
                                                    'targetId': 'approval request id', 'targetVersion': 'request version', 'payloadHash': 'SHA-256 of the verification body bytes'},
                                         'rule': 'verifier ≠ maker; approver ≠ maker and ≠ verifier (service + database)'} if a in THREE else {'required': False}),
            'distinctPeople': ('THREE (initiator, independent verifier, approver — 0.5.0)' if a in THREE else PEOPLE.get(a, 'TWO (maker, checker)')),
            'effect': s['effect']})

doc = {
    'openapi': '3.1.0',
    'info': {
        'title': f'Starfetch Admin API — Phase A4 + A5 products, investments, transactions, ledger & reconciliation ({STAGE})',
        'version': VERSION,
        'summary': 'Products and immutable term versions, investment instructions, maturities, deposit/withdrawal transactions, double-entry ledger, statements and reconciliation.',
        'description': (
            'Companion to ADMIN_A1_OPENAPI.yaml, ADMIN_A2_GOVERNANCE_OPENAPI.yaml and ADMIN_A3_INVESTOR_ACCOUNTS_OPENAPI.yaml. All transport rules '
            'apply unchanged: BFF HMAC signing (SF-ADMIN-HMAC-V1), X-Request-ID, CSRF cookie echo, staff session, `{data, meta}` / `{error}` '
            'envelopes, Cache-Control: no-store, UTC timestamps, 64 KiB body limit.\n\n'
            '* Feature gates (default OFF): ADMIN_PRODUCTS_INVESTMENTS_ENABLED=approved-v1 (products, investments, maturities) and '
            'ADMIN_FINANCIAL_LEDGER_ENABLED=approved-v1 (transactions, finance). Both also need ADMIN_STAFF_GOVERNANCE_ENABLED and '
            'ADMIN_INVESTOR_ACCOUNTS_ENABLED. Enabling one never enables the other. Off → 503 FEATURE_UNAVAILABLE {feature}.\n'
            '* The ledger additionally fails closed (FINANCIAL_LEDGER off) without ADMIN_LEDGER_REFERENCE_DIGEST_KEY (≥32 bytes, base64/base64url, not reused '
            'from another admin secret) and ADMIN_LEDGER_REFERENCE_DIGEST_KEY_ID (^[A-Za-z0-9._-]{1,64}$). Rotation: put the old key in '
            'ADMIN_LEDGER_REFERENCE_DIGEST_PREVIOUS_KEYS (`keyId:secret,…`, max 8) — references recorded under a key that is no longer configured '
            'block settlement/matching with REFERENCE_KEY_ROTATED. ADMIN_A4A5_POLICY_MODE=synthetic-test-only is ignored in production.\n'
            '* 0.5.1 erratum (additive, no schema change): (1) the synthetic fixtures were regenerated from coherent per-resource flows and '
            'are checked semantically, not only by JSON Schema — funding is the consumed reservation of the ORIGINAL cash booking (historical; '
            'null for rollover-funded investments), outstanding = invested − redeemed, every figure re-derived from the investment\'s own term; '
            'new fixture getInvestment.200.rollover-funded. (2) The database now also binds the booking / rollover maturity schedule to the '
            'immutable term and the approval instant (start date = UTC date of the executing approval, due date = start + tenor, the term\'s '
            'calculation policy, expected return = the policy\'s interest). The API computes these figures itself, so no request or response '
            'changes; a write that disagrees is refused by the database and nothing is posted.\n'
            '* 0.7.0-a4a5-ops (operational closeout, additive; 0.6.0 is the separate A6/A7 document): GET /finance/release-policy (versioned, '
            'owner-recorded, insert-only release decisions; a register entry other than the DEC-1/DEC-2 baseline is usable in production only '
            'when APPROVED in code AND pinned by the release AND recorded intact), WHT payable schedule + controlled MANUAL remittance batches '
            '(prepare → three-person authorise → evidence-bound settle posting DR 2310 / CR approved clearing → compensating correction), '
            'POL-13 opening-state comparison (read-only) and the account balance contract balance-contract/1. Every money step is blocked in '
            'production until the named owner decisions exist (POL-13, POL-16, POL-26 and the policies of each action). No existing operation, '
            'schema property or status code changed; A4A5ApprovalDetails gained the WHT batch keys.\n'
            '* Every effect is a maker REQUEST (202 + PENDING A2 approval) decided ONLY in the A2 Approval Center (POST /approvals/{id}/approve|reject). '
            'Direct writes exist only for non-financial staging: create/patch a DRAFT product, prepare a DRAFT investment or transaction, '
            'import a statement. None of them moves or posts money.\n'
            '* Approval ≠ settlement ≠ posting. Money is credited only when TRANSACTION_SETTLE (outcome SETTLED) is approved with exact '
            'evidence; settlement and posting are one atomic database transaction (POSTED). Every posting is one balanced journal per currency.\n'
            '* Production policy mode: actions depending on a PENDING policy-register entry are BLOCKED (POLICY_NOT_CONFIGURED / '
            'PERMISSION_NOT_APPROVED / TAX_POLICY_NOT_CONFIRMED) — see x-starfetch-policy-register (status + approval source). 0.4.0: management '
            'APPROVED simple interest, interest at maturity by default, configurable approved terms, early (full / partial) redemption with a 30 % '
            'penalty on the attributable interest, rollover with consent, and maker-checker; WHT 10 % awaits Finance / Compliance confirmation. '
            'UNSUPPORTED entries (DPM / NDPM returns) are blocked in every mode.\n'
            '* GET /governance/capabilities (A2 transport, documented here for 0.4.0) reports the viewer, every feature with its dependencies '
            'and the collection-level direct actions (PRODUCT_DRAFT_CREATE, INVESTMENT_PREPARE, TRANSACTION_PREPARE, STATEMENT_IMPORT).\n'
            '* Amounts are positive integer minor units as decimal strings; one currency per journal; NGN only for new records; null = '
            'unavailable (never zero).\n'
            '* Blockers are CODE STRINGS (x-starfetch-blocker-labels; unknown → x-starfetch-blocker-fallback-label, still blocked).\n'
            '* Lists return {items, page, pageSize, total} inside `data`.\n'
            '* The action matrix (maker, checker, independence, step-up, versions, feature, policies, effect) is x-starfetch-action-matrix.'),
        'license': {'name': 'Proprietary — Starfetch Invest Ltd', 'identifier': 'LicenseRef-Proprietary'}},
    'servers': [{'url': 'https://starfetch-api.vercel.app/api/v1/admin', 'description': 'Production backend — A4/A5 NOT deployed. Never use for integration testing.'}],
    'tags': [{'name': n} for n in FEATURE_OF_TAG],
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
    'x-starfetch-action-matrix': matrix,
    'x-starfetch-state-machine': TRANSITIONS,
    'x-starfetch-policy-register': [{'id': k, **v} for k, v in POLICIES.items()],
    'x-starfetch-proposed-permissions': L['A4A5_PROPOSED_PERMISSION_KEYS'],
    'x-starfetch-worked-examples': WORKED,
    'x-starfetch-decisions': DECISIONS,
    'x-starfetch-calculation-policies': [{'code': k, **v, 'default': k == DEFAULT_CALC} for k, v in CALC_POLICY_TABLE.items()],
    'x-starfetch-three-person-actions': THREE,
}


class NoAlias(yaml.SafeDumper):
    def ignore_aliases(self, data):
        return True


with open(OUT, 'w', encoding='utf-8', newline='\n') as f:
    f.write('# GENERATED by docs/admin/tools/gen-a4a5-openapi.py — edit the generator, not this file.\n')
    yaml.dump(doc, f, Dumper=NoAlias, sort_keys=False, allow_unicode=True, width=140)
with open(OUT[:-5] + '.json' if OUT.endswith('.yaml') else OUT + '.json', 'w', encoding='utf-8', newline='\n') as f:
    json.dump(doc, f, indent=1, ensure_ascii=False)
    f.write('\n')
# parity self-check: the YAML re-loads to exactly the JSON document
if yaml.safe_load(open(OUT, encoding='utf-8')) != json.load(open(OUT[:-5] + '.json', encoding='utf-8')):
    raise SystemExit('YAML/JSON parity failed')
print('paths', len(paths), 'operations', sum(len(v) for v in paths.values()), 'schemas', len(schemas), 'actions', len(matrix), 'blockers', len(BLOCKERS))
