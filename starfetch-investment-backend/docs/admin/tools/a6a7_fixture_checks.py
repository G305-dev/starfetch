"""Schema + semantic checks of the A6/A7 fixtures (used by gen-a6a7-fixtures.py before writing and by
check-a6a7-fixtures.py on a written directory). Exact integer arithmetic only.

Schema: every response validates (JSON Schema 2020-12, formats checked) against the documented response of its operation
and status (the `{data, meta}` / `{error}` envelope included); every request body validates against the documented
request body. Unknown fields are refused (closed schemas).

Semantics (beyond JSON Schema; a fixture breaking one is refused):
  envelope   2xx ⇒ data + meta, no error; error ⇒ the status ↔ code table below; 422 ACTION_BLOCKED has ≥1 blocker;
             503 names the operation's feature; 409 stale carries currentVersion; Cache-Control no-store (except the
             generic unknown-route 404).
  headers    Idempotency-Key / If-Match / X-SF-Step-Up present exactly as the route matrix requires on 2xx writes; token
             values are placeholders; a 2xx PATCH answers version = If-Match + 1.
  views      etag = "<version>" everywhere; pages: |items| ≤ pageSize ≤ max, total ≥ |items|, total = |items| on a short
             first page; request / campaign kind matches the route; DRAFT ⇒ no approved version / time and the draft time
             lives on currentVersion; cancel UNAVAILABLE ⇔ COMPLETED / CANCELLED; campaign publish never AVAILABLE while
             D-37 is unresolved; delivery label = label table; e-mail never DELIVERED / READ, in-app never ACCEPTED;
             SUPPRESSED ⇔ suppressionReason; settings etag = versionNo, isDefault ⇔ versionNo 0; SMS / PUSH UNSUPPORTED;
             preview exceedsCap ⇔ eligibleCount > recipientCap; inbox read ⇔ readAt; 202 = PENDING request of the
             route's action and target type with details = {action}.
  A6 money   trial balance totals = Σ accounts, balanced ⇔ (Σdebit = Σcredit ∧ Σclosing debit = Σclosing credit),
             closing split consistent with the signed normal balance, AS_OF / RANGE fields exclusive, control check MATCH ⇔
             equal and NOT_APPLICABLE ⇔ not all journals included; account balance CONSISTENT ⇒ available = postedCash −
             reserved = journal cash − reserved, INCONSISTENT ⇒ every figure null with ≥1 mismatch; obligations
             Σ countsByDueState = total (no dueState filter), daysOverdue ⇔ OVERDUE, amountStatus UNAVAILABLE ⇔ amount null.
"""
import json
from urllib.parse import parse_qs, urlsplit

from jsonschema import Draft202012Validator
from referencing import Registry
from referencing.jsonschema import DRAFT202012

URI = 'urn:starfetch:a6a7'
ERROR_CODES = {
    400: {'VALIDATION_FAILED', 'IDEMPOTENCY_KEY_REQUIRED'},
    401: {'UNAUTHENTICATED'},
    403: {'FORBIDDEN', 'CSRF_REJECTED', 'CSRF_VALIDATION_FAILED', 'STEP_UP_REQUIRED', 'STEP_UP_INVALID', 'SELF_APPROVAL_FORBIDDEN'},
    404: {'NOT_FOUND'},
    409: {'RESOURCE_VERSION_STALE', 'APPROVAL_ALREADY_PENDING', 'CONFLICT'},
    422: {'ACTION_BLOCKED', 'IDEMPOTENCY_KEY_REUSED'},
    428: {'PRECONDITION_REQUIRED'},
    429: {'RATE_LIMITED'},
    503: {'FEATURE_UNAVAILABLE'},
}
PLACEHOLDERS = {'Idempotency-Key': '<idempotency-key>', 'X-SF-Step-Up': '<step-up-token>', 'X-CSRF-Token': '<csrf-token>',
                'Authorization': 'Bearer <investor-access-token>'}


def load_doc(path):
    with open(path, encoding='utf-8') as f:
        return json.load(f)


def _esc(p):
    return p.replace('~', '~0').replace('/', '~1')


class Checker:
    def __init__(self, doc):
        self.doc = doc
        self.registry = Registry().with_resource(URI, DRAFT202012.create_resource(doc))
        self.rows = {r['operationId']: r for r in doc['x-starfetch-route-matrix']}
        self.labels = doc['x-starfetch-delivery-status-labels']
        self._v = {}

    def validator(self, pointer):
        if pointer not in self._v:
            self._v[pointer] = Draft202012Validator({'$ref': f'{URI}#{pointer}'}, registry=self.registry, format_checker=Draft202012Validator.FORMAT_CHECKER)
        return self._v[pointer]

    def schema_errors(self, pointer, value):
        return [f'{"/".join(map(str, e.absolute_path)) or "<root>"}: {e.message[:160]}' for e in self.validator(pointer).iter_errors(value)]

    def response_pointer(self, method, path, status):
        op = self.doc['paths'][path][method]
        r = op['responses'].get(str(status))
        if r is None:
            return None
        if '$ref' in r:
            return '/components/responses/' + r['$ref'].split('/')[-1] + '/content/application~1json/schema'
        return f'/paths/{_esc(path)}/{method}/responses/{status}/content/application~1json/schema'

    # ── one fixture ───────────────────────────────────────────────────────────────────────────────────────────────
    def check(self, name, f):
        out = []
        P = lambda msg: out.append(f'{name}: {msg}')
        try:
            method, path = f['operation'].split(' ', 1)
            method = method.lower()
            op = self.doc['paths'][path][method]
        except (KeyError, ValueError):
            return [f'{name}: unknown operation {f.get("operation")!r}']
        if op['operationId'] != f.get('operationId'):
            P(f'operationId {f.get("operationId")} ≠ {op["operationId"]}')
        row = self.rows[op['operationId']]
        status, resp, req = f.get('status'), f.get('response'), f.get('request') or {}
        if not name.startswith(f'{op["operationId"]}.{status}'):
            P('file name must start with operationId.status')
        ptr = self.response_pointer(method, path, status)
        if ptr is None:
            return out + [f'{name}: status {status} not documented for {f["operation"]}']
        for e in self.schema_errors(ptr, resp):
            P(f'response schema: {e}')
        if req.get('body') is not None and 'requestBody' in op and status < 300:
            ref = op['requestBody']['content']['application/json']['schema']['$ref']
            for e in self.schema_errors('/components/schemas/' + ref.split('/')[-1], req['body']):
                P(f'request body schema: {e}')
        headers = req.get('headers') or {}
        for h, v in headers.items():
            if h in PLACEHOLDERS and v != PLACEHOLDERS[h]:
                P(f'header {h} must be the placeholder {PLACEHOLDERS[h]}')
        generic404 = status == 404 and isinstance(resp, dict) and str((resp.get('error') or {}).get('message', '')).startswith('Cannot ')
        if 'no-store' not in str(f.get('cacheControl', '')) and not generic404:
            P('Cache-Control must be no-store')
        if not isinstance(resp, dict):
            return out + [f'{name}: response must be an object']
        if status < 300:
            if 'error' in resp or 'data' not in resp or 'meta' not in resp:
                P('2xx must be {data, meta}')
            if row['idempotencyKey'] and 'Idempotency-Key' not in headers:
                P('2xx write without Idempotency-Key')
            if row['ifMatch'] and 'If-Match' not in headers:
                P('2xx write without If-Match')
            if row['stepUp'] and 'X-SF-Step-Up' not in headers:
                P('2xx write without step-up')
            if isinstance(resp.get('data'), (dict, list)):
                self.semantic(P, op['operationId'], row, req, resp['data'], headers, method)
        else:
            err = resp.get('error') if isinstance(resp.get('error'), dict) else {}
            if 'data' in resp:
                P('error response must not carry data')
            code, ctx = err.get('code'), err.get('context') or {}
            if code not in ERROR_CODES.get(status, set()):
                P(f'error code {code} not allowed for {status}')
            if code == 'ACTION_BLOCKED' and not ctx.get('blockers'):
                P('ACTION_BLOCKED without blockers')
            if code == 'FEATURE_UNAVAILABLE' and ctx.get('feature') not in (row['feature'], 'STAFF_GOVERNANCE', 'INVESTOR_ACCOUNTS'):
                P(f'503 feature {ctx.get("feature")} ≠ {row["feature"]}')
            if code == 'RESOURCE_VERSION_STALE' and not isinstance(ctx.get('currentVersion'), int):
                P('409 stale without currentVersion')
            if op['operationId'] == 'publishCampaign' and status == 422 and ctx.get('blockers') != ['MARKETING_DELIVERY_BLOCKED']:
                P('publish must be blocked by MARKETING_DELIVERY_BLOCKED (D-37)')
        return out

    # ── semantics of success views ────────────────────────────────────────────────────────────────────────────────
    def semantic(self, P, oid, row, req, d, headers, method):
        def walk(x, path='data'):
            if isinstance(x, dict):
                if 'etag' in x and 'version' in x and x['etag'] != f'"{x["version"]}"':
                    P(f'{path}: etag {x["etag"]} ≠ "{x["version"]}"')
                for k, v in x.items():
                    walk(v, f'{path}.{k}')
            elif isinstance(x, list):
                for i, v in enumerate(x):
                    walk(v, f'{path}[{i}]')
        walk(d)
        if isinstance(d, dict) and 'items' in d and 'total' in d:
            n = len(d['items'])
            if n > d['pageSize'] or d['total'] < n or (d['page'] == 1 and n < d['pageSize'] and d['total'] != n):
                P(f'page inconsistent: items {n}, pageSize {d["pageSize"]}, total {d["total"]}')
        if oid in ('updateNotificationRequest', 'updateCampaign') and headers.get('If-Match'):
            if d['version'] != int(headers['If-Match'].strip('W/"')) + 1:
                P('PATCH must answer version = If-Match + 1')
        campaign = oid.endswith('Campaign') or oid in ('listCampaigns', 'createCampaign', 'getCampaignAudiencePreview')
        for r in (d.get('items', []) if isinstance(d, dict) and oid in ('listNotificationRequests', 'listCampaigns') else
                  [d] if oid in ('getNotificationRequest', 'getCampaign', 'createNotificationRequest', 'createCampaign', 'updateNotificationRequest',
                                 'updateCampaign', 'cancelNotificationRequest', 'cancelCampaign') else []):
            self.request_view(P, r, 'CAMPAIGN' if campaign else 'MANUAL')
        if oid in ('listNotificationDeliveries',):
            for x in d['items']:
                self.delivery(P, x)
        if oid == 'getNotificationDelivery':
            self.delivery(P, d)
            if d['attemptCount'] < len(d['attempts']) or [a['attemptNo'] for a in d['attempts']] != sorted(a['attemptNo'] for a in d['attempts']):
                P('attempts inconsistent')
        if oid in ('getNotificationTemplate', 'createNotificationTemplate', 'createNotificationTemplateVersion'):
            vs = d['versions']
            if [v['versionNo'] for v in vs] != sorted((v['versionNo'] for v in vs), reverse=True):
                P('versions must be newest first')
            if sum(1 for v in vs if v['status'] == 'DRAFT') > 1:
                P('at most one DRAFT version')
            if d['activeVersion'] and not any(v['id'] == d['activeVersion']['id'] and v['status'] == 'APPROVED' and v['contentHash'] == d['activeVersion']['contentHash'] for v in vs):
                P('activeVersion must be the APPROVED version listed')
        if oid == 'getNotificationSettings':
            if d['etag'] != f'"{d["versionNo"]}"' or d['isDefault'] != (d['versionNo'] == 0):
                P('settings etag / isDefault inconsistent')
        if oid == 'getNotificationChannels':
            for c in d['channels']:
                if (c['channel'] in ('SMS', 'PUSH')) != (c['status'] == 'UNSUPPORTED'):
                    P(f'channel {c["channel"]} status {c["status"]}')
            if d['features']['marketingDelivery'] != 'BLOCKED' or d['features']['marketingBlocker'] != 'D-37_CONSENT_STANDARD_UNRESOLVED':
                P('marketing delivery must be BLOCKED by D-37')
        if oid in ('getNotificationAudiencePreview', 'getCampaignAudiencePreview') and d['exceedsCap'] != (d['eligibleCount'] > d['recipientCap']):
            P('exceedsCap inconsistent')
        if oid in ('listStaffInbox', 'listInvestorNotifications'):
            for x in d['items']:
                if x['read'] != (x['readAt'] is not None):
                    P('inbox read ⇔ readAt')
        if oid in ('markStaffInboxRead', 'markInvestorNotificationRead') and (not d['read'] or d['readAt'] is None):
            P('mark-read must answer read with readAt')
        if row['approvalAction']:
            a = next(x for x in self.doc['x-starfetch-action-matrix'] if x['action'] == row['approvalAction'])
            if d.get('status') != 'PENDING' or d.get('action') != a['action'] or (d.get('target') or {}).get('type') != a['targetType']:
                P('202 must be a PENDING request of the route action / target type')
            if d.get('details') != {'action': a['action']}:
                P('A7 approval details must be {action} only')
        if oid == 'getTrialBalance':
            self.trial_balance(P, d)
        if oid == 'getAccountBalances':
            for b in d['balances']:
                self.balance(P, b)
        if oid == 'listObligations':
            q = parse_qs(urlsplit(req.get('path', '')).query)
            if 'dueState' not in q and sum(d['countsByDueState'].values()) != d['total']:
                P('Σ countsByDueState ≠ total')
            for o in d['items']:
                if (o['daysOverdue'] is not None) != (o['dueState'] == 'OVERDUE'):
                    P('daysOverdue ⇔ OVERDUE')
                if (o['amountStatus'] == 'UNAVAILABLE') != (o['amountMinor'] is None):
                    P('amountStatus UNAVAILABLE ⇔ amount null')
                if o['storedStatus'] in ('SETTLED', 'REDEEMED', 'ROLLED_OVER') and o['dueState'] != o['storedStatus']:
                    P('terminal stored status must be the due state')

    def request_view(self, P, r, kind):
        if r['kind'] != kind:
            P(f'kind {r["kind"]} on a {kind} route')
        if r['status'] == 'DRAFT' and (r['scheduledFor'] is not None or r.get('approvedVersion') is not None):
            P('DRAFT must not carry an approved time / version (the requested time is currentVersion.scheduledFor)')
        acts = r.get('availableActions')
        if acts:
            if (acts['cancel']['state'] == 'UNAVAILABLE') != (r['status'] in ('COMPLETED', 'CANCELLED')):
                P('cancel UNAVAILABLE ⇔ COMPLETED / CANCELLED')
            if 'publish' in acts and acts['publish']['state'] == 'AVAILABLE':
                P('campaign publish must never be AVAILABLE while D-37 is unresolved')
            if 'publish' in acts and acts['publish']['state'] == 'BLOCKED' and 'MARKETING_DELIVERY_BLOCKED' not in acts['publish']['blockers']:
                P('blocked publish must list MARKETING_DELIVERY_BLOCKED')
            if (kind == 'CAMPAIGN') != ('publish' in acts):
                P('publish action only (and always) on campaigns')
        if 'deliveryCounts' in r and r['status'] == 'DRAFT' and any(r['deliveryCounts'].values()):
            P('a DRAFT has no deliveries')

    def delivery(self, P, x):
        if x['statusLabel'] != self.labels[x['status']]:
            P(f'statusLabel ≠ label of {x["status"]}')
        if x['channel'] == 'EMAIL' and x['status'] in ('DELIVERED', 'READ'):
            P('e-mail never DELIVERED / READ')
        if x['channel'] == 'IN_APP' and x['status'] == 'ACCEPTED':
            P('in-app never ACCEPTED')
        if (x['status'] == 'SUPPRESSED') != (x['suppressionReason'] is not None):
            P('SUPPRESSED ⇔ suppressionReason')
        if (x['status'] == 'ACCEPTED') != (x['acceptedAt'] is not None):
            P('ACCEPTED ⇔ acceptedAt')

    def trial_balance(self, P, d):
        accts = d['accounts']
        S = lambda k: sum(int(a[k]) for a in accts)
        t = d['totals']
        for k in ('debitMinor', 'creditMinor', 'closingDebitBalanceMinor', 'closingCreditBalanceMinor'):
            if int(t[k]) != S(k):
                P(f'totals.{k} ≠ Σ accounts')
        bal = int(t['debitMinor']) == int(t['creditMinor']) and int(t['closingDebitBalanceMinor']) == int(t['closingCreditBalanceMinor'])
        if t['balanced'] != bal:
            P('balanced flag inconsistent with the totals')
        for a in accts:
            signed = int(a['closingBalanceMinor'])
            debit_positive = signed if a['normalBalance'] == 'DEBIT' else -signed
            if (int(a['closingDebitBalanceMinor']), int(a['closingCreditBalanceMinor'])) != (max(debit_positive, 0), max(-debit_positive, 0)):
                P(f'{a["ledgerAccountCode"]}: closing split inconsistent with the signed balance')
            if d['mode'] == 'AS_OF':
                movement = int(a['debitMinor']) - int(a['creditMinor'])
                if debit_positive != movement:
                    P(f'{a["ledgerAccountCode"]}: AS_OF closing ≠ debit − credit')
            else:
                opening = int(a['openingBalanceMinor'])
                movement = int(a['debitMinor']) - int(a['creditMinor'])
                if signed != opening + (movement if a['normalBalance'] == 'DEBIT' else -movement):
                    P(f'{a["ledgerAccountCode"]}: RANGE closing ≠ opening + movement')
        if d['mode'] == 'AS_OF' and (d['asOf'] is None or d['dateFrom'] is not None or d['dateTo'] is not None or any(a['openingBalanceMinor'] is not None for a in accts)):
            P('AS_OF fields inconsistent')
        if d['mode'] == 'RANGE' and (d['asOf'] is not None or d['dateFrom'] is None or d['dateTo'] is None or any(a['openingBalanceMinor'] is None for a in accts)):
            P('RANGE fields inconsistent')
        for c in d['controlChecks']:
            if (c['status'] == 'NOT_APPLICABLE') != (not d['includesAllPostedJournals']):
                P('control check NOT_APPLICABLE ⇔ not all journals included')
            if c['status'] != 'NOT_APPLICABLE' and (c['status'] == 'MATCH') != (c['ledgerMinor'] == c['comparedMinor']):
                P('control check MATCH ⇔ equal')

    def balance(self, P, b):
        st = b['status']
        if st == 'INCONSISTENT':
            if not b['mismatches'] or any(b[k] is not None for k in ('postedCashMinor', 'reservedMinor', 'availableMinor', 'postedPrincipalMinor')):
                P('INCONSISTENT ⇒ every figure null and ≥1 mismatch')
            return
        if b['mismatches']:
            P(f'{st} must have no mismatches')
        cash, res, avail = int(b['postedCashMinor']), int(b['reservedMinor']), int(b['availableMinor'])
        if avail != cash - res or cash != int(b['evidence']['journalCashMinor']) or int(b['postedPrincipalMinor']) != int(b['evidence']['journalPrincipalMinor']):
            P('available ≠ postedCash − reserved, or figures ≠ journal evidence')
        if res != int(b['evidence']['activeInvestmentFundingReservedMinor']) + int(b['evidence']['activeWithdrawalReservedMinor']):
            P('reserved ≠ Σ active reservations')
        if st == 'NO_ACTIVITY' and (cash, res, int(b['postedPrincipalMinor'])) != (0, 0, 0):
            P('NO_ACTIVITY must be zero')


def check_fixtures(doc, fixtures):
    c = Checker(doc)
    out = []
    for name in sorted(fixtures):
        out.extend(c.check(name, fixtures[name]))
    return out
