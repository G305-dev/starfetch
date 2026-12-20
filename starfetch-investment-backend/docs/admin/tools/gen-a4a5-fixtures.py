#!/usr/bin/env python3
"""Synthetic A4/A5 contract fixtures (success / error / blocked) for Emmanuel's frontend — generated, then VALIDATED against
docs/admin/ADMIN_A4_A5_OPENAPI.json with a standard JSON Schema 2020-12 validator (and again, strictly, by
src/modules/admin/a4a5/admin-a4a5-openapi-parity.spec.ts with the repo validator).

Every value is synthetic (UUIDs 0000…/a4a5…, references SF?-SYNTH…, names "Synthetic …"). Nothing here is a real person,
account, bank reference, rate or commercial term. Do not seed these into any database.

    python3 docs/admin/tools/gen-a4a5-fixtures.py docs/admin/ADMIN_A4_A5_OPENAPI.json docs/admin/fixtures/a4a5
"""
import json, os, sys
from jsonschema import Draft202012Validator
from referencing import Registry, Resource
from referencing.jsonschema import DRAFT202012

SPEC, OUT = sys.argv[1], sys.argv[2]
doc = json.load(open(SPEC, encoding='utf-8'))


def U(n):
    return f'00000000-0000-4000-8000-{n:012d}'


def ref(prefix, n):
    alphabet = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
    s, x = '', n
    for _ in range(10):
        s = alphabet[x % 32] + s
        x //= 32
    return f'{prefix}-{s}'


T0, T1, T2 = '2026-12-01T09:00:00.000Z', '2026-12-01T10:30:00.000Z', '2026-12-02T08:15:00.000Z'
# 0.5.1 coherent scenarios: every timestamp follows one synthetic flow per resource (no value inherited from another
# resource). SFV-301: approved 09:30, funded 10:45 from the deposit posted at T1, booked at T2 (start date = booking date).
T_INV_APPROVED, T_INV_FUNDED = '2026-12-01T09:30:00.000Z', '2026-12-01T10:45:00.000Z'
T_WD_CREATED, T_WD_APPROVED = '2026-12-01T11:00:00.000Z', '2026-12-01T11:30:00.000Z'
RID = 'a4a5-fixture-request-0001'
STAFF = {'maker': U(901), 'checker': U(902), 'verifier': U(903), 'booker': U(904)}
L_CONSENT = ['SIGNED_INSTRUCTION', 'RECORDED_CALL', 'REGISTERED_EMAIL', 'INVESTOR_PORTAL']
ACCT, ACCT_REF, PRODUCT, TERM1, TERM2, INV, MAT, TX, TXW, JRN, JRN2, STMT, LINE, ITEM, RES, APR, BANK = (
    U(101), ref('SFI', 101), U(201), U(211), U(212), U(301), U(401), U(501), U(502), U(601), U(602), U(701), U(711), U(801), U(311), U(951), U(121))


def act(state, perm, checker=None, blockers=(), approval=None):
    a = {'state': state, 'requiredPermission': perm, 'blockers': list(blockers)}
    if checker and state != 'UNAVAILABLE':  # runtime: UNAVAILABLE carries no checker permission
        a['checkerPermission'] = checker
    if approval:
        a['approvalRequestId'] = approval
    return a


def step(action, target_type, target_id, version):
    return {'operation': f'governance.request.{action}', 'targetType': target_type, 'targetId': target_id, 'targetVersion': version}


M = {a['action']: a for a in doc['x-starfetch-action-matrix']}


def actions(names, overrides=None, target_type=None, target_id=None, version=None):
    overrides = overrides or {}
    out_a, out_s = {}, {}
    for n in names:
        m = M[n]
        out_a[n] = overrides.get(n) or act('AVAILABLE', m['makerPermission'], m['checkerPermission'])
        out_s[n] = step(n, target_type, target_id, version)
    return out_a, out_s


terms_v1 = {'productTermVersionId': TERM1, 'version': 1, 'status': 'APPROVED', 'currency': 'NGN', 'minAmountMinor': '10000000', 'maxAmountMinor': '5000000000',
            'tenorDays': 182, 'annualRateBps': 1250, 'calculationPolicyCode': 'SYNTHETIC_SIMPLE_ACT365_FLOOR', 'calculationPolicyStatus': 'SYNTHETIC_TEST_ONLY',
            'dayCountConvention': 'ACT_365', 'roundingMode': 'FLOOR', 'eligibility': ['INDIVIDUAL', 'CORPORATE'], 'effectiveFrom': '2026-12-01', 'termsReference': 'SYNTH-TERMSHEET-001',
            'interestPaymentFrequency': 'AT_MATURITY', 'earlyRedemptionAllowed': True, 'earlyRedemptionPenaltyBps': 3000, 'partialRedemptionAllowed': True,
            'minRedemptionMinor': '1000000', 'minRemainingPrincipalMinor': '10000000',
            'rolloverOptions': ['PRINCIPAL_ONLY', 'PRINCIPAL_PLUS_NET_INTEREST', 'CUSTOM_PARTIAL_PRINCIPAL'],
            'withholdingTaxPolicyCode': 'WHT_10PCT_V1', 'withholdingTaxPolicyStatus': 'PENDING_CONFIRMATION',
            'contentHash': 'a' * 64, 'approvedAt': T1, 'approvedByStaffId': STAFF['checker'], 'approvalRequestId': U(950), 'createdAt': T0}
# A terms change of a published product creates APPROVED version n+1 through PRODUCT_TERMS_CHANGE; it serves new instructions only after PRODUCT_PUBLISH.
terms_v2 = {**terms_v1, 'productTermVersionId': TERM2, 'version': 2, 'status': 'APPROVED', 'annualRateBps': 1300, 'contentHash': 'b' * 64,
            'approvedAt': T2, 'approvedByStaffId': STAFF['checker'], 'approvalRequestId': U(959), 'createdAt': T2}
product_item = {'productId': PRODUCT, 'productReference': ref('SFP', 201), 'name': 'Synthetic 182-day Fixed Note', 'solutionCode': 'FIXED_NOTE',
                'status': 'PUBLISHED', 'version': 5, 'etag': '"5"', 'publishedTermVersionId': TERM1, 'publishedTermVersion': 1, 'createdAt': T0, 'updatedAt': T2}
pa, ps = actions(['PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE'], {
    'PRODUCT_APPROVE': act('UNAVAILABLE', 'products.draft', 'products.approve', []),
    'PRODUCT_PUBLISH': act('AVAILABLE', 'products.publish', 'products.approve'),
    'PRODUCT_DEACTIVATE': act('BLOCKED', 'products.deactivate.request', 'products.approve', ['PERMISSION_NOT_APPROVED']),
    'PRODUCT_TERMS_CHANGE': act('AVAILABLE', 'products.rate-change.request', 'products.approve'),
}, 'product', PRODUCT, 5)
pa['EDIT_DRAFT'] = act('UNAVAILABLE', 'products.draft', None, [])
product_detail = {**product_item, 'terms': {'draft': None, 'published': terms_v1, 'latestApproved': terms_v2, 'versions': [terms_v2, terms_v1]},
                  'publishedAt': T1, 'deactivatedAt': None, 'investmentCount': 1,
                  'history': [{'occurredAt': T0, 'event': 'PRODUCT_DRAFT_CREATED', 'approvalRequestId': None, 'fromStatus': None, 'toStatus': 'DRAFT'},
                              {'occurredAt': T1, 'event': 'PRODUCT_APPROVED', 'approvalRequestId': U(950), 'fromStatus': 'DRAFT', 'toStatus': 'APPROVED'},
                              {'occurredAt': T1, 'event': 'PRODUCT_PUBLISHED', 'approvalRequestId': U(952), 'fromStatus': 'APPROVED', 'toStatus': 'PUBLISHED'},
                              {'occurredAt': T2, 'event': 'PRODUCT_TERMS_VERSION_ADDED', 'approvalRequestId': U(959), 'fromStatus': 'PUBLISHED', 'toStatus': 'PUBLISHED'}],
                  'availableActions': pa, 'stepUp': ps}

inv_item = {'investmentId': INV, 'investmentReference': ref('SFV', 301), 'accountId': ACCT, 'accountReference': ACCT_REF, 'productId': PRODUCT,
            'productReference': ref('SFP', 201), 'productTermVersionId': TERM1, 'termVersion': 1, 'solutionCode': 'FIXED_NOTE',
            'solutionName': 'Synthetic 182-day Fixed Note', 'requestedAmountMinor': '25000000', 'amountInvestedMinor': '25000000', 'currency': 'NGN',
            'status': 'BOOKED', 'startDate': '2026-12-02', 'maturityDate': '2027-06-02', 'currentValueMinor': '25000000', 'totalReturnMinor': None,
            'redeemedPrincipalMinor': '0', 'outstandingPrincipalMinor': '25000000', 'rolledOverFromInvestmentId': None, 'closedAt': None,
            'valuationStatus': 'BOOK_VALUE_PRINCIPAL', 'valuationAsOf': T2, 'version': 4, 'etag': '"4"', 'createdAt': T0, 'updatedAt': T2}
ia, ist = actions(['INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER'], {
    'INVESTMENT_APPROVE': act('UNAVAILABLE', 'investments.prepare', 'investments.approve', []),
    'INVESTMENT_FUNDING_VERIFY': act('UNAVAILABLE', 'investments.prepare', 'investments.funding.verify', []),
    'INVESTMENT_FUNDING_RELEASE': act('UNAVAILABLE', 'investments.prepare', 'investments.funding.verify', []),
    'INVESTMENT_BOOK': act('UNAVAILABLE', 'investments.prepare', 'investments.book', []),
    'INVESTMENT_REDEMPTION': act('BLOCKED', 'investments.redemption.request', 'investments.redemption.approve', ['POLICY_NOT_CONFIGURED', 'TAX_POLICY_NOT_CONFIRMED']),
    'INVESTMENT_ROLLOVER': act('BLOCKED', 'investments.rollover.request', 'investments.rollover.approve', ['POLICY_NOT_CONFIGURED', 'MATURITY_NOT_DUE', 'TAX_POLICY_NOT_CONFIRMED']),
}, 'investment', INV, 4)
inv_detail = {**inv_item, 'terms': terms_v1,
              'funding': {'reservationId': RES, 'status': 'CONSUMED', 'amountMinor': '25000000', 'currency': 'NGN', 'reservedAt': T_INV_FUNDED, 'approvalRequestId': U(953)},
              'booking': {'journalId': JRN2, 'journalReference': ref('SFL', 602), 'bookedAt': T2, 'approvalRequestId': U(954)},
              'maturity': {'maturityId': MAT, 'dueDate': '2027-06-02', 'status': 'SCHEDULED', 'principalMinor': '25000000', 'expectedReturnMinor': '1558219'},
              'redemptions': [], 'rollover': None,
              'periodicInterest': {'frequency': 'AT_MATURITY', 'interimPeriodCount': 0, 'settledPeriodCount': 0, 'paidGrossMinor': '0', 'paidTaxMinor': '0',
                                   'paidNetMinor': '0', 'nextDueDate': None},
              'history': [{'occurredAt': T0, 'event': 'INVESTMENT_DRAFT_CREATED', 'approvalRequestId': None, 'fromStatus': None, 'toStatus': 'DRAFT'},
                          {'occurredAt': T_INV_APPROVED, 'event': 'INVESTMENT_APPROVED', 'approvalRequestId': U(955), 'fromStatus': 'DRAFT', 'toStatus': 'FUNDING_PENDING'},
                          {'occurredAt': T_INV_FUNDED, 'event': 'INVESTMENT_FUNDED', 'approvalRequestId': U(953), 'fromStatus': 'FUNDING_PENDING', 'toStatus': 'FUNDED'},
                          {'occurredAt': T2, 'event': 'INVESTMENT_BOOKED', 'approvalRequestId': U(954), 'fromStatus': 'FUNDED', 'toStatus': 'BOOKED'}],
              'availableActions': ia, 'stepUp': ist}
inv_draft_detail = {**inv_detail, 'investmentId': U(302), 'investmentReference': ref('SFV', 302), 'status': 'DRAFT', 'amountInvestedMinor': None,
                    'startDate': None, 'maturityDate': None, 'currentValueMinor': None, 'outstandingPrincipalMinor': None, 'valuationStatus': 'UNAVAILABLE', 'valuationAsOf': None,
                    'version': 1, 'etag': '"1"', 'updatedAt': T0, 'funding': None, 'booking': None, 'maturity': None, 'history': inv_detail['history'][:1]}
inv_draft_detail['availableActions'], inv_draft_detail['stepUp'] = actions(
    ['INVESTMENT_APPROVE', 'INVESTMENT_FUNDING_VERIFY', 'INVESTMENT_FUNDING_RELEASE', 'INVESTMENT_BOOK', 'INVESTMENT_REDEMPTION', 'INVESTMENT_ROLLOVER'], {
        'INVESTMENT_APPROVE': act('BLOCKED', 'investments.prepare', 'investments.approve', ['KYC_NOT_APPROVED', 'BANK_DETAILS_NOT_VERIFIED']),
        'INVESTMENT_FUNDING_VERIFY': act('UNAVAILABLE', 'investments.prepare', 'investments.funding.verify', ['FEATURE_DEPENDENCY_UNAVAILABLE']),
        'INVESTMENT_FUNDING_RELEASE': act('UNAVAILABLE', 'investments.prepare', 'investments.funding.verify', ['FEATURE_DEPENDENCY_UNAVAILABLE']),
        'INVESTMENT_BOOK': act('UNAVAILABLE', 'investments.prepare', 'investments.book', ['FEATURE_DEPENDENCY_UNAVAILABLE']),
        'INVESTMENT_REDEMPTION': act('UNAVAILABLE', 'investments.redemption.request', 'investments.redemption.approve', ['FEATURE_DEPENDENCY_UNAVAILABLE']),
        'INVESTMENT_ROLLOVER': act('UNAVAILABLE', 'investments.rollover.request', 'investments.rollover.approve', ['FEATURE_DEPENDENCY_UNAVAILABLE']),
    }, 'investment', U(302), 1)

mat_item = {'maturityId': MAT, 'investmentId': INV, 'investmentReference': ref('SFV', 301), 'accountId': ACCT, 'accountReference': ACCT_REF,
            'currency': 'NGN', 'dueDate': '2027-06-02', 'principalMinor': '25000000', 'expectedReturnMinor': '1558219', 'payableMinor': '26558219',
            'actualReturnMinor': None, 'taxableReturnMinor': None, 'taxWithheldMinor': None, 'whtPolicyCode': None, 'whtRateBps': None, 'netReturnMinor': None,
            'calculationPolicyCode': 'SYNTHETIC_SIMPLE_ACT365_FLOOR', 'status': 'SCHEDULED', 'settlementJournalId': None,
            'periodicInterestPaidMinor': '0', 'periodicTaxPaidMinor': '0',
            'settledAt': None, 'version': 1, 'etag': '"1"', 'createdAt': T2}
ma, ms = actions(['MATURITY_SETTLEMENT'], {'MATURITY_SETTLEMENT': act('BLOCKED', 'maturities.settlement.request', 'maturities.settlement.verify', ['POLICY_NOT_CONFIGURED', 'MATURITY_NOT_DUE', 'TAX_POLICY_NOT_CONFIRMED'])},
                 'investment_maturity', MAT, 1)
mat_detail = {**mat_item, 'history': [],
              'availableActions': ma, 'stepUp': ms}

tx_item = {'transactionId': TX, 'transactionReference': ref('SFT', 501), 'accountId': ACCT, 'accountReference': ACCT_REF, 'type': 'DEPOSIT',
           'direction': 'CREDIT', 'status': 'POSTED', 'amountMinor': '50000000', 'currency': 'NGN', 'occurredAt': T1, 'createdAt': T0, 'updatedAt': T1,
           'version': 3, 'etag': '"3"', 'approvalRequestId': U(956), 'settlementReferenceMasked': '********7Q2K', 'journalId': JRN}
ta, tst = actions(['TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE'], {
    'TRANSACTION_APPROVE': act('UNAVAILABLE', 'transactions.prepare', 'transactions.approve', []),
    'TRANSACTION_SETTLE': act('UNAVAILABLE', 'transactions.settle.request', 'transactions.settle.verify', []),
    'TRANSACTION_REVERSE': act('BLOCKED', 'transactions.reverse.request', 'transactions.reverse.approve', ['INSUFFICIENT_AVAILABLE_BALANCE']),
}, 'financial_transaction', TX, 3)
tx_detail = {**tx_item, 'note': None,
             'settlement': {'outcome': 'SETTLED', 'valueDate': '2026-12-01', 'method': 'MANUAL_BANK_STATEMENT', 'referenceMasked': '********7Q2K',
                            'evidenceReference': 'SYNTH-CASE-0001', 'failureCode': None, 'verifiedByStaffId': STAFF['verifier'], 'approvalRequestId': U(957), 'settledAt': T1},
             'payoutBankDetails': None, 'reservation': None, 'journal': {'journalId': JRN, 'journalReference': ref('SFL', 601), 'postedAt': T1}, 'reversal': None,
             'history': [{'occurredAt': T0, 'event': 'TRANSACTION_DRAFT_CREATED', 'approvalRequestId': None, 'fromStatus': None, 'toStatus': 'DRAFT'},
                         {'occurredAt': T0, 'event': 'TRANSACTION_APPROVED', 'approvalRequestId': U(956), 'fromStatus': 'DRAFT', 'toStatus': 'AWAITING_SETTLEMENT'},
                         {'occurredAt': T1, 'event': 'TRANSACTION_POSTED', 'approvalRequestId': U(957), 'fromStatus': 'AWAITING_SETTLEMENT', 'toStatus': 'POSTED'}],
             'availableActions': ta, 'stepUp': tst}
txw_detail = {**tx_detail, 'transactionId': TXW, 'transactionReference': ref('SFT', 502), 'type': 'WITHDRAWAL', 'direction': 'DEBIT', 'status': 'AWAITING_SETTLEMENT',
              'amountMinor': '10000000', 'occurredAt': None, 'version': 2, 'etag': '"2"', 'approvalRequestId': U(958), 'settlementReferenceMasked': None, 'journalId': None,
              'settlement': None, 'payoutBankDetails': {'bankDetailsId': BANK, 'bankName': 'Synthetic Bank', 'accountNumberMasked': '******0042'},
              'reservation': {'reservationId': U(312), 'status': 'ACTIVE', 'amountMinor': '10000000'}, 'journal': None,
              'createdAt': T_WD_CREATED, 'updatedAt': T_WD_APPROVED,
              'history': [{'occurredAt': T_WD_CREATED, 'event': 'TRANSACTION_DRAFT_CREATED', 'approvalRequestId': None, 'fromStatus': None, 'toStatus': 'DRAFT'},
                          {'occurredAt': T_WD_APPROVED, 'event': 'TRANSACTION_APPROVED', 'approvalRequestId': U(958), 'fromStatus': 'DRAFT', 'toStatus': 'AWAITING_SETTLEMENT'}]}
txw_detail['availableActions'], txw_detail['stepUp'] = actions(['TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE'], {
    'TRANSACTION_APPROVE': act('UNAVAILABLE', 'transactions.prepare', 'transactions.approve', []),
    'TRANSACTION_SETTLE': act('PENDING_APPROVAL', 'transactions.settle.request', 'transactions.settle.verify', [], APR),
    'TRANSACTION_REVERSE': act('UNAVAILABLE', 'transactions.reverse.request', 'transactions.reverse.approve', []),
}, 'financial_transaction', TXW, 2)

entries = [{'entryId': U(611), 'lineNo': 1, 'ledgerAccountCode': '1010', 'ledgerAccountName': 'Client money bank clearing', 'direction': 'DEBIT', 'amountMinor': '50000000',
            'investmentAccountId': None, 'accountReference': None, 'investmentId': None},
           {'entryId': U(612), 'lineNo': 2, 'ledgerAccountCode': '2010', 'ledgerAccountName': 'Investor cash held', 'direction': 'CREDIT', 'amountMinor': '50000000',
            'investmentAccountId': ACCT, 'accountReference': ACCT_REF, 'investmentId': None}]
jrn_item = {'journalId': JRN, 'journalReference': ref('SFL', 601), 'sourceType': 'FINANCIAL_TRANSACTION', 'sourceId': TX, 'sourceReference': ref('SFT', 501),
            'postingTemplate': 'DEPOSIT_SETTLED', 'currency': 'NGN', 'totalDebitMinor': '50000000', 'totalCreditMinor': '50000000', 'entryCount': 2, 'postedAt': T1,
            'reversalOfJournalId': None, 'reversedByJournalId': None}
jrn_detail = {**jrn_item, 'approvalRequestId': U(957), 'entries': entries}

stmt_item = {'statementId': STMT, 'statementReference': ref('SFS', 701), 'currency': 'NGN', 'sourceLabel': 'Client account (synthetic)', 'periodFrom': '2026-12-01',
             'periodTo': '2026-12-01', 'importedAt': T2, 'importedByStaffId': STAFF['booker'], 'lineCount': 2, 'duplicateLineCount': 0, 'openItemCount': 1,
             'status': 'IMPORTED', 'version': 1}
lines = [{'statementLineId': LINE, 'lineNo': 1, 'occurredAt': '2026-12-01', 'currency': 'NGN', 'direction': 'CREDIT', 'amountMinor': '50000000',
          'referenceMasked': '********7Q2K', 'matchStatus': 'CANDIDATE', 'matchedTransactionId': None, 'reconciliationItemId': ITEM},
         {'statementLineId': U(712), 'lineNo': 2, 'occurredAt': '2026-12-01', 'currency': 'NGN', 'direction': 'CREDIT', 'amountMinor': '1500',
          'referenceMasked': '********9ZZ1', 'matchStatus': 'UNMATCHED', 'matchedTransactionId': None, 'reconciliationItemId': U(802)}]
stmt_detail = {**stmt_item, 'lines': {'items': lines, 'page': 1, 'pageSize': 25, 'total': 2}}
recon_item = {'itemId': ITEM, 'status': 'CANDIDATE', 'statementId': STMT, 'statementReference': ref('SFS', 701), 'statementLineId': LINE, 'lineDate': '2026-12-01',
              'direction': 'CREDIT', 'amountMinor': '50000000', 'currency': 'NGN', 'referenceMasked': '********7Q2K', 'candidateTransactionId': TX,
              'matchedTransactionId': None, 'mismatchReasonCode': None, 'resolutionCode': None, 'version': 1, 'etag': '"1"', 'createdAt': T2, 'resolvedAt': None}
ra, rs = actions(['RECONCILIATION_MATCH', 'RECONCILIATION_RESOLVE'], None, 'reconciliation_item', ITEM, 1)
recon_detail = {**recon_item, 'candidates': [{'transactionId': TX, 'transactionReference': ref('SFT', 501), 'amountMinor': '50000000', 'currency': 'NGN', 'status': 'POSTED'}],
                'history': [],
                'availableActions': ra, 'stepUp': rs}

bal = lambda code, name, cls, nb, d, c, b: {'ledgerAccountCode': code, 'name': name, 'class': cls, 'normalBalance': nb, 'debitMinor': d, 'creditMinor': c, 'balanceMinor': b}
adj_a, adj_s = actions(['LEDGER_ADJUSTMENT'], {'LEDGER_ADJUSTMENT': act('BLOCKED', 'finance.adjustment.request', 'finance.approve', ['POLICY_NOT_CONFIGURED'])}, 'ledger_currency', 'NGN', 0)
summary = {'asOf': T2, 'policyMode': 'PRODUCTION',
           'totalsByCurrency': [{'currency': 'NGN', 'journalCount': 2, 'postedDebitMinor': '75000000', 'postedCreditMinor': '75000000',
                                 'accounts': [bal('1010', 'Client money bank clearing', 'ASSET', 'DEBIT', '50000000', '0', '50000000'),
                                              bal('2010', 'Investor cash held', 'LIABILITY', 'CREDIT', '25000000', '50000000', '25000000'),
                                              bal('2020', 'Investor investment principal', 'LIABILITY', 'CREDIT', '0', '25000000', '25000000'),
                                              bal('2990', 'Adjustment suspense', 'LIABILITY', 'CREDIT', '0', '0', '0'),
                                              bal('5010', 'Investment return expense', 'EXPENSE', 'DEBIT', '0', '0', '0')],
                                 'investorCashMinor': '25000000', 'investorPrincipalMinor': '25000000', 'reservedMinor': '10000000', 'availableInvestorCashMinor': '15000000'}],
           'reconciliationCounts': {'unmatched': 1, 'candidate': 1, 'exceptions': 0, 'matched': 0, 'resolved': 0},
           'adjustments': [{'currency': 'NGN', 'version': 0, 'etag': '"0"', 'availableActions': adj_a, 'stepUp': adj_s}],
           'pendingPolicies': [{'id': p['id'], 'status': p['status'], 'owner': p['owner'], 'source': p['source'], 'title': p['title']} for p in doc['x-starfetch-policy-register']]}
empty_summary = {**summary, 'totalsByCurrency': [], 'reconciliationCounts': {'unmatched': 0, 'candidate': 0, 'exceptions': 0, 'matched': 0, 'resolved': 0}}


def approval(action, target_type, target_id, target_version, details, maker_perm, checker_perm, created=T2):
    import datetime as _d7
    expires = (_d7.datetime.fromisoformat(created.replace('Z', '+00:00')) + _d7.timedelta(days=7)).strftime('%Y-%m-%dT%H:%M:%S.000Z')
    return {'id': APR, 'action': action, 'status': 'PENDING', 'version': 1, 'etag': '"1"', 'emergency': False, 'decisionMode': 'MAKER_CHECKER',
            'idempotentReplay': False, 'authorizer': None,
            'target': {'type': target_type, 'id': target_id, 'staffId': None, 'displayName': None, 'version': target_version},
            'maker': {'kind': 'STAFF', 'staffId': STAFF['maker'], 'displayName': 'Synthetic Maker'}, 'checker': None,
            'requiredMakerPermission': maker_perm, 'requiredCheckerPermission': checker_perm, 'reason': 'Synthetic request reason for the fixture.',
            'decisionReason': None, 'staleReason': None, 'details': {'action': action, **details}, 'authorityNotBefore': None,
            'createdAt': created, 'expiresAt': expires, 'decidedAt': None, 'executedAt': None, 'executionResult': None,
            'viewer': {'canApprove': False, 'canReject': False, 'canCancel': True, 'blockedReason': 'SELF_APPROVAL', 'stepUp': {}}}


page = lambda items: {'items': items, 'page': 1, 'pageSize': 25, 'total': len(items)}
err = lambda code, msg, ctx=None: {'error': {'code': code, 'message': msg, **({'context': ctx} if ctx is not None else {}), 'requestId': RID}}
FX = []


def fx(name, method, path, status, data=None, error=None, request=None, note=''):
    FX.append({'name': name, 'method': method, 'path': path, 'status': status, 'note': note, 'request': request,
               'response': {'data': data, 'meta': {'requestId': RID}} if error is None else error})


new_product = {**product_detail, 'status': 'DRAFT', 'version': 1, 'etag': '"1"', 'publishedTermVersionId': None, 'publishedTermVersion': None, 'publishedAt': None,
               'investmentCount': 0, 'terms': {'draft': {**terms_v1, 'status': 'DRAFT', 'approvedAt': None, 'approvedByStaffId': None, 'approvalRequestId': None},
                                               'published': None, 'latestApproved': None,
                                               'versions': [{**terms_v1, 'status': 'DRAFT', 'approvedAt': None, 'approvedByStaffId': None, 'approvalRequestId': None}]},
               'updatedAt': T0, 'history': product_detail['history'][:1]}
new_product['availableActions'], new_product['stepUp'] = actions(['PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE'], {
    'PRODUCT_APPROVE': act('AVAILABLE', 'products.draft', 'products.approve'),
    'PRODUCT_PUBLISH': act('UNAVAILABLE', 'products.publish', 'products.approve', []),
    'PRODUCT_DEACTIVATE': act('BLOCKED', 'products.deactivate.request', 'products.approve', ['PERMISSION_NOT_APPROVED']),
    'PRODUCT_TERMS_CHANGE': act('UNAVAILABLE', 'products.rate-change.request', 'products.approve', []),
}, 'product', PRODUCT, 1)
new_product['availableActions']['EDIT_DRAFT'] = act('AVAILABLE', 'products.draft')
terms_in = {'currency': 'NGN', 'minAmountMinor': '10000000', 'maxAmountMinor': '5000000000', 'tenorDays': 182, 'annualRateBps': 1250,
            'calculationPolicyCode': 'SYNTHETIC_SIMPLE_ACT365_FLOOR', 'eligibility': ['INDIVIDUAL', 'CORPORATE'], 'effectiveFrom': '2026-12-01', 'termsReference': 'SYNTH-TERMSHEET-001',
            **{k: terms_v1[k] for k in ('interestPaymentFrequency', 'earlyRedemptionAllowed', 'earlyRedemptionPenaltyBps', 'partialRedemptionAllowed', 'minRedemptionMinor',
                                        'minRemainingPrincipalMinor', 'rolloverOptions', 'withholdingTaxPolicyCode')}}
H = lambda ifm=None, step=False: {'X-CSRF-Token': '<cookie echo>', 'Idempotency-Key': 'synthetic-idem-key-000001', **({'If-Match': ifm} if ifm else {}),
                                  **({'X-SF-Step-Up': '<single-use step-up token>'} if step else {})}

# ── success ──
fx('listProducts.200', 'get', '/products', 200, page([product_item]))
fx('listProducts.200.empty', 'get', '/products', 200, page([]), note='Empty state: no products yet (feature on).')
fx('getProduct.200', 'get', '/products/{productId}', 200, product_detail, note='Published v1; approved v2 not yet published (PUBLISH available); deactivation blocked by the unapproved proposed permission.')
fx('createProduct.201', 'post', '/products', 201, new_product, request={'headers': H(), 'body': {'name': 'Synthetic 182-day Fixed Note', 'solutionCode': 'FIXED_NOTE', 'terms': terms_in}})
DRAFT_PATCH = {'name': 'Synthetic 182-day Fixed Note (rev)'}
updated_product = {**new_product, **DRAFT_PATCH, 'version': 2, 'etag': '"2"', 'updatedAt': T2,
                   'history': new_product['history'] + [{'occurredAt': T2, 'event': 'PRODUCT_DRAFT_UPDATED', 'approvalRequestId': None, 'fromStatus': 'DRAFT', 'toStatus': 'DRAFT'}]}
updated_product['availableActions'], updated_product['stepUp'] = actions(['PRODUCT_APPROVE', 'PRODUCT_PUBLISH', 'PRODUCT_DEACTIVATE', 'PRODUCT_TERMS_CHANGE'],
                                                                         new_product['availableActions'], 'product', PRODUCT, 2)
updated_product['availableActions']['EDIT_DRAFT'] = act('AVAILABLE', 'products.draft')
fx('updateProductDraft.200', 'patch', '/products/{productId}/draft', 200, updated_product, request={'headers': H('"1"'), 'body': DRAFT_PATCH},
   note='If-Match "1" → the response is version 2: etag "2" and every stepUp.targetVersion = 2 (bind the NEXT step-up to the new version). The name is echoed.')
fx('requestProductChange.202', 'post', '/products/{productId}/change-requests', 202,
   approval('PRODUCT_APPROVE', 'product', PRODUCT, 1, {'productReference': ref('SFP', 201), 'productName': 'Synthetic 182-day Fixed Note', 'termVersion': 1, 'solutionCode': 'FIXED_NOTE'},
            'products.draft', 'products.approve'),
   request={'headers': H('"1"', True), 'body': {'action': 'PRODUCT_APPROVE', 'reason': 'Synthetic terms reviewed for the fixture.', 'productTermVersionId': TERM1}})
fx('listInvestments.200', 'get', '/investments', 200, page([inv_item]))
fx('getInvestment.200', 'get', '/investments/{investmentId}', 200, inv_detail, note='Booked: currentValue = book value of principal; totalReturn null until settled.')
fx('getInvestment.200.draft-blocked', 'get', '/investments/{investmentId}', 200, inv_draft_detail,
   note='Draft with A3 blockers; ledger flag off → funding/booking UNAVAILABLE with FEATURE_DEPENDENCY_UNAVAILABLE.')
fx('createInvestment.201', 'post', '/investments', 201, {**inv_draft_detail}, request={'headers': H(), 'body': {
    'accountId': ACCT, 'productId': PRODUCT, 'productTermVersionId': TERM1, 'requestedAmountMinor': '25000000', 'currency': 'NGN'}})
fx('requestInvestmentChange.202', 'post', '/investments/{investmentId}/change-requests', 202,
   approval('INVESTMENT_FUNDING_VERIFY', 'investment', INV, 2, {'investmentReference': ref('SFV', 301), 'accountReference': ACCT_REF, 'amountMinor': '25000000', 'currency': 'NGN'},
            'investments.prepare', 'investments.funding.verify'),
   request={'headers': H('"2"', True), 'body': {'action': 'INVESTMENT_FUNDING_VERIFY', 'reason': 'Posted deposit covers the instruction.'}})
fx('listMaturities.200', 'get', '/maturities', 200, page([mat_item]))
fx('getMaturity.200', 'get', '/maturities/{maturityId}', 200, mat_detail, note='Expected return is computed by the SYNTHETIC policy; it is not settled money.')
fx('requestMaturitySettlement.202', 'post', '/maturities/{maturityId}/change-requests', 202,
   approval('MATURITY_SETTLEMENT', 'investment_maturity', MAT, 1, {'investmentReference': ref('SFV', 301), 'accountReference': ACCT_REF, 'maturityDueDate': '2027-06-02',
                                                                   'principalMinor': '25000000', 'expectedReturnMinor': '1558219', 'payableMinor': '26558219', 'currency': 'NGN'},
            'maturities.settlement.request', 'maturities.settlement.verify'),
   request={'headers': H('"1"', True), 'body': {'action': 'MATURITY_SETTLEMENT', 'reason': 'Synthetic maturity reached; settle to investor cash.'}})
fx('listTransactions.200', 'get', '/transactions', 200, page([tx_item]))
fx('getTransaction.200', 'get', '/transactions/{transactionId}', 200, tx_detail, note='Deposit settled and posted atomically; reversal blocked because the cash was used.')
fx('getTransaction.200.withdrawal-pending-settlement', 'get', '/transactions/{transactionId}', 200, txw_detail,
   note='Approved withdrawal: reservation ACTIVE, payout bound to the verified A3 bank record (masked), settlement request pending.')
fx('createTransaction.201', 'post', '/transactions', 201, {**tx_detail, 'status': 'DRAFT', 'occurredAt': None, 'version': 1, 'etag': '"1"', 'approvalRequestId': None,
                                                             'settlementReferenceMasked': None, 'journalId': None, 'settlement': None, 'journal': None, 'updatedAt': T0, 'history': tx_detail['history'][:1],
                                                             'availableActions': actions(['TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE'], {
                                                                 'TRANSACTION_SETTLE': act('UNAVAILABLE', 'transactions.settle.request', 'transactions.settle.verify', []),
                                                                 'TRANSACTION_REVERSE': act('UNAVAILABLE', 'transactions.reverse.request', 'transactions.reverse.approve', [])},
                                                                 'financial_transaction', TX, 1)[0],
                                                             'stepUp': actions(['TRANSACTION_APPROVE', 'TRANSACTION_SETTLE', 'TRANSACTION_REVERSE'], None, 'financial_transaction', TX, 1)[1]},
   request={'headers': H(), 'body': {'accountId': ACCT, 'type': 'DEPOSIT', 'amountMinor': '50000000', 'currency': 'NGN', 'note': None}})
fx('requestTransactionChange.202.settle', 'post', '/transactions/{transactionId}/change-requests', 202,
   approval('TRANSACTION_SETTLE', 'financial_transaction', TX, 2, {'transactionReference': ref('SFT', 501), 'transactionType': 'DEPOSIT', 'accountReference': ACCT_REF,
                                                                    'amountMinor': '50000000', 'currency': 'NGN', 'outcome': 'SETTLED', 'settlementReferenceMasked': '********7Q2K',
                                                                    'valueDate': '2026-12-01', 'evidenceReference': 'SYNTH-CASE-0001'},
            'transactions.settle.request', 'transactions.settle.verify'),
   request={'headers': H('"2"', True), 'body': {'action': 'TRANSACTION_SETTLE', 'reason': 'Funds visible on the synthetic statement.', 'outcome': 'SETTLED',
                                                'evidence': {'method': 'MANUAL_BANK_STATEMENT', 'settlementReference': 'SYNTHREF0001ABC7Q2K', 'valueDate': '2026-12-01',
                                                             'amountMinor': '50000000', 'currency': 'NGN', 'evidenceReference': 'SYNTH-CASE-0001',
                                                             'counterpartyMatchesVerifiedBankRecord': True, 'statementLineId': LINE}}})
fx('getFinanceSummary.200', 'get', '/finance/summary', 200, summary)
fx('getFinanceSummary.200.empty', 'get', '/finance/summary', 200, empty_summary, note='No posted journals yet: totalsByCurrency is empty (never fabricated zeros per currency).')
fx('listJournals.200', 'get', '/finance/ledger', 200, page([jrn_item]))
fx('getJournal.200', 'get', '/finance/ledger/{journalId}', 200, jrn_detail)
fx('listStatements.200', 'get', '/finance/statements', 200, page([stmt_item]))
fx('getStatement.200', 'get', '/finance/statements/{statementId}', 200, stmt_detail)
fx('importStatement.201', 'post', '/finance/statements', 201, stmt_detail, request={'headers': H(), 'body': {
    'sourceLabel': 'Client account (synthetic)', 'currency': 'NGN', 'periodFrom': '2026-12-01', 'periodTo': '2026-12-01',
    'lines': [{'lineNo': 1, 'valueDate': '2026-12-01', 'direction': 'CREDIT', 'amountMinor': '50000000', 'reference': 'SYNTHREF0001ABC7Q2K'},
              {'lineNo': 2, 'valueDate': '2026-12-01', 'direction': 'CREDIT', 'amountMinor': '1500', 'reference': 'SYNTHREF0002XYZ9ZZ1'}]}})
fx('listReconciliationItems.200', 'get', '/finance/reconciliation', 200, page([recon_item]))
fx('getReconciliationItem.200', 'get', '/finance/reconciliation/{itemId}', 200, recon_detail)
fx('requestReconciliationChange.202', 'post', '/finance/reconciliation/{itemId}/change-requests', 202,
   approval('RECONCILIATION_MATCH', 'reconciliation_item', ITEM, 1, {'statementReference': ref('SFS', 701), 'transactionReference': ref('SFT', 501), 'amountMinor': '50000000',
                                                                      'currency': 'NGN', 'settlementReferenceMasked': '********7Q2K'}, 'finance.reconcile', 'finance.reconcile.approve'),
   request={'headers': H('"1"', True), 'body': {'action': 'RECONCILIATION_MATCH', 'reason': 'Exact amount and reference match.', 'transactionId': TX}})
fx('requestLedgerAdjustment.202', 'post', '/finance/adjustment-requests', 202,
   approval('LEDGER_ADJUSTMENT', 'ledger_currency', 'NGN', 0, {'currency': 'NGN', 'reasonCode': 'BANK_CHARGE', 'evidenceReference': 'SYNTH-CASE-0002', 'amountMinor': '1500',
                                                              'journalLines': [{'ledgerAccountCode': '2990', 'direction': 'DEBIT', 'amountMinor': '1500'},
                                                                               {'ledgerAccountCode': '1010', 'direction': 'CREDIT', 'amountMinor': '1500'}]},
            'finance.adjustment.request', 'finance.approve'),
   request={'headers': H('"0"', True), 'body': {'currency': 'NGN', 'reason': 'Synthetic bank charge to suspense.', 'reasonCode': 'BANK_CHARGE', 'evidenceReference': 'SYNTH-CASE-0002',
                                                'lines': [{'ledgerAccountCode': '2990', 'direction': 'DEBIT', 'amountMinor': '1500'},
                                                          {'ledgerAccountCode': '1010', 'direction': 'CREDIT', 'amountMinor': '1500'}]}})
# ── 0.4.0: redemption / rollover / WHT / capabilities (synthetic-test-only policy mode; figures = x-starfetch-worked-examples) ──
import datetime as _dt
W = doc['x-starfetch-worked-examples']
INV3, MAT3, TERM3 = U(303), U(403), U(213)
_start = _dt.date(2026, 12, 2)
_d = lambda n: (_start + _dt.timedelta(days=n)).isoformat()
SYN = {'calculationPolicyCode': 'SYNTHETIC_SIMPLE_ACT365_FLOOR', 'whtPolicyCode': 'SYNTHETIC_WHT_10PCT_GROSS', 'whtPolicyStatus': 'SYNTHETIC_TEST_ONLY'}
# The withholding-tax code a quote / settlement shows is ALWAYS the term's code (runtime: term.withholdingTaxPolicyCode); in
# synthetic mode a PENDING_CONFIRMATION code is applied with its synthetic base. SFV-301 (term v1) therefore shows WHT_10PCT_V1.
T1W = {'whtPolicyCode': terms_v1['withholdingTaxPolicyCode'], 'whtPolicyStatus': terms_v1['withholdingTaxPolicyStatus']}
# SFV-303: product SFP-203, term version 1 (TERM3) at 1200 bps, synthetic calculation + WHT codes; cash-funded 40,000,000 AFTER
# the finance-summary snapshot T2 (from a later synthetic deposit), booked 2 Dec 2026, partially redeemed on day 100.
PRODUCT3 = U(203)
terms_s = {**terms_v1, 'productTermVersionId': TERM3, 'annualRateBps': 1200, 'withholdingTaxPolicyCode': SYN['whtPolicyCode'],
           'withholdingTaxPolicyStatus': SYN['whtPolicyStatus'], 'contentHash': 'c' * 64, 'termsReference': 'SYNTH-TERMSHEET-003', 'approvalRequestId': U(968)}
I3 = {'created': '2026-12-01T09:05:00.000Z', 'approved': '2026-12-01T09:35:00.000Z', 'funded': '2026-12-02T08:45:00.000Z', 'booked': '2026-12-02T09:00:00.000Z',
      'redeemed': '2027-03-12T10:00:00.000Z'}
OTHER = lambda n, t, h: {'investmentId': U(n), 'investmentReference': ref('SFV', n), 'maturityId': U(n + 100), 'productTermVersionId': U(t), 'termContentHash': h * 64}


def rq(w, inv_version, mat_version, quote_hash):
    keys = ['redemptionType', 'daysElapsed', 'annualRateBps', 'principalMinor', 'outstandingBeforeMinor', 'outstandingAfterMinor', 'accruedInterestMinor',
            'penaltyBps', 'penaltyMinor', 'whtRateBps', 'whtBase', 'taxableInterestMinor', 'taxWithheldMinor', 'netInterestMinor', 'netPayableMinor']
    return {'investmentId': INV3, 'investmentReference': ref('SFV', 303), 'investmentVersion': inv_version, 'maturityId': MAT3, 'maturityVersion': mat_version,
            'currency': 'NGN', 'valueDate': _d(w['daysElapsed']), 'startDate': _d(0), 'maturityDate': _d(182), 'calculationPolicyCode': SYN['calculationPolicyCode'],
            'dayCountConvention': 'ACT_365', 'roundingMode': 'FLOOR',
            'productTermVersionId': TERM3, 'termContentHash': 'c' * 64, 'whtPolicyCode': SYN['whtPolicyCode'], 'whtPolicyStatus': SYN['whtPolicyStatus'],
            **{k: w[k] for k in keys}, 'remainingExpectedReturnMinor': w.get('remainingExpectedReturnMinor'), 'quoteHash': quote_hash}


qresp = lambda q, blockers=(), can=True, mode='SYNTHETIC_TEST_ONLY': {'quote': q, 'blockers': list(blockers), 'requiredPermission': 'investments.redemption.request',
                                                                      'checkerPermission': 'investments.redemption.approve', 'canRequest': can, 'policyMode': mode,
                                                                      'quotedAt': f"{q['valueDate']}T08:00:00.000Z"}
fx('getRedemptionQuote.200.partial', 'get', '/investments/{investmentId}/redemption-quote', 200, qresp(rq(W['partialRedemption'], 4, 1, '1' * 64)),
   note='PARTIAL 10,000,000 of 40,000,000 after 100 days at 1200 bps: interest on the redeemed principal only; 30 % penalty on that interest; 10 % synthetic WHT on gross interest.')
fx('getRedemptionQuote.200.full', 'get', '/investments/{investmentId}/redemption-quote', 200, qresp(rq(W['fullRedemption'], 4, 1, '2' * 64)),
   note='FULL redemption (principalMinor omitted = the whole outstanding principal). Penalty never touches principal.')
fx('getRedemptionQuote.200.repeated-partial', 'get', '/investments/{investmentId}/redemption-quote', 200, qresp(rq(W['repeatedPartialRedemption'], 5, 2, '3' * 64)),
   note='Second partial (day 150) after the first: outstanding is 30,000,000, version 5; interest only on the newly redeemed 10,000,000.')
fx('getRedemptionQuote.200.production-blocked', 'get', '/investments/{investmentId}/redemption-quote', 200,
   qresp({**rq(W['fullRedemption'], 4, 1, None), **OTHER(307, 217, '8'), 'calculationPolicyCode': 'SIMPLE_ACT365_FLOOR_V1', 'whtPolicyCode': 'WHT_10PCT_V1', 'whtPolicyStatus': 'PENDING_CONFIRMATION',
          'whtRateBps': 1000, 'whtBase': None, 'taxableInterestMinor': None, 'taxWithheldMinor': None, 'netInterestMinor': None, 'netPayableMinor': None},
         ['POLICY_NOT_CONFIGURED', 'TAX_POLICY_NOT_CONFIRMED'], False, 'PRODUCTION'),
   note='Production (another investment, SFV-307, on a legacy SIMPLE_ACT365_FLOOR_V1 term): interest and penalty are shown, tax and net are null (WHT base/applicability unconfirmed) and the request is blocked. No quoteHash.')
TARGET = {'productTermVersionId': U(214), 'productId': PRODUCT, 'termVersion': 3, 'contentHash': 'd' * 64, 'annualRateBps': 1250, 'tenorDays': 182,
          'calculationPolicyCode': SYN['calculationPolicyCode'], 'newStartDate': '2027-06-02', 'newMaturityDate': '2027-12-01'}
rpo, rpi = W['rolloverPrincipalOnly'], W['rolloverPrincipalPlusNetInterest']
_ne = lambda p: str(int(p) * 1250 * 182 // 3650000)
rollq = {'investmentId': INV, 'investmentReference': ref('SFV', 301), 'investmentVersion': 4, 'maturityId': MAT, 'currency': 'NGN', 'dueDate': '2027-06-02',
         'valueDate': '2027-06-02', 'rolloverOptions': list(terms_v1['rolloverOptions']), 'option': 'PRINCIPAL_PLUS_NET_INTEREST',
         'sourcePrincipalMinor': rpi['sourcePrincipalMinor'], 'grossInterestMinor': rpi['grossInterestMinor'], **T1W, 'whtRateBps': 1000, 'taxableInterestMinor': rpi['grossInterestMinor'], 'taxWithheldMinor': rpi['taxWithheldMinor'],
         'netInterestMinor': str(int(rpi['grossInterestMinor']) - int(rpi['taxWithheldMinor'])), 'newPrincipalMinor': rpi['newPrincipalMinor'],
         'periodicInterestPaidMinor': '0', 'periodicTaxPaidMinor': '0', 'remainingInterestMinor': rpi['grossInterestMinor'],
         'remainingTaxMinor': rpi['taxWithheldMinor'], 'rolloverPrincipalMinor': None,
         'cashCreditMinor': rpi['cashCreditMinor'], 'target': {**TARGET, 'newExpectedReturnMinor': _ne(rpi['newPrincipalMinor'])}, 'quoteHash': '4' * 64}
fx('getRolloverQuote.200', 'get', '/investments/{investmentId}/rollover-quote', 200,
   {'quote': rollq, 'blockers': [], 'consentRequired': True, 'consentMethods': L_CONSENT, 'requiredPermission': 'investments.rollover.request',
    'checkerPermission': 'investments.rollover.approve', 'canRequest': True, 'policyMode': 'SYNTHETIC_TEST_ONLY', 'quotedAt': '2027-06-02T08:00:00.000Z'},
   note='PRINCIPAL_PLUS_NET_INTEREST at maturity into the currently published term version 3. Consent is recorded with the request, bound to target.contentHash.')
pr = W['partialRedemption']
fx('requestInvestmentChange.202.redemption-partial', 'post', '/investments/{investmentId}/change-requests', 202,
   approval('INVESTMENT_REDEMPTION', 'investment', INV3, 4, {'investmentReference': ref('SFV', 303), 'accountReference': ACCT_REF, 'productReference': ref('SFP', 203),
                                                            'productName': 'Synthetic 182-day Fixed Note (12 %)', 'termVersion': 1, 'currency': 'NGN', 'principalMinor': pr['principalMinor'],
                                                            'quoteHash': '1' * 64, 'redemptionType': 'PARTIAL', 'valueDate': _d(100), 'daysElapsed': 100,
                                                            'outstandingBeforeMinor': pr['outstandingBeforeMinor'], 'outstandingAfterMinor': pr['outstandingAfterMinor'],
                                                            'accruedInterestMinor': pr['accruedInterestMinor'], 'penaltyBps': 3000, 'penaltyMinor': pr['penaltyMinor'],
                                                            'whtPolicyCode': SYN['whtPolicyCode'], 'whtRateBps': 1000, 'taxableInterestMinor': pr['taxableInterestMinor'],
                                                            'taxWithheldMinor': pr['taxWithheldMinor'], 'netPayableMinor': pr['netPayableMinor'], 'fromStatus': 'BOOKED', 'toStatus': 'BOOKED'},
            'investments.redemption.request', 'investments.redemption.approve'),
   request={'headers': H('"4"', True), 'body': {'action': 'INVESTMENT_REDEMPTION', 'reason': 'Investor instructed a partial early redemption (synthetic).',
                                              'principalMinor': pr['principalMinor'], 'quoteHash': '1' * 64}},
   note='PARTIAL: toStatus BOOKED (not terminal). Step-up binds governance.request.INVESTMENT_REDEMPTION / investment / id / version 4 / SHA-256 of these body bytes.')
CONSENT = {'method': 'SIGNED_INSTRUCTION', 'reference': 'SYNTH-CONSENT-0001', 'termsContentHash': 'd' * 64, 'consentedAt': '2027-05-20T10:00:00.000Z'}
fx('requestInvestmentChange.202.rollover', 'post', '/investments/{investmentId}/change-requests', 202,
   approval('INVESTMENT_ROLLOVER', 'investment', INV, 4, {'investmentReference': ref('SFV', 301), 'accountReference': ACCT_REF, 'productReference': ref('SFP', 201),
                                                          'productName': 'Synthetic 182-day Fixed Note', 'termVersion': 1, 'currency': 'NGN', 'option': 'PRINCIPAL_PLUS_NET_INTEREST',
                                                          'targetTermVersionId': U(214), 'quoteHash': '4' * 64, 'consent': CONSENT,
                                                          'sourcePrincipalMinor': rpi['sourcePrincipalMinor'], 'grossInterestMinor': rpi['grossInterestMinor'],
                                                          'whtPolicyCode': T1W['whtPolicyCode'], 'taxWithheldMinor': rpi['taxWithheldMinor'], 'newPrincipalMinor': rpi['newPrincipalMinor'],
                                                          'cashCreditMinor': '0', 'newMaturityDate': '2027-12-01', 'fromStatus': 'BOOKED', 'toStatus': 'ROLLED_OVER'},
            'investments.rollover.request', 'investments.rollover.approve'),
   request={'headers': H('"4"', True), 'body': {'action': 'INVESTMENT_ROLLOVER', 'reason': 'Investor consented to roll over at maturity (synthetic).',
                                              'option': 'PRINCIPAL_PLUS_NET_INTEREST', 'targetTermVersionId': U(214), 'quoteHash': '4' * 64, 'consent': CONSENT}},
   note='The maker captures the consent; the checker (a different person) verifies it on approval. Never automatic.')
mw = W['maturitySettlementWithWht']
fx('getMaturity.200.settled-with-wht', 'get', '/maturities/{maturityId}', 200,
   {**mat_detail, 'status': 'SETTLED', 'actualReturnMinor': mw['grossInterestMinor'], 'taxableReturnMinor': mw['grossInterestMinor'], 'taxWithheldMinor': mw['taxWithheldMinor'],
    'whtPolicyCode': T1W['whtPolicyCode'], 'whtRateBps': 1000, 'netReturnMinor': str(int(mw['grossInterestMinor']) - int(mw['taxWithheldMinor'])),
    'settlementJournalId': U(603), 'settledAt': '2027-06-02T09:00:00.000Z', 'version': 2, 'etag': '"2"',
    'history': [{'occurredAt': '2027-06-02T09:00:00.000Z', 'event': 'MATURITY_SETTLED', 'approvalRequestId': U(960), 'fromStatus': None, 'toStatus': None}],
    'availableActions': {'MATURITY_SETTLEMENT': act('UNAVAILABLE', 'maturities.settlement.request', 'maturities.settlement.verify', [])},
    'stepUp': {'MATURITY_SETTLEMENT': step('MATURITY_SETTLEMENT', 'investment_maturity', MAT, 2)}},
   note='Settled in synthetic mode: the term code WHT_10PCT_V1 (PENDING_CONFIRMATION, blocked in production) applied at its synthetic 10 % gross base. Journal DR 2020 / DR 5010 / CR 2310 (tax) / CR 2010 (net). Gross, tax and net are separate fields.')
_red = {'redemptionId': U(321), 'redemptionReference': ref('SFR', 321), 'type': 'PARTIAL', 'valueDate': _d(100), 'principalMinor': pr['principalMinor'],
        'accruedInterestMinor': pr['accruedInterestMinor'], 'penaltyMinor': pr['penaltyMinor'], 'taxWithheldMinor': pr['taxWithheldMinor'],
        'netPayableMinor': pr['netPayableMinor'], 'outstandingAfterMinor': pr['outstandingAfterMinor'], 'approvalRequestId': U(961), 'createdAt': I3['redeemed']}
inv_partial = {**inv_item, 'investmentId': INV3, 'investmentReference': ref('SFV', 303), 'productId': PRODUCT3, 'productReference': ref('SFP', 203),
               'productTermVersionId': TERM3, 'termVersion': terms_s['version'], 'solutionName': 'Synthetic 182-day Fixed Note (12 %)',
               'requestedAmountMinor': '40000000', 'amountInvestedMinor': '40000000', 'startDate': _d(0), 'maturityDate': _d(182),
               'redeemedPrincipalMinor': '10000000', 'outstandingPrincipalMinor': '30000000', 'currentValueMinor': '30000000',
               'valuationAsOf': I3['booked'], 'version': 5, 'etag': '"5"', 'createdAt': I3['created'], 'updatedAt': I3['redeemed'],
               'terms': terms_s,
               # funding is HISTORICAL: the consumed cash reservation of the original 40,000,000 booking (not the remaining principal).
               'funding': {'reservationId': U(313), 'status': 'CONSUMED', 'amountMinor': '40000000', 'currency': 'NGN', 'reservedAt': I3['funded'], 'approvalRequestId': U(964)},
               'booking': {'journalId': U(604), 'journalReference': ref('SFL', 604), 'bookedAt': I3['booked'], 'approvalRequestId': U(965)},
               'maturity': {'maturityId': MAT3, 'dueDate': _d(182), 'status': 'SCHEDULED', 'principalMinor': '30000000', 'expectedReturnMinor': pr['remainingExpectedReturnMinor']},
               'redemptions': [_red], 'rollover': None, 'periodicInterest': dict(inv_detail['periodicInterest']),
               'history': [{'occurredAt': I3['created'], 'event': 'INVESTMENT_DRAFT_CREATED', 'approvalRequestId': None, 'fromStatus': None, 'toStatus': 'DRAFT'},
                           {'occurredAt': I3['approved'], 'event': 'INVESTMENT_APPROVED', 'approvalRequestId': U(966), 'fromStatus': 'DRAFT', 'toStatus': 'FUNDING_PENDING'},
                           {'occurredAt': I3['funded'], 'event': 'INVESTMENT_FUNDED', 'approvalRequestId': U(964), 'fromStatus': 'FUNDING_PENDING', 'toStatus': 'FUNDED'},
                           {'occurredAt': I3['booked'], 'event': 'INVESTMENT_BOOKED', 'approvalRequestId': U(965), 'fromStatus': 'FUNDED', 'toStatus': 'BOOKED'},
                           {'occurredAt': I3['redeemed'], 'event': 'INVESTMENT_PARTIALLY_REDEEMED', 'approvalRequestId': U(961), 'fromStatus': 'BOOKED', 'toStatus': 'BOOKED'}]}
inv_partial['availableActions'], inv_partial['stepUp'] = actions(list(inv_detail['availableActions']), {
    **inv_detail['availableActions'], 'INVESTMENT_REDEMPTION': act('AVAILABLE', 'investments.redemption.request', 'investments.redemption.approve'),
    'INVESTMENT_ROLLOVER': act('BLOCKED', 'investments.rollover.request', 'investments.rollover.approve', ['MATURITY_NOT_DUE'])}, 'investment', INV3, 5)
fx('getInvestment.200.partially-redeemed', 'get', '/investments/{investmentId}', 200, inv_partial,
   note='Synthetic mode, cash-funded 40,000,000 (funding = the consumed reservation of the original booking, i.e. historical), after one PARTIAL redemption of 10,000,000 on day 100: still BOOKED, version 5, outstanding 30,000,000; the maturity was rescheduled on the remaining principal.')
# Rollover-funded successor of SFV-301 (PRINCIPAL_PLUS_NET_INTEREST at maturity, synthetic mode) into term version 3 = TARGET.
terms_v3 = {**terms_v1, 'productTermVersionId': U(214), 'version': 3, 'contentHash': 'd' * 64, 'effectiveFrom': '2027-05-01', 'approvedAt': '2027-05-01T10:00:00.000Z',
            'approvalRequestId': U(967), 'createdAt': '2027-05-01T09:00:00.000Z'}
assert all(terms_v3[k] == TARGET[k] for k in ('productTermVersionId', 'contentHash', 'annualRateBps', 'tenorDays', 'calculationPolicyCode')) and terms_v3['version'] == TARGET['termVersion']
T_RO = '2027-06-02T09:00:00.000Z'
INV9, MAT9 = U(309), U(409)
inv_succ = {**inv_item, 'investmentId': INV9, 'investmentReference': ref('SFV', 309), 'productTermVersionId': U(214), 'termVersion': 3,
            'requestedAmountMinor': rpi['newPrincipalMinor'], 'amountInvestedMinor': rpi['newPrincipalMinor'], 'startDate': TARGET['newStartDate'],
            'maturityDate': TARGET['newMaturityDate'], 'currentValueMinor': rpi['newPrincipalMinor'], 'outstandingPrincipalMinor': rpi['newPrincipalMinor'],
            'rolledOverFromInvestmentId': INV, 'valuationAsOf': T_RO, 'version': 1, 'etag': '"1"', 'createdAt': T_RO, 'updatedAt': T_RO,
            'terms': terms_v3, 'funding': None, 'booking': None,
            'maturity': {'maturityId': MAT9, 'dueDate': TARGET['newMaturityDate'], 'status': 'SCHEDULED', 'principalMinor': rpi['newPrincipalMinor'],
                         'expectedReturnMinor': _ne(rpi['newPrincipalMinor'])},
            'redemptions': [],
            'rollover': {'rolloverId': U(351), 'role': 'SUCCESSOR', 'sourceInvestmentId': INV, 'newInvestmentId': INV9, 'option': 'PRINCIPAL_PLUS_NET_INTEREST',
                         'valueDate': '2027-06-02', 'sourcePrincipalMinor': rpi['sourcePrincipalMinor'], 'grossInterestMinor': rpi['grossInterestMinor'],
                         'taxWithheldMinor': rpi['taxWithheldMinor'], 'newPrincipalMinor': rpi['newPrincipalMinor'], 'cashCreditMinor': rpi['cashCreditMinor'],
                         'consentMethod': CONSENT['method'], 'consentReference': CONSENT['reference'], 'consentedAt': CONSENT['consentedAt'], 'approvalRequestId': U(962),
                         'periodicInterestPaidMinor': '0', 'periodicTaxPaidMinor': '0'},
            'periodicInterest': dict(inv_detail['periodicInterest']), 'history': []}
inv_succ['availableActions'], inv_succ['stepUp'] = actions(list(inv_detail['availableActions']), {
    **inv_detail['availableActions'], 'INVESTMENT_REDEMPTION': act('AVAILABLE', 'investments.redemption.request', 'investments.redemption.approve'),
    'INVESTMENT_ROLLOVER': act('BLOCKED', 'investments.rollover.request', 'investments.rollover.approve', ['MATURITY_NOT_DUE'])}, 'investment', INV9, 1)
fx('getInvestment.200.rollover-funded', 'get', '/investments/{investmentId}', 200, inv_succ,
   note='Rollover-funded successor of SFV-301 (synthetic mode): BOOKED at creation by the rollover approval. funding = null (no cash reservation: the principal came from the rollover), '
        'booking = null (the money moved in the ROLLOVER_SETTLED journal of the rollover record), version 1 and no history rows of its own; start = rollover value date; '
        'maturity on the full tenor of term version 3 (= the rollover quote target).')
# ── 0.5.0: half-up policy, periodic interest, custom rollover, three-person verification (synthetic-test-only mode) ──
P5 = W['policy050']
INV5, PER1, PER2, PER3, VER = U(305), U(331), U(332), U(333), U(341)
_qs = P5['quarterlySchedule']
_ends = ['2027-04-01', '2027-07-01', '2027-10-01', '2028-01-01']
_starts = ['2027-01-01'] + _ends[:3]
_days = [90, 91, 92, 92]


def _entry(i, state):
    final = i == 3
    settled = state == 'SETTLED'
    pid = None if final else [PER1, PER2, PER3][i]
    ver = None if final else (2 if settled else 1)
    if final:
        aa, st = None, None
    else:
        blk = {'DUE': [], 'SCHEDULED': ['INTEREST_PERIOD_NOT_DUE']}
        a = act('UNAVAILABLE', 'maturities.settlement.request', 'maturities.settlement.verify', []) if settled else (
            act('AVAILABLE', 'maturities.settlement.request', 'maturities.settlement.verify') if state == 'DUE' else
            act('BLOCKED', 'maturities.settlement.request', 'maturities.settlement.verify', blk['SCHEDULED'] + ['PREVIOUS_INTEREST_PERIOD_UNPAID']))
        aa = {'INTEREST_PAYMENT_SETTLEMENT': a}
        st = {'INTEREST_PAYMENT_SETTLEMENT': step('INTEREST_PAYMENT_SETTLEMENT', 'investment_interest_period', pid, ver)}
    return {'periodId': pid, 'sequence': i + 1, 'periodStart': _starts[i], 'periodEnd': _ends[i], 'daysInPeriod': _days[i], 'isFinal': final,
            'state': 'FINAL' if final else state, 'status': None if final else ('SETTLED' if settled else 'SCHEDULED'),
            'principalMinor': '100000000', 'grossInterestMinor': _qs['periodGrossMinor'][i], 'taxWithheldMinor': _qs['periodTaxMinor'][i],
            'netInterestMinor': str(int(_qs['periodGrossMinor'][i]) - int(_qs['periodTaxMinor'][i])),
            'cumulativeGrossMinor': _qs['cumulativeGrossMinor'][i], 'cumulativeTaxMinor': _qs['cumulativeTaxMinor'][i], 'estimated': not settled,
            'settlementJournalId': U(621) if settled else None, 'settledAt': '2027-04-01T09:00:00.000Z' if settled else None,
            'approvalRequestId': U(971) if settled else None, 'version': ver, 'etag': None if ver is None else f'"{ver}"', 'availableActions': aa, 'stepUp': st}


sched = {'investmentId': INV5, 'investmentReference': ref('SFV', 305), 'currency': 'NGN', 'status': 'BOOKED', 'frequency': 'QUARTERLY',
         'calculationPolicyCode': 'SIMPLE_ACT365_HALFUP_V2', 'dayCountConvention': 'ACT_365', 'roundingMode': 'HALF_UP', 'annualRateBps': 1200,
         'startDate': '2027-01-01', 'maturityDate': '2028-01-01', 'outstandingPrincipalMinor': '100000000', 'lifetimeInterestMinor': '12000000',
         'paidGrossMinor': _qs['periodGrossMinor'][0], 'paidTaxMinor': _qs['periodTaxMinor'][0],
         'entries': [_entry(0, 'SETTLED'), _entry(1, 'DUE'), _entry(2, 'SCHEDULED'), _entry(3, 'FINAL')], 'businessDate': '2027-07-02'}
fx('getInterestSchedule.200.quarterly', 'get', '/investments/{investmentId}/interest-schedule', 200, sched,
   note='QUARTERLY, 1,000,000.00 NGN at 12 %, ACT/365 nearest kobo (x-starfetch-worked-examples.policy050.quarterlySchedule): period 1 settled, period 2 due, period 3 not due, the final period settles with the maturity. Σ = 12,000,000 exactly.')
fx('getInterestSchedule.200.at-maturity', 'get', '/investments/{investmentId}/interest-schedule', 200,
   {**sched, 'investmentId': INV, 'investmentReference': ref('SFV', 301), 'frequency': 'AT_MATURITY', 'calculationPolicyCode': 'SYNTHETIC_SIMPLE_ACT365_FLOOR',
    'roundingMode': 'FLOOR', 'annualRateBps': 1250, 'startDate': '2026-12-02', 'maturityDate': '2027-06-02', 'outstandingPrincipalMinor': '25000000',
    'lifetimeInterestMinor': '1558219', 'paidGrossMinor': '0', 'paidTaxMinor': '0', 'entries': [], 'businessDate': '2026-12-02'},
   note='AT_MATURITY terms: no periodic entries; everything settles with the maturity.')
fx('requestInterestPaymentSettlement.202', 'post', '/interest-periods/{periodId}/change-requests', 202,
   approval('INTEREST_PAYMENT_SETTLEMENT', 'investment_interest_period', PER2, 1, {
       'investmentReference': ref('SFV', 305), 'accountReference': ACCT_REF, 'currency': 'NGN', 'periodId': PER2, 'sequence': 2, 'periodStart': '2027-04-01',
       'periodEnd': '2027-07-01', 'principalMinor': '100000000', 'calculationPolicyCode': 'SIMPLE_ACT365_HALFUP_V2',
       'cumulativeGrossMinor': _qs['cumulativeGrossMinor'][1], 'priorGrossMinor': _qs['cumulativeGrossMinor'][0], 'grossInterestMinor': _qs['periodGrossMinor'][1],
       'whtPolicyCode': SYN['whtPolicyCode'], 'whtRateBps': 1000, 'cumulativeTaxMinor': _qs['cumulativeTaxMinor'][1], 'priorTaxMinor': _qs['cumulativeTaxMinor'][0],
       'taxWithheldMinor': _qs['periodTaxMinor'][1], 'netInterestMinor': str(int(_qs['periodGrossMinor'][1]) - int(_qs['periodTaxMinor'][1])),
       'journalLines': [{'ledgerAccountCode': '5010', 'direction': 'DEBIT', 'amountMinor': _qs['periodGrossMinor'][1]},
                        {'ledgerAccountCode': '2310', 'direction': 'CREDIT', 'amountMinor': _qs['periodTaxMinor'][1]},
                        {'ledgerAccountCode': '2010', 'direction': 'CREDIT', 'amountMinor': str(int(_qs['periodGrossMinor'][1]) - int(_qs['periodTaxMinor'][1]))}],
       'requiresIndependentVerification': True},
            'maturities.settlement.request', 'maturities.settlement.verify'),
   request={'headers': H('"1"', True), 'body': {'action': 'INTEREST_PAYMENT_SETTLEMENT', 'reason': 'Quarter 2 interest is due (synthetic).'}},
   note='Three-person flow: next, an independent verifier records POST /money-flow-verifications; then a third person approves. Credits investor cash only.')
fx('requestInterestPaymentSettlement.422.not-due', 'post', '/interest-periods/{periodId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'This action is blocked.', {'blockers': ['INTEREST_PERIOD_NOT_DUE', 'PREVIOUS_INTEREST_PERIOD_UNPAID']}))
VBODY = {'approvalRequestId': APR, 'requestPayloadHash': 'e' * 64, 'reason': 'Checked the period figures against the schedule and the policy (synthetic).'}
verif = {'verificationId': VER, 'approvalRequestId': APR, 'action': 'INTEREST_PAYMENT_SETTLEMENT', 'targetType': 'investment_interest_period', 'targetId': PER2,
         'targetVersion': 1, 'requestPayloadHash': 'e' * 64, 'outcome': 'VERIFIED', 'verifiedByStaffId': STAFF['verifier'], 'makerStaffId': STAFF['maker'],
         'reason': VBODY['reason'], 'verifiedAt': '2027-07-02T09:00:00.000Z'}
fx('verifyMoneyFlow.201', 'post', '/money-flow-verifications', 201, verif,
   request={'headers': {**H(None, True)}, 'body': VBODY},
   note='Step-up binding: finance.money-flow.verify / admin_approval_request / request id / request version 1 / SHA-256 of these body bytes. Verifier ≠ maker.')
fx('verifyMoneyFlow.403.not-independent', 'post', '/money-flow-verifications', 403,
   error=err('VERIFIER_NOT_INDEPENDENT', 'The verifier must be a different person from the initiator and the approver.', {'blockers': ['VERIFIER_NOT_INDEPENDENT']}))
fx('verifyMoneyFlow.409.already', 'post', '/money-flow-verifications', 409,
   error=err('VERIFICATION_ALREADY_RECORDED', 'This request has already been verified.', {'verificationId': VER}))
fx('verifyMoneyFlow.409.stale', 'post', '/money-flow-verifications', 409,
   error=err('RESOURCE_VERSION_STALE', 'The record changed. Reload and try again.', {'currentVersion': 1}), note='The presented requestPayloadHash is not the current payload hash of the request (context.currentVersion = the request version). Reload GET /money-flow-verifications/{approvalRequestId} and verify again.')
fx('verifyMoneyFlow.422.not-applicable', 'post', '/money-flow-verifications', 422,
   error=err('ACTION_BLOCKED', 'This action is blocked.', {'blockers': ['VERIFICATION_NOT_APPLICABLE']}))
fx('getMoneyFlowVerification.200.pending', 'get', '/money-flow-verifications/{approvalRequestId}', 200,
   {'approvalRequestId': APR, 'action': 'INTEREST_PAYMENT_SETTLEMENT', 'required': True, 'requestStatus': 'PENDING', 'requestVersion': 1, 'requestPayloadHash': 'e' * 64,
    'verification': None, 'canVerify': True,
    'blockers': [], 'requiredPermission': 'money-flows.verify',
    'stepUp': {'operation': 'finance.money-flow.verify', 'targetType': 'admin_approval_request', 'targetId': APR, 'targetVersion': 1}},
   note='Viewer may verify: holds money-flows.verify, is not the maker, request PENDING, not yet verified.')
fx('getMoneyFlowVerification.200.verified', 'get', '/money-flow-verifications/{approvalRequestId}', 200,
   {'approvalRequestId': APR, 'action': 'INTEREST_PAYMENT_SETTLEMENT', 'required': True, 'requestStatus': 'PENDING', 'requestVersion': 1, 'requestPayloadHash': 'e' * 64,
    'verification': verif, 'canVerify': False,
    'blockers': ['VERIFICATION_ALREADY_RECORDED'], 'requiredPermission': 'money-flows.verify', 'stepUp': None},
   note='Verified: the approver must be neither the maker nor the verifier.')
custom = P5['customPartialRollover']  # the DEC-2 #2 rule (contract worked example); the fixture applies it to SFV-301's own figures
_croll = '15000000'
_cnet = str(int(rollq['grossInterestMinor']) - int(rollq['taxWithheldMinor']))
_ccash = str(int(rollq['sourcePrincipalMinor']) - int(_croll) + int(_cnet))
rollq_c = {**rollq, 'option': 'CUSTOM_PARTIAL_PRINCIPAL', 'rolloverPrincipalMinor': _croll, 'newPrincipalMinor': _croll, 'cashCreditMinor': _ccash,
           'target': {**TARGET, 'newExpectedReturnMinor': _ne(_croll)}, 'quoteHash': '5' * 64}
fx('getRolloverQuote.200.custom-partial', 'get', '/investments/{investmentId}/rollover-quote', 200,
   {'quote': rollq_c, 'blockers': [], 'consentRequired': True, 'consentMethods': L_CONSENT, 'requiredPermission': 'investments.rollover.request',
    'checkerPermission': 'investments.rollover.approve', 'canRequest': True, 'policyMode': 'SYNTHETIC_TEST_ONLY', 'quotedAt': '2027-06-02T08:00:00.000Z'},
   note='DEC-2 #2 rule (worked example policy050.customPartialRollover) on SFV-301: roll 15,000,000 of 25,000,000; 10,000,000 principal + 1,402,398 net interest = 11,402,398 credited to investor cash (no bank payment).')
fx('requestInvestmentChange.202.rollover-custom', 'post', '/investments/{investmentId}/change-requests', 202,
   approval('INVESTMENT_ROLLOVER', 'investment', INV, 4, {'investmentReference': ref('SFV', 301), 'accountReference': ACCT_REF, 'productReference': ref('SFP', 201),
                                                          'productName': 'Synthetic 182-day Fixed Note', 'termVersion': 1, 'currency': 'NGN', 'whtPolicyCode': rollq_c['whtPolicyCode'],
                                                          'option': 'CUSTOM_PARTIAL_PRINCIPAL', 'targetTermVersionId': U(214), 'quoteHash': '5' * 64, 'consent': CONSENT,
                                                          'sourcePrincipalMinor': rollq_c['sourcePrincipalMinor'], 'grossInterestMinor': rollq_c['grossInterestMinor'],
                                                          'taxWithheldMinor': rollq_c['taxWithheldMinor'], 'rolloverPrincipalMinor': rollq_c['rolloverPrincipalMinor'],
                                                          'newPrincipalMinor': rollq_c['newPrincipalMinor'], 'cashCreditMinor': rollq_c['cashCreditMinor'],
                                                          'periodicInterestPaidMinor': '0', 'periodicTaxPaidMinor': '0', 'requiresIndependentVerification': True,
                                                          'newMaturityDate': '2027-12-01', 'fromStatus': 'BOOKED', 'toStatus': 'ROLLED_OVER'},
            'investments.rollover.request', 'investments.rollover.approve'),
   request={'headers': H('"4"', True), 'body': {'action': 'INVESTMENT_ROLLOVER', 'reason': 'Investor asked to roll over part of the principal (synthetic).',
                                              'option': 'CUSTOM_PARTIAL_PRINCIPAL', 'targetTermVersionId': U(214), 'quoteHash': '5' * 64, 'consent': CONSENT,
                                              'rolloverPrincipalMinor': rollq_c['rolloverPrincipalMinor']}},
   note='The amount, target version, quoteHash, source version and consent are all bound; any change → QUOTE_CHANGED / stale.')
fx('requestInvestmentChange.422.rollover-amount', 'post', '/investments/{investmentId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'This action is blocked.', {'blockers': ['ROLLOVER_AMOUNT_INVALID']}), note='Custom amount 0, above the source principal, or not an integer.')
fx('requestInvestmentChange.422.paid-interest', 'post', '/investments/{investmentId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'This action is blocked.', {'blockers': ['PAID_INTEREST_PENALTY_POLICY_PENDING']}),
   note='Early redemption after periodic interest was credited: blocked until Finance / Compliance decide POL-25 (no claw-back, no double pay).')
fx('getRedemptionQuote.200.half-up', 'get', '/investments/{investmentId}/redemption-quote', 200,
   qresp({**rq(W['fullRedemption'], 4, 1, '6' * 64), **OTHER(306, 216, '9'), 'calculationPolicyCode': 'SIMPLE_ACT365_HALFUP_V2', 'roundingMode': 'HALF_UP', 'taxWithheldMinor': '131507',
          'netInterestMinor': str(1315068 - 394520 - 131507), 'netPayableMinor': str(40000000 + 1315068 - 394520 - 131507)}),
   note='0.5.0 default policy (nearest kobo) on another investment (SFV-306, a SIMPLE_ACT365_HALFUP_V2 term): tax 131,506.8 → 131,507 (floor gave 131,506); WHT on gross interest before the penalty.')
feat = lambda on, deps: {'state': 'ENABLED' if on else 'UNAVAILABLE', 'dependsOn': deps}


def caps(a4, a5, perms):
    features = {'GOVERNANCE': feat(True, []), 'INVESTOR_ACCOUNTS': feat(True, ['GOVERNANCE']), 'PRODUCTS_INVESTMENTS': feat(a4, ['GOVERNANCE', 'INVESTOR_ACCOUNTS']),
                'FINANCIAL_LEDGER': feat(a5, ['GOVERNANCE', 'INVESTOR_ACCOUNTS']), 'INVESTMENT_LIFECYCLE': feat(a4 and a5, ['PRODUCTS_INVESTMENTS', 'FINANCIAL_LEDGER'])}

    def d(f, perm, completes=None):
        on, has = features[f]['state'] == 'ENABLED', perm in perms
        return {'state': 'UNAVAILABLE' if not on else 'DENIED' if not has else 'AVAILABLE', 'available': on and has, 'requiredPermission': perm, 'hasPermission': has,
                'feature': f, 'featureState': features[f]['state'], 'blockers': [] if on else ['FEATURE_DEPENDENCY_UNAVAILABLE'], 'completionDependsOn': completes,
                'completionAvailable': True if completes is None else features[completes]['state'] == 'ENABLED', 'requiresStepUp': False, 'requiresIdempotencyKey': True}
    return {'viewer': {'staffId': STAFF['maker'], 'email': 'maker@synthetic.invalid', 'displayName': 'Synthetic Maker', 'status': 'ACTIVE', 'roles': ['OPERATIONS']},
            'features': features,
            'directActions': {'PRODUCT_DRAFT_CREATE': d('PRODUCTS_INVESTMENTS', 'products.draft'),
                              'INVESTMENT_PREPARE': d('PRODUCTS_INVESTMENTS', 'investments.prepare', 'INVESTMENT_LIFECYCLE'),
                              'TRANSACTION_PREPARE': d('FINANCIAL_LEDGER', 'transactions.prepare'), 'STATEMENT_IMPORT': d('FINANCIAL_LEDGER', 'finance.statement-import')},
            'governance': 'ENABLED', 'emergencyRecovery': 'DISABLED', 'credentialDelivery': 'OPERATOR_CLI', 'independentRecoveryAuthorization': {'allowed': False},
            'permissions': sorted(perms),
            'actions': {'INVESTMENT_REDEMPTION': {'request': a4 and a5 and 'investments.redemption.request' in perms, 'decide': False,
                                                  'makerPermission': 'investments.redemption.request', 'checkerPermission': 'investments.redemption.approve',
                                                  'feature': 'ENABLED' if a4 and a5 else 'UNAVAILABLE'}}}


_perms = ['investments.read', 'investments.prepare', 'investments.redemption.request', 'products.read', 'products.draft', 'transactions.read', 'transactions.prepare']
fx('getCapabilities.200', 'get', '/governance/capabilities', 200, caps(True, True, _perms),
   note='Both flags on. STATEMENT_IMPORT is DENIED (no finance.statement-import). `actions` is abbreviated to one entry here; the runtime lists every approval action.')
fx('getCapabilities.200.ledger-off', 'get', '/governance/capabilities', 200, caps(True, False, _perms),
   note='A4 on, A5 off: drafts and instructions can be prepared, but INVESTMENT_PREPARE.completionAvailable = false (funding/booking need the ledger); transaction/statement actions UNAVAILABLE.')

# ── errors / blocked ──
fx('requestInvestmentChange.422.blocked', 'post', '/investments/{investmentId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'The action is blocked.', {'blockers': ['KYC_NOT_APPROVED', 'BANK_DETAILS_NOT_VERIFIED']}), note='Render each code with x-starfetch-blocker-labels.')
fx('requestInvestmentChange.422.redemption', 'post', '/investments/{investmentId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'The action is blocked.', {'blockers': ['POLICY_NOT_CONFIGURED', 'TAX_POLICY_NOT_CONFIRMED']}),
   note='Production policy mode: redemption is implemented, but stays blocked until POL-16 (WHT) and the pending accounting policies are approved.')
fx('requestInvestmentChange.422.quote-changed', 'post', '/investments/{investmentId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'The action is blocked.', {'blockers': ['QUOTE_CHANGED']}), note='The server quote moved (next day, new version): GET the quote again and resend.')
fx('requestInvestmentChange.422.over-redemption', 'post', '/investments/{investmentId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'The action is blocked.', {'blockers': ['REDEMPTION_EXCEEDS_OUTSTANDING']}))
fx('requestInvestmentChange.422.conflict', 'post', '/investments/{investmentId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'The action is blocked.', {'blockers': ['CONFLICTING_REQUEST_PENDING']}),
   note='A redemption, rollover or maturity settlement of this investment is already pending.')
fx('requestInvestmentChange.409.pending', 'post', '/investments/{investmentId}/change-requests', 409,
   error=err('APPROVAL_ALREADY_PENDING', 'A request for this action is already pending.', {'approvalRequestId': APR}))
fx('requestInvestmentChange.409.stale', 'post', '/investments/{investmentId}/change-requests', 409,
   error=err('RESOURCE_VERSION_STALE', 'The record changed. Reload and try again.', {'currentVersion': 5}), note='A partial redemption moved the investment to version 5.')
fx('requestTransactionChange.422.unknown-blocker', 'post', '/transactions/{transactionId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'The action is blocked.', {'blockers': ['INSUFFICIENT_AVAILABLE_BALANCE']}),
   note='A blocker code the client does not know must show x-starfetch-blocker-fallback-label and stay blocked.')
fx('requestTransactionChange.409.stale', 'post', '/transactions/{transactionId}/change-requests', 409, error=err('RESOURCE_VERSION_STALE', 'The record changed. Reload and try again.', {'currentVersion': 3}))
fx('requestTransactionChange.409.pending', 'post', '/transactions/{transactionId}/change-requests', 409, error=err('APPROVAL_ALREADY_PENDING', 'A request for this action is already pending.', {'approvalRequestId': APR}))
fx('requestTransactionChange.428', 'post', '/transactions/{transactionId}/change-requests', 428, error=err('PRECONDITION_REQUIRED', 'If-Match is required.'))
fx('requestTransactionChange.403.stepup', 'post', '/transactions/{transactionId}/change-requests', 403, error=err('STEP_UP_INVALID', 'Re-authentication is required for this action.'))
fx('requestTransactionChange.403.permission', 'post', '/transactions/{transactionId}/change-requests', 403,
   error=err('FORBIDDEN', 'You do not have permission to perform this action.', {'requiredPermission': 'transactions.settle.request'}))
fx('importStatement.409.duplicate', 'post', '/finance/statements', 409, error=err('STATEMENT_ALREADY_IMPORTED', 'This statement has already been imported.', {'statementId': STMT}))
fx('createTransaction.400', 'post', '/transactions', 400, error=err('VALIDATION_FAILED', 'The request is invalid.'))
fx('getTransaction.404', 'get', '/transactions/{transactionId}', 404, error=err('NOT_FOUND', 'Not found.'))
fx('listTransactions.401', 'get', '/transactions', 401, error=err('UNAUTHENTICATED', 'Sign in again.'))
fx('getCapabilities.401', 'get', '/governance/capabilities', 401, error=err('UNAUTHENTICATED', 'Sign in again.'))
fx('listTransactions.503', 'get', '/transactions', 503, error=err('FEATURE_UNAVAILABLE', 'This feature is not available.', {'feature': 'FINANCIAL_LEDGER'}))
fx('listProducts.503', 'get', '/products', 503, error=err('FEATURE_UNAVAILABLE', 'This feature is not available.', {'feature': 'PRODUCTS_INVESTMENTS'}))
fx('requestInvestmentChange.503.dependency', 'post', '/investments/{investmentId}/change-requests', 503,
   error=err('FEATURE_UNAVAILABLE', 'This feature is not available.', {'feature': 'FINANCIAL_LEDGER'}), note='A4 on, A5 off: funding/booking need the ledger.')

# ── 0.7.0-a4a5-ops: operational closeout fixtures (synthetic; one coherent WHT flow on the SFV-301 maturity settlement) ──
import hashlib as _hl, re as _re
_HERE = os.path.dirname(os.path.abspath(__file__))
_SNAP = json.load(open(os.path.join(_HERE, 'a4a5_ops_runtime_snapshot.json'), encoding='utf-8'))
_OPS_SRC = open(os.path.join(_HERE, '..', '..', '..', 'src', 'modules', 'admin', 'a4a5', 'a4a5-operational.service.ts'), encoding='utf-8').read()
OS_ITEMS = _re.findall(r"\{ id: '(OS-\d)', item: '((?:[^'\\]|\\.)*)' \}", _OPS_SRC)
OS_SCOPE = _re.search(r"scope: '((?:[^'\\]|\\.)*)',\n\s+readiness", _OPS_SRC).group(1)
assert len(OS_ITEMS) == 6, 'cannot read OPENING_STATE_CHECKLIST'
POL13 = next(p for p in doc['x-starfetch-policy-register'] if p['id'] == 'POL-13')['status']
blk_of = lambda mode, a: next(x for x in _SNAP[mode]['actions'] if x['action'] == a)['blockers']
T_WHT_PREP, T_WHT_AUTH, T_WHT_POST, T_WHT_CORR = '2027-07-02T09:00:00.000Z', '2027-07-02T11:00:00.000Z', '2027-07-05T15:00:00.000Z', '2027-07-09T10:00:00.000Z'
fx('getReleasePolicy.200.production', 'get', '/finance/release-policy', 200, {**{k: v for k, v in _SNAP['production'].items() if k != 'entries' and k != 'actions'},
   'asOf': T_WHT_PREP, 'entries': _SNAP['production']['entries'], 'actions': _SNAP['production']['actions']},
   note='Production, no owner decision recorded (the state today): DEC-1/DEC-2 entries BASELINE_APPROVED, everything else BLOCKED. Runtime snapshot (dump-a4a5-ops-runtime.ts).')
fx('getReleasePolicy.200.synthetic', 'get', '/finance/release-policy', 200, {**{k: v for k, v in _SNAP['synthetic'].items() if k != 'entries' and k != 'actions'},
   'asOf': T_WHT_PREP, 'entries': _SNAP['synthetic']['entries'], 'actions': _SNAP['synthetic']['actions']},
   note='ADMIN_A4A5_POLICY_MODE=synthetic-test-only in a synthetic environment (ignored in production).')

BATCH, JRN_MAT, JRN_WHT, JRN_WHT_C, WHT_LINE = U(1101), U(603), U(1111), U(1112), U(1121)
WHT_REF = ref('SFW', 1101)
WHT_AMT, WHT_BASE = '155821', '1558219'
alloc = {'lineNo': 1, 'sourceJournalId': JRN_MAT, 'sourceLineNo': 4, 'sourceType': 'MATURITY_SETTLEMENT', 'investmentId': INV, 'investmentAccountId': ACCT, 'currency': 'NGN',
         'amountMinor': WHT_AMT, 'whtPolicyCode': 'WHT_10PCT_V1', 'whtRateBps': 1000, 'taxableBaseMinor': WHT_BASE, 'classification': 'INTEREST_AT_MATURITY', 'creditPostedOn': '2027-06-02'}
WHT_HASH = _hl.sha256('\n'.join('|'.join(str(alloc[k]) for k in ['lineNo', 'sourceJournalId', 'sourceLineNo', 'sourceType', 'investmentId', 'investmentAccountId', 'currency',
                                                                   'amountMinor', 'whtPolicyCode', 'whtRateBps', 'taxableBaseMinor', 'classification', 'creditPostedOn'])
                                  for _ in [0]).encode()).hexdigest()
sched_line = lambda state, batch=None: {'sourceJournalId': JRN_MAT, 'sourceJournalReference': ref('SFL', 603), 'sourceLineNo': 4, 'sourceType': 'MATURITY_SETTLEMENT', 'sourceId': MAT,
                                        'classification': 'INTEREST_AT_MATURITY', 'investmentId': INV, 'investmentReference': ref('SFV', 301), 'accountId': ACCT, 'accountReference': ACCT_REF,
                                        'currency': 'NGN', 'amountMinor': WHT_AMT, 'sourceTaxMinor': WHT_AMT, 'taxableBaseMinor': WHT_BASE, 'whtPolicyCode': 'WHT_10PCT_V1', 'whtRateBps': 1000,
                                        'creditPostedOn': '2027-06-02', 'state': state, 'batchId': batch and BATCH, 'batchReference': batch and WHT_REF, 'batchStatus': batch}
liab = {'currency': 'NGN', 'openingMinor': '0', 'creditsMinor': WHT_AMT, 'remittancesMinor': '0', 'correctionsMinor': '0', 'otherDebitsMinor': '0', 'otherCreditsMinor': '0',
        'closingMinor': WHT_AMT, 'identityHolds': True, 'negative': False}
sched = {'currency': 'NGN', 'periodStart': '2027-06-01', 'periodEnd': '2027-06-30', 'unit': 'MINOR', 'minorUnitScale': 2, 'liability': liab,
         'totals': {'creditCount': 1, 'eligibleMinor': WHT_AMT, 'allocatedMinor': '0', 'remittedMinor': '0', 'unclassifiedMinor': '0', 'sourceMismatchMinor': '0'}, 'complete': True,
         'proposal': {'whtPolicyCode': 'WHT_10PCT_V1', 'allocationCount': 1, 'amountMinor': WHT_AMT, 'scheduleHash': WHT_HASH},
         'blockers': blk_of('synthetic', 'WHT_REMITTANCE_AUTHORIZE'), 'lines': [sched_line('ELIGIBLE')]}
SCHED_Q = '?currency=NGN&periodStart=2027-06-01&periodEnd=2027-06-30&whtPolicyCode=WHT_10PCT_V1'
fx('getWhtSchedule.200.eligible', 'get', '/finance/wht/schedule', 200, sched, request={'query': SCHED_Q},
   note='Synthetic mode, June 2027 closed: the SFV-301 maturity WHT credit (10 % of the gross attributable interest, DEC-2 instructed example) is ELIGIBLE; send proposal.amountMinor + proposal.scheduleHash to prepare.')
fx('getWhtSchedule.200.production-blocked', 'get', '/finance/wht/schedule', 200, {**sched, 'blockers': blk_of('production', 'WHT_REMITTANCE_AUTHORIZE')}, request={'query': SCHED_Q},
   note='Production today: the schedule and roll-forward are readable, but remittance is blocked until the named owner decisions (POL-16 / POL-26 / POL-13 …) are recorded and released.')
fx('getWhtSchedule.200.after-correction', 'get', '/finance/wht/schedule', 200,
   {**sched, 'liability': {**liab, 'remittancesMinor': WHT_AMT, 'correctionsMinor': WHT_AMT}, 'periodStart': '2027-06-01', 'periodEnd': '2027-07-31'},
   request={'query': '?currency=NGN&periodStart=2027-06-01&periodEnd=2027-07-31&whtPolicyCode=WHT_10PCT_V1'},
   note='June–July 2027 after the remittance was posted (DR 2310) and then corrected (CR 2310): 0 + 155821 − 155821 + 155821 = 155821; the credit is ELIGIBLE again for a new batch.')

WACTS = [a['action'] for a in doc['x-starfetch-action-matrix'] if a['route'].startswith('POST /finance/wht/')]


def wht_batch(status, version, **kw):
    b = {'id': BATCH, 'batchReference': WHT_REF, 'status': status, 'version': version, 'etag': f'"{version}"', 'currency': 'NGN', 'authorityCode': 'SYNTH-AUTHORITY',
         'periodStart': '2027-06-01', 'periodEnd': '2027-06-30', 'amountMinor': WHT_AMT, 'allocationCount': 1, 'scheduleHash': WHT_HASH, 'whtPolicyCode': 'WHT_10PCT_V1',
         'policyBasis': 'SYNTHETIC_TEST_ONLY', 'releaseDecisionId': None, 'clearingAccountCode': '1010', 'preparedByStaffId': STAFF['maker'], 'createdAt': T_WHT_PREP,
         'authorizedAt': None, 'settledAt': None, 'failureCode': None, 'referenceMasked': None, 'valueDate': None, 'journalId': None, 'cancelReasonCode': None, 'cancelledAt': None,
         'correctionReasonCode': None, 'correctionJournalId': None, 'correctedAt': None}
    b.update(kw)
    return b


def wht_detail(item, applicable, history, journals=(), released=None):
    d = dict(item)
    a = {k: v for k, v in alloc.items() if k != 'investmentAccountId'}
    d['allocations'] = [{**a, 'accountId': ACCT, 'active': released is None, 'releasedAt': released and released[0], 'releaseReason': released and released[1]}]
    d['allocations'][0] = {k: d['allocations'][0][k] for k in ['lineNo', 'sourceJournalId', 'sourceLineNo', 'sourceType', 'classification', 'investmentId', 'accountId', 'currency',
                                                               'amountMinor', 'whtPolicyCode', 'whtRateBps', 'taxableBaseMinor', 'creditPostedOn', 'active', 'releasedAt', 'releaseReason']}
    d['journals'] = list(journals)
    d['history'] = history
    d['availableActions'], d['stepUp'] = actions(WACTS, {a: act('UNAVAILABLE', M[a]['makerPermission']) for a in WACTS if a not in applicable},
                                                 'wht_remittance_batch', BATCH, item['version'])
    return d


H_PREP = {'occurredAt': T_WHT_PREP, 'event': 'WHT_REMITTANCE_BATCH_PREPARED', 'approvalRequestId': None, 'fromStatus': None, 'toStatus': 'DRAFT'}
H_AUTH = {'occurredAt': T_WHT_AUTH, 'event': 'WHT_REMITTANCE_AUTHORIZED', 'approvalRequestId': U(971), 'fromStatus': 'DRAFT', 'toStatus': 'AUTHORIZED'}
H_POST = {'occurredAt': T_WHT_POST, 'event': 'WHT_REMITTANCE_POSTED', 'approvalRequestId': U(972), 'fromStatus': 'AUTHORIZED', 'toStatus': 'POSTED'}
H_CORR = {'occurredAt': T_WHT_CORR, 'event': 'WHT_REMITTANCE_CORRECTED', 'approvalRequestId': U(973), 'fromStatus': 'POSTED', 'toStatus': 'CORRECTED'}
J_POST = {'id': JRN_WHT, 'journalReference': ref('SFL', 1111), 'postingTemplate': 'WHT_REMITTANCE_POSTED', 'postedAt': T_WHT_POST}
J_CORR = {'id': JRN_WHT_C, 'journalReference': ref('SFL', 1112), 'postingTemplate': 'WHT_REMITTANCE_CORRECTED', 'postedAt': T_WHT_CORR}
draft = wht_batch('DRAFT', 1)
posted = wht_batch('POSTED', 3, authorizedAt=T_WHT_AUTH, settledAt=T_WHT_POST, referenceMasked='****7781', valueDate='2027-07-05', journalId=JRN_WHT)
corrected = {**posted, 'status': 'CORRECTED', 'version': 4, 'etag': '"4"', 'correctionReasonCode': 'PAYMENT_RETURNED_BY_BANK', 'correctionJournalId': JRN_WHT_C, 'correctedAt': T_WHT_CORR}
PREP_BODY = {'currency': 'NGN', 'periodStart': '2027-06-01', 'periodEnd': '2027-06-30', 'whtPolicyCode': 'WHT_10PCT_V1', 'authorityCode': 'SYNTH-AUTHORITY',
             'clearingAccountCode': '1010', 'expectedAmountMinor': WHT_AMT, 'expectedScheduleHash': WHT_HASH}
fx('prepareWhtRemittanceBatch.201', 'post', '/finance/wht/remittance-batches', 201,
   wht_detail(draft, ['WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_CANCEL'], [H_PREP]), request={'headers': H(), 'body': PREP_BODY},
   note='Synthetic: SYNTH-AUTHORITY and clearing account 1010 are placeholders — in production both must come from the released POL-26 owner decision (1010 only if Finance confirms it is the actual funding source).')
fx('prepareWhtRemittanceBatch.422.stale', 'post', '/finance/wht/remittance-batches', 422,
   error=err('ACTION_BLOCKED', 'This WHT remittance batch cannot be prepared.', {'blockers': ['WHT_SCHEDULE_STALE']}),
   request={'headers': H(), 'body': {**PREP_BODY, 'expectedAmountMinor': '155820'}}, note='The reviewed amount / hash differ from the current schedule: reload GET /finance/wht/schedule.')
fx('prepareWhtRemittanceBatch.422.production', 'post', '/finance/wht/remittance-batches', 422,
   error=err('ACTION_BLOCKED', 'This WHT remittance batch cannot be prepared.', {'blockers': sorted(set(blk_of('production', 'WHT_REMITTANCE_AUTHORIZE')) | {'RELEASE_POLICY_NOT_ACTIVE'})}),
   request={'headers': H(), 'body': PREP_BODY}, note='Production with no released POL-26 decision.')
fx('listWhtRemittanceBatches.200', 'get', '/finance/wht/remittance-batches', 200, page([posted]))
fx('getWhtRemittanceBatch.200.draft', 'get', '/finance/wht/remittance-batches/{batchId}', 200,
   wht_detail(draft, ['WHT_REMITTANCE_AUTHORIZE', 'WHT_REMITTANCE_CANCEL'], [H_PREP]))
fx('getWhtRemittanceBatch.200.posted', 'get', '/finance/wht/remittance-batches/{batchId}', 200,
   wht_detail(posted, ['WHT_REMITTANCE_CORRECTION'], [H_PREP, H_AUTH, H_POST], [J_POST]),
   note='Posted after the independently verified bank DEBIT line: journal DR 2310 / CR 1010 for 155821; the bank reference is stored only as digests + masked tail.')
fx('getWhtRemittanceBatch.200.corrected', 'get', '/finance/wht/remittance-batches/{batchId}', 200,
   wht_detail(corrected, [], [H_PREP, H_AUTH, H_POST, H_CORR], [J_POST, J_CORR], released=(T_WHT_CORR, 'CORRECTED')),
   note='Compensating mirror journal (DR 1010 / CR 2310); the original journal is untouched; the allocation is released for a new batch.')
wbase = {'batchReference': WHT_REF, 'currency': 'NGN', 'amountMinor': WHT_AMT, 'allocationCount': 1, 'scheduleHash': WHT_HASH, 'authorityCode': 'SYNTH-AUTHORITY',
         'periodStart': '2027-06-01', 'periodEnd': '2027-06-30', 'whtPolicyCode': 'WHT_10PCT_V1', 'clearingAccountCode': '1010'}
fx('requestWhtRemittanceChange.202.authorize', 'post', '/finance/wht/remittance-batches/{batchId}/change-requests', 202,
   approval('WHT_REMITTANCE_AUTHORIZE', 'wht_remittance_batch', BATCH, 1, {**wbase, 'fromStatus': 'DRAFT', 'toStatus': 'AUTHORIZED'},
            M['WHT_REMITTANCE_AUTHORIZE']['makerPermission'], M['WHT_REMITTANCE_AUTHORIZE']['checkerPermission'], created='2027-07-02T09:30:00.000Z'),
   request={'headers': H('"1"', True), 'body': {'action': 'WHT_REMITTANCE_AUTHORIZE', 'reason': 'June 2027 WHT schedule reconciled to 2310.'}},
   note='Three people: an independent verifier records POST /money-flow-verifications before the approver (finance.wht.approve) decides. Authorisation creates no journal.')
fx('requestWhtRemittanceChange.202.settle', 'post', '/finance/wht/remittance-batches/{batchId}/change-requests', 202,
   approval('WHT_REMITTANCE_SETTLE', 'wht_remittance_batch', BATCH, 2, {**wbase, 'fromStatus': 'AUTHORIZED', 'toStatus': 'POSTED', 'outcome': 'POSTED', 'statementLineId': WHT_LINE,
                                                                         'referenceMasked': '****7781', 'valueDate': '2027-07-05', 'evidenceReference': 'SYNTH-REMITTANCE-RECEIPT-001'},
            M['WHT_REMITTANCE_SETTLE']['makerPermission'], M['WHT_REMITTANCE_SETTLE']['checkerPermission'], created='2027-07-05T14:00:00.000Z'),
   request={'headers': H('"2"', True), 'body': {'action': 'WHT_REMITTANCE_SETTLE', 'reason': 'Bank debit for the remittance is on the imported statement.', 'outcome': 'POSTED',
                                                'evidence': {'statementLineId': WHT_LINE, 'bankReference': 'SYNTHREF7781', 'valueDate': '2027-07-05', 'evidenceReference': 'SYNTH-REMITTANCE-RECEIPT-001'}}},
   note='The 202 receipt is the A2 approval view; `details` shows the masked reference only (never the digests).')
fx('requestWhtRemittanceChange.202.correction', 'post', '/finance/wht/remittance-batches/{batchId}/change-requests', 202,
   approval('WHT_REMITTANCE_CORRECTION', 'wht_remittance_batch', BATCH, 3, {**wbase, 'fromStatus': 'POSTED', 'toStatus': 'CORRECTED', 'reasonCode': 'PAYMENT_RETURNED_BY_BANK', 'journalId': JRN_WHT},
            M['WHT_REMITTANCE_CORRECTION']['makerPermission'], M['WHT_REMITTANCE_CORRECTION']['checkerPermission'], created='2027-07-08T10:00:00.000Z'),
   request={'headers': H('"3"', True), 'body': {'action': 'WHT_REMITTANCE_CORRECTION', 'reason': 'Bank returned the remittance payment.', 'reasonCode': 'PAYMENT_RETURNED_BY_BANK'}})
fx('requestWhtRemittanceChange.422.production', 'post', '/finance/wht/remittance-batches/{batchId}/change-requests', 422,
   error=err('ACTION_BLOCKED', 'This action is blocked.', {'blockers': blk_of('production', 'WHT_REMITTANCE_AUTHORIZE')}),
   request={'headers': H('"1"', True), 'body': {'action': 'WHT_REMITTANCE_AUTHORIZE', 'reason': 'June 2027 WHT schedule reconciled to 2310.'}})

checklist = lambda sat: [{'id': i, 'item': t.replace("\\'", "'"), 'satisfied': sat.get(i)} for i, t in OS_ITEMS]
fx('getOpeningState.200.not-recorded', 'get', '/finance/opening-state', 200, {
    'policyId': 'POL-13', 'registerStatus': POL13, 'scope': OS_SCOPE.replace("\\'", "'"), 'readiness': 'NOT_RECORDED', 'blocker': 'OPENING_STATE_NOT_RECORDED', 'decision': None,
    'cutoffDate': None, 'firstLedgerActivityAt': T1, 'unit': 'MINOR',
    'rows': [{'currency': 'NGN', 'ledgerAccountCode': '1010', 'recordedMinor': None, 'ledgerMinor': '-50000000', 'status': 'NOT_RECORDED'},
             {'currency': 'NGN', 'ledgerAccountCode': '2010', 'recordedMinor': None, 'ledgerMinor': '50000000', 'status': 'NOT_RECORDED'}],
    'checklist': checklist({'OS-1': False, 'OS-2': False, 'OS-3': False, 'OS-4': False})},
   note='No POL-13 owner decision: nothing is an opening balance; recorded figures are null (unknown, never zero). ledgerMinor is credit-positive (an asset debit balance is negative).')
fx('getOpeningState.200.recorded-not-released', 'get', '/finance/opening-state', 200, {
    'policyId': 'POL-13', 'registerStatus': POL13, 'scope': OS_SCOPE.replace("\\'", "'"), 'readiness': 'RECORDED_NOT_RELEASED', 'blocker': 'OPENING_STATE_NOT_RECORDED',
    'decision': {'decisionId': U(1131), 'effectiveVersion': 1, 'approverName': 'Synthetic Finance Owner', 'approverRole': 'Synthetic Head of Finance', 'decidedOn': '2026-11-30',
                 'evidenceReference': 'SYNTH-OPENING-POSITION-001', 'intact': True},
    'cutoffDate': '2026-11-30', 'firstLedgerActivityAt': None, 'unit': 'MINOR',
    'rows': [{'currency': 'NGN', 'ledgerAccountCode': '1010', 'recordedMinor': '0', 'ledgerMinor': '0', 'status': 'MATCH'},
             {'currency': 'NGN', 'ledgerAccountCode': '2010', 'recordedMinor': '0', 'ledgerMinor': '0', 'status': 'MATCH'}],
    'checklist': checklist({'OS-1': True, 'OS-2': True, 'OS-3': True, 'OS-4': False})},
   note='SYNTHETIC decision (not a real approval): a new-business-only zero position at the cut-off matches the ledger; still blocked until POL-13 is APPROVED in code and pinned by the release.')

amt = lambda v, s: {'minor': v, 'state': s}
fx('getAccountBalanceContract.200', 'get', '/finance/balance-contract/{accountId}', 200, {
    'accountId': ACCT, 'accountReference': ACCT_REF, 'accountStatus': 'ACTIVE', 'asOf': T_INV_FUNDED, 'contractVersion': 'balance-contract/1', 'unit': 'MINOR', 'openingState': 'NOT_RELEASED',
    'balances': [{'currency': 'NGN', 'minorUnitScale': 2, 'projectionStatus': 'CONSISTENT', 'completeness': 'INCOMPLETE', 'completenessReasons': ['OPENING_STATE_NOT_RELEASED'],
                  'pendingMovementsExcluded': 0, 'available': amt('25000000', 'LEDGER_ONLY'), 'posted': amt('50000000', 'LEDGER_ONLY'), 'reserved': amt('25000000', 'LEDGER_ONLY'),
                  'postedPrincipal': amt('0', 'LEDGER_ONLY'), 'identity': 'available + reserved = posted (cash, ledger account 2010); principal (2020) is disjoint', 'mismatches': []}],
    'reservations': [{'reservationId': RES, 'sourceType': 'INVESTMENT', 'sourceId': INV, 'sourceReference': ref('SFV', 301), 'sourceStatus': 'FUNDED', 'currency': 'NGN',
                      'amountMinor': '25000000', 'reservedAt': T_INV_FUNDED, 'consumedBy': 'INVESTMENT_BOOK', 'consumeBlockers': blk_of('production', 'INVESTMENT_BOOK'),
                      'releasedBy': 'INVESTMENT_FUNDING_RELEASE', 'releaseBlockers': blk_of('production', 'INVESTMENT_FUNDING_RELEASE'),
                      'ledgerEffectOnRelease': 'none (cash never left 2010; reservation RELEASED, available restored)'}],
    'viewerCanReadReservations': True},
   note='Production-like: figures come from posted journals but are LEDGER_ONLY until the POL-13 opening state is released — show them with the "ledger only" label, never as verified.')
fx('getAccountBalanceContract.200.unknown', 'get', '/finance/balance-contract/{accountId}', 200, {
    'accountId': ACCT, 'accountReference': ACCT_REF, 'accountStatus': 'ACTIVE', 'asOf': T2, 'contractVersion': 'balance-contract/1', 'unit': 'MINOR', 'openingState': 'NOT_RELEASED',
    'balances': [{'currency': 'NGN', 'minorUnitScale': 2, 'projectionStatus': 'INCONSISTENT', 'completeness': 'UNKNOWN',
                  'completenessReasons': ['PROJECTION_INCONSISTENT', 'OPENING_STATE_NOT_RELEASED'], 'pendingMovementsExcluded': 0,
                  'available': amt(None, 'UNKNOWN'), 'posted': amt(None, 'UNKNOWN'), 'reserved': amt(None, 'UNKNOWN'), 'postedPrincipal': amt(None, 'UNKNOWN'),
                  'identity': 'available + reserved = posted (cash, ledger account 2010); principal (2020) is disjoint', 'mismatches': ['POSITION_CASH_NE_JOURNALS']}],
    'reservations': [], 'viewerCanReadReservations': True},
   note='Projection disagrees with the journals: every amount is UNKNOWN (null) — render "unknown", never 0.')
fx('getWhtSchedule.503', 'get', '/finance/wht/schedule', 503, error=err('FEATURE_UNAVAILABLE', 'This feature is not available.', {'feature': 'FINANCIAL_LEDGER'}),
   note='Also the answer during A4/A5 read-only inspection (ADMIN_A4A5_READ_ONLY_ENABLED): the operational closeout routes are NOT in the 15-route allowlist.')

# ── 0.5.1: request instants ──
CREATED = {'requestProductChange.202': '2026-12-01T09:15:00.000Z', 'requestInvestmentChange.202': '2026-12-01T10:35:00.000Z',
           'requestTransactionChange.202.settle': '2026-12-01T10:00:00.000Z', 'requestReconciliationChange.202': '2026-12-02T08:20:00.000Z',
           'requestMaturitySettlement.202': '2027-06-02T08:30:00.000Z', 'requestInvestmentChange.202.redemption-partial': '2027-03-12T09:00:00.000Z',
           'requestInvestmentChange.202.rollover': '2027-06-02T08:30:00.000Z', 'requestInvestmentChange.202.rollover-custom': '2027-06-02T08:30:00.000Z',
           'requestInterestPaymentSettlement.202': '2027-07-02T08:30:00.000Z'}
for _f in FX:
    if _f['name'] in CREATED:
        _a = _f['response']['data']
        _new = approval(_a['action'], _a['target']['type'], _a['target']['id'], _a['target']['version'], {}, '', '', created=CREATED[_f['name']])
        _a['createdAt'], _a['expiresAt'] = _new['createdAt'], _new['expiresAt']
assert not set(CREATED) - {f['name'] for f in FX}, 'CREATED names a missing fixture'
# ER-4: approval receipts echo the persisted, validated (trimmed) request reason.
for _f in FX:
    if _f['status'] == 202:
        _reason = _f['request']['body']['reason']
        _f['response']['data']['reason'] = _reason.strip()
sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from a4a5_fixture_semantics import semantic_problems  # noqa: E402
_sem = semantic_problems(FX, doc)
if _sem:
    print('\n'.join(_sem))
    raise SystemExit(f'{len(_sem)} semantic fixture problem(s)')

# ── validate + write ──
def validator_for(target):
    """Standard 2020-12 validator for `target`, resolving its #/components/... refs inside the contract document."""
    res = Resource.from_contents({**doc, 'x-fixture-target': target}, default_specification=DRAFT202012)
    return Draft202012Validator({'$ref': 'urn:a4a5#/x-fixture-target'}, registry=Registry().with_resource('urn:a4a5', res))


problems = []
OP_IDS = {}
for p, ops in doc['paths'].items():
    for m, o in ops.items():
        OP_IDS[(m, p)] = o
for f in FX:
    o = OP_IDS.get((f['method'], f['path']))
    if o is None:
        problems.append(f'{f["name"]}: no operation {f["method"]} {f["path"]}')
        continue
    r = o['responses'].get(str(f['status']))
    if r is None:
        problems.append(f'{f["name"]}: status {f["status"]} not documented')
        continue
    if '$ref' in r:
        r = doc['components']['responses'][r['$ref'].split('/')[-1]]
    v = validator_for(r['content']['application/json']['schema'])
    errs = sorted(v.iter_errors(f['response']), key=lambda e: list(e.absolute_path))
    for e in errs[:5]:
        problems.append(f'{f["name"]}: {"/".join(map(str, e.absolute_path))}: {e.message[:300]}')
    if f['request'] and f['request'].get('body') is not None:
        vb = validator_for(o['requestBody']['content']['application/json']['schema'])
        for e in list(vb.iter_errors(f['request']['body']))[:5]:
            problems.append(f'{f["name"]} request: {"/".join(map(str, e.absolute_path))}: {e.message[:300]}')
if problems:
    print('\n'.join(problems))
    raise SystemExit(f'{len(problems)} fixture problem(s)')
covered = {(f['method'], f['path']) for f in FX if 200 <= f['status'] < 300}
missing = [f'{m.upper()} {p}' for (m, p) in OP_IDS if (m, p) not in covered]
if missing:
    raise SystemExit('operations without a success fixture: ' + ', '.join(missing))
os.makedirs(OUT, exist_ok=True)
for old in os.listdir(OUT):
    if old.endswith('.json'):
        os.remove(os.path.join(OUT, old))
index = []
for f in FX:
    fn = f['name'] + '.json'
    with open(os.path.join(OUT, fn), 'w', encoding='utf-8', newline='\n') as fh:
        json.dump({'synthetic': True, 'operation': f'{f["method"].upper()} {f["path"]}', 'operationId': OP_IDS[(f['method'], f['path'])]['operationId'],
                   'status': f['status'], 'note': f['note'], 'request': f['request'], 'response': f['response']}, fh, indent=1, ensure_ascii=False)
        fh.write('\n')
    index.append({'file': fn, 'operation': f'{f["method"].upper()} {f["path"]}', 'status': f['status']})
with open(os.path.join(OUT, 'index.json'), 'w', encoding='utf-8', newline='\n') as fh:
    json.dump({'synthetic': True, 'spec': os.path.basename(SPEC), 'specVersion': doc['info']['version'], 'fixtures': index}, fh, indent=1)
    fh.write('\n')
print(f'fixtures {len(FX)} (success {sum(1 for f in FX if f["status"] < 300)}, error {sum(1 for f in FX if f["status"] >= 400)}), all valid; every operation has a success fixture')
