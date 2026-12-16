"""Semantic (beyond JSON Schema) consistency rules of the A4/A5 synthetic fixtures — 0.5.1 erratum.

Used by gen-a4a5-fixtures.py before anything is written; the same rules are re-checked against the RUNTIME interest
library by src/modules/admin/a4a5/admin-a4a5-fixture-semantics.spec.ts. Exact integer arithmetic only.

Rules (a fixture that breaks one is refused):
  money      funding = the consumed reservation of the ORIGINAL cash booking (historical, never the remaining principal);
             rollover-funded investments have funding = null and booking = null; outstanding = invested − Σ redemptions =
             current value = maturity principal; expected return / accrued interest / penalty / tax / net re-derived from
             the investment's own term (policy, rate, tenor, penalty, WHT code); payable = principal + expected.
  chronology investment / transaction version = number of its history rows (+1 for a rollover-created investment, which
             has none); createdAt = first row, updatedAt = last row; status = last toStatus; rows in time order;
             start date = UTC date of the booking instant (m28); funding ≤ booking; redemption value date = UTC date of
             its execution; quotes are taken on their value date; request expiresAt = createdAt + 7 days.
  binding    one productTermVersionId = one (content hash, policy, rate, WHT code) everywhere; a quote on a known
             investment carries that investment's term, versions and outstanding at the quoted version; a request
             carries the figures of the quote whose hash it presents; rollover target = the successor's term.
"""
import datetime as _dt

POLICY = {
    None: ('ACT_365', 'FLOOR'),
    'SYNTHETIC_SIMPLE_ACT365_FLOOR': ('ACT_365', 'FLOOR'),
    'SIMPLE_ACT365_FLOOR_V1': ('ACT_365', 'FLOOR'),
    'SIMPLE_ACT365_HALFUP_V2': ('ACT_365', 'HALF_UP'),
    'SIMPLE_ACT360_HALFUP_V1': ('ACT_360', 'HALF_UP'),
    'SIMPLE_ACT366LEAP_HALFUP_V1': ('ACT_366_LEAP', 'HALF_UP'),
}
WHT_RATE = {'WHT_10PCT_V1': 1000, 'SYNTHETIC_WHT_10PCT_GROSS': 1000}  # base GROSS_INTEREST (DEC-2 #3); tax before penalty


def D(s):
    return _dt.date.fromisoformat(s[:10])


def days(a, b):
    return (D(b) - D(a)).days


def add(a, n):
    return (D(a) + _dt.timedelta(days=n)).isoformat()


def rnd(num, den, mode):
    return num // den if mode == 'FLOOR' else (2 * num + den) // (2 * den)


def _leap(y):
    return y % 4 == 0 and (y % 100 != 0 or y % 400 == 0)


def interest(policy, principal, bps, start, end):
    dc, mode = POLICY.get(policy, POLICY[None])
    n = days(start, end)
    if dc == 'ACT_365':
        num, den = n, 365
    elif dc == 'ACT_360':
        num, den = n, 360
    else:
        d365 = d366 = 0
        cur, stop = D(start), D(end)
        while cur < stop:
            nxt = min(_dt.date(cur.year + 1, 1, 1), stop)
            if _leap(cur.year):
                d366 += (nxt - cur).days
            else:
                d365 += (nxt - cur).days
            cur = nxt
        num, den = 366 * d365 + 365 * d366, 133590
    return rnd(principal * bps * num, 10000 * den, mode)


def deductions(policy, gross, penalty_bps, wht_rate):
    mode = POLICY.get(policy, POLICY[None])[1]
    pen = rnd(gross * penalty_bps, 10000, mode) if penalty_bps else 0
    tax = rnd(gross * (wht_rate or 0), 10000, mode)
    return pen, tax, gross - pen - tax


def semantic_problems(FX, doc=None):
    out = []
    by = {f['name']: f for f in FX}

    def P(ok, name, msg):
        if not ok:
            out.append(f'{name}: {msg}')

    data = lambda f: (f['response'] or {}).get('data') if isinstance(f['response'], dict) else None
    invs = {}  # investmentId -> (name, detail)
    for f in FX:
        d = data(f)
        if f['path'] == '/investments/{investmentId}' and f['method'] == 'get' and f['status'] == 200 or f['name'] == 'createInvestment.201':
            invs.setdefault(d['investmentId'], []).append((f['name'], d))

    # ── term identity: one id = one content everywhere ──
    terms = {}

    def term_seen(name, tid, **kv):
        if tid is None:
            return
        cur = terms.setdefault(tid, {})
        for k, v in kv.items():
            if v is None:
                continue
            if k in cur and cur[k][0] != v:
                out.append(f'{name}: term {tid} {k} = {v!r} but {cur[k][1]} says {cur[k][0]!r}')
            cur.setdefault(k, (v, name))

    def term_obj(name, t):
        term_seen(name, t['productTermVersionId'], hash=t['contentHash'], policy=t['calculationPolicyCode'], rate=t['annualRateBps'],
                  wht=t['withholdingTaxPolicyCode'], version=t['version'], tenor=t['tenorDays'])

    for f in FX:
        d = data(f)
        if not isinstance(d, dict):
            continue
        if isinstance(d.get('terms'), dict) and 'productTermVersionId' in d['terms']:
            term_obj(f['name'], d['terms'])
        if isinstance(d.get('terms'), dict) and 'versions' in d['terms']:
            for t in d['terms']['versions']:
                term_obj(f['name'], t)
        q = d.get('quote')
        if isinstance(q, dict) and 'termContentHash' in q:
            term_seen(f['name'], q['productTermVersionId'], hash=q['termContentHash'], policy=q['calculationPolicyCode'], rate=q['annualRateBps'], wht=q['whtPolicyCode'])
        if isinstance(q, dict) and isinstance(q.get('target'), dict):
            t = q['target']
            term_seen(f['name'], t['productTermVersionId'], hash=t['contentHash'], policy=t['calculationPolicyCode'], rate=t['annualRateBps'],
                      version=t['termVersion'], tenor=t['tenorDays'])

    # ── investments ──
    def booked_version(d):
        return d['version'] - len(d['redemptions'])

    for iid, rows in invs.items():
        for name, d in rows:
            h = d['history']
            rf = d['rolledOverFromInvestmentId'] is not None
            t = d['terms']
            ts = [e['occurredAt'] for e in h]
            P(ts == sorted(ts), name, 'history out of time order')
            P(d['version'] == len(h) + (1 if rf else 0), name, f'version {d["version"]} != history rows {len(h)} (+1 if rollover-created)')
            P(d['etag'] == f'"{d["version"]}"', name, 'etag != version')
            if h:
                P(d['createdAt'] == h[0]['occurredAt'], name, 'createdAt != first history row')
                P(d['updatedAt'] == h[-1]['occurredAt'], name, 'updatedAt != last history row')
                P(d['status'] == h[-1]['toStatus'], name, 'status != last history toStatus')
            P(t['productTermVersionId'] == d['productTermVersionId'] and t['version'] == d['termVersion'], name, 'terms object is not the investment term')
            if d['status'] == 'DRAFT':
                P(d['funding'] is None and d['booking'] is None and d['maturity'] is None and d['amountInvestedMinor'] is None, name, 'draft carries money state')
            if d['status'] != 'BOOKED':
                continue
            inv, red = int(d['amountInvestedMinor']), int(d['redeemedPrincipalMinor'])
            o = inv - red
            P(d['outstandingPrincipalMinor'] == d['currentValueMinor'] == str(o), name, 'outstanding / current value != invested − redeemed')
            P(d['maturityDate'] == add(d['startDate'], t['tenorDays']), name, 'maturityDate != startDate + term tenor')
            P(d['requestedAmountMinor'] == d['amountInvestedMinor'], name, 'requested != invested')
            if rf:
                r = d['rollover']
                P(d['funding'] is None and d['booking'] is None, name, 'rollover-funded investment must have funding = null and booking = null')
                P(bool(r) and r['role'] == 'SUCCESSOR' and r['newInvestmentId'] == iid and r['sourceInvestmentId'] == d['rolledOverFromInvestmentId']
                  and r['newPrincipalMinor'] == d['amountInvestedMinor'] and r['valueDate'] == d['startDate'], name, 'rollover view does not fund this investment')
                P(not h and d['createdAt'] == d['updatedAt'] == d['valuationAsOf'], name, 'rollover-created: created = updated = booked instant')
                at = d['valuationAsOf']
            else:
                fu, b = d['funding'], d['booking']
                P(bool(fu) and fu['status'] == 'CONSUMED' and fu['amountMinor'] == d['amountInvestedMinor'], name,
                  f'funding {fu and fu["amountMinor"]} != booked principal {d["amountInvestedMinor"]} (funding is historical)')
                P(bool(b), name, 'cash booking without booking journal')
                if not (fu and b):
                    continue
                at = b['bookedAt']
                P(fu['reservedAt'] <= at, name, 'funded after booking')
                ev = {e['event']: e for e in h}
                P(ev.get('INVESTMENT_FUNDED', {}).get('occurredAt') == fu['reservedAt'] and ev['INVESTMENT_FUNDED']['approvalRequestId'] == fu['approvalRequestId'],
                  name, 'INVESTMENT_FUNDED row != funding')
                P(ev.get('INVESTMENT_BOOKED', {}).get('occurredAt') == at and ev['INVESTMENT_BOOKED']['approvalRequestId'] == b['approvalRequestId'],
                  name, 'INVESTMENT_BOOKED row != booking')
            P(d['valuationAsOf'] == at, name, 'valuationAsOf != booking instant')
            P(at[:10] == d['startDate'], name, 'startDate != UTC date of the booking instant (m28)')
            m = d['maturity']
            exp = interest(t['calculationPolicyCode'], o, t['annualRateBps'], d['startDate'], d['maturityDate'])
            P(m['principalMinor'] == str(o) and m['dueDate'] == d['maturityDate'], name, 'maturity principal / due date')
            P(m['expectedReturnMinor'] == str(exp), name, f'maturity expected {m["expectedReturnMinor"]} != {exp} ({t["calculationPolicyCode"]})')
            before, tot = inv, 0
            for r in d['redemptions']:
                pr = int(r['principalMinor'])
                P(r['createdAt'][:10] == r['valueDate'] and d['startDate'] <= r['valueDate'] < d['maturityDate'], name, 'redemption value date')
                P(r['type'] == ('FULL' if pr == before else 'PARTIAL'), name, 'redemption type')
                g = interest(t['calculationPolicyCode'], pr, t['annualRateBps'], d['startDate'], r['valueDate'])
                pen, tax, net = deductions(t['calculationPolicyCode'], g, t['earlyRedemptionPenaltyBps'], WHT_RATE.get(t['withholdingTaxPolicyCode']))
                got = [r['accruedInterestMinor'], r['penaltyMinor'], r['taxWithheldMinor'], r['netPayableMinor']]
                P(got == [str(g), str(pen), str(tax), str(pr + net)], name, f'redemption figures {got} != {[g, pen, tax, pr + net]}')
                ev = [e for e in h if e['approvalRequestId'] == r['approvalRequestId']]
                P(len(ev) == 1 and ev[0]['occurredAt'] == r['createdAt'] and ev[0]['event'] == ('INVESTMENT_REDEEMED' if r['type'] == 'FULL' else 'INVESTMENT_PARTIALLY_REDEEMED'),
                  name, 'redemption history row')
                before -= pr
                tot += pr
                P(r['outstandingAfterMinor'] == str(before), name, 'redemption outstandingAfter chain')
            P(tot == red, name, 'redeemedPrincipal != Σ redemptions')

    def inv_at(iid, version):
        """(detail, outstanding, maturityVersion, index of the next redemption) of a known cash investment at `version`."""
        name, d = invs[iid][-1]
        k = version - booked_version(d)
        if d['status'] != 'BOOKED' or k < 0 or k > len(d['redemptions']):
            return None
        return d, int(d['amountInvestedMinor']) - sum(int(r['principalMinor']) for r in d['redemptions'][:k]), 1 + k, k

    # ── redemption quotes ──
    quotes = {}
    for f in FX:
        d = data(f)
        if f['path'] != '/investments/{investmentId}/redemption-quote' or not d:
            continue
        q, name = d['quote'], f['name']
        if q['quoteHash']:
            quotes[q['quoteHash']] = q
        P(d['quotedAt'][:10] == q['valueDate'], name, 'quote not taken on its value date')
        P(q['daysElapsed'] == days(q['startDate'], q['valueDate']), name, 'daysElapsed')
        before, pr = int(q['outstandingBeforeMinor']), int(q['principalMinor'])
        P(q['outstandingAfterMinor'] == str(before - pr) and q['redemptionType'] == ('FULL' if pr == before else 'PARTIAL'), name, 'outstanding after / type')
        g = interest(q['calculationPolicyCode'], pr, q['annualRateBps'], q['startDate'], q['valueDate'])
        pen, tax, net = deductions(q['calculationPolicyCode'], g, q['penaltyBps'], q['whtRateBps'])
        P([q['accruedInterestMinor'], q['penaltyMinor']] == [str(g), str(pen)], name, 'accrued / penalty')
        if q['taxWithheldMinor'] is not None:
            P([q['taxableInterestMinor'], q['taxWithheldMinor'], q['netInterestMinor'], q['netPayableMinor']] == [str(g), str(tax), str(net), str(pr + net)], name, 'tax / net')
        P(tuple(POLICY.get(q['calculationPolicyCode'], (None, None))) == (q['dayCountConvention'], q['roundingMode']), name, 'policy dimensions')
        after = before - pr
        rem = interest(q['calculationPolicyCode'], after, q['annualRateBps'], q['startDate'], q['maturityDate']) if after else None
        P(q['remainingExpectedReturnMinor'] == (None if rem is None else str(rem)), name, 'remaining expected return')
        if q['investmentId'] in invs:
            st = inv_at(q['investmentId'], q['investmentVersion'])
            P(st is not None, name, 'quoted version is not a state of the investment fixture')
            if st:
                inv, o, mv, k = st
                t = inv['terms']
                P([q['productTermVersionId'], q['termContentHash'], q['calculationPolicyCode'], q['annualRateBps'], q['penaltyBps'], q['whtPolicyCode'], q['whtPolicyStatus']]
                  == [t['productTermVersionId'], t['contentHash'], t['calculationPolicyCode'], t['annualRateBps'], t['earlyRedemptionPenaltyBps'],
                      t['withholdingTaxPolicyCode'], t['withholdingTaxPolicyStatus']], name, 'quote term != investment term')
                P([q['startDate'], q['maturityDate'], q['maturityId'], q['maturityVersion'], q['outstandingBeforeMinor']]
                  == [inv['startDate'], inv['maturityDate'], inv['maturity']['maturityId'], mv, str(o)], name, 'quote dates / versions / outstanding != investment at that version')
                if k < len(inv['redemptions']) and inv['redemptions'][k]['valueDate'] == q['valueDate'] and inv['redemptions'][k]['principalMinor'] == q['principalMinor']:
                    r = inv['redemptions'][k]
                    P([r['accruedInterestMinor'], r['penaltyMinor'], r['taxWithheldMinor'], r['netPayableMinor'], r['outstandingAfterMinor']]
                      == [q['accruedInterestMinor'], q['penaltyMinor'], q['taxWithheldMinor'], q['netPayableMinor'], q['outstandingAfterMinor']], name, 'executed redemption != its quote')
                    if k == len(inv['redemptions']) - 1:
                        P(inv['maturity']['expectedReturnMinor'] == q['remainingExpectedReturnMinor'], name, 'rescheduled maturity != quoted remaining return')

    # ── rollover quotes ──
    rquotes = {}
    for f in FX:
        d = data(f)
        if f['path'] != '/investments/{investmentId}/rollover-quote' or not d:
            continue
        q, name = d['quote'], f['name']
        rquotes[q['quoteHash']] = (name, q)
        P(d['quotedAt'][:10] == q['valueDate'] == q['dueDate'], name, 'rollover quote not taken on the due date')
        src = invs.get(q['investmentId'], [(None, None)])[-1][1]
        mode = 'FLOOR'
        if src:
            t = src['terms']
            mode = POLICY.get(t['calculationPolicyCode'], POLICY[None])[1]
            P(q['investmentVersion'] == src['version'] and q['sourcePrincipalMinor'] == src['outstandingPrincipalMinor'] and q['dueDate'] == src['maturityDate']
              and q['maturityId'] == src['maturity']['maturityId'] and q['grossInterestMinor'] == src['maturity']['expectedReturnMinor'], name, 'rollover quote != source investment')
            P([q['whtPolicyCode'], q['whtPolicyStatus']] == [t['withholdingTaxPolicyCode'], t['withholdingTaxPolicyStatus']], name, 'WHT code != source term code')
            P(q['rolloverOptions'] == t['rolloverOptions'] and q['option'] in t['rolloverOptions'], name, 'rollover options != source term options')
        g, s0 = int(q['grossInterestMinor']), int(q['sourcePrincipalMinor'])
        tax = rnd(g * q['whtRateBps'], 10000, mode)
        net = g - tax
        P([q['taxableInterestMinor'], q['taxWithheldMinor'], q['netInterestMinor']] == [str(g), str(tax), str(net)], name, 'rollover tax / net')
        new = {'PRINCIPAL_ONLY': s0, 'PRINCIPAL_PLUS_NET_INTEREST': s0 + net}.get(q['option'], int(q['rolloverPrincipalMinor'] or 0))
        P(q['newPrincipalMinor'] == str(new) and q['cashCreditMinor'] == str(s0 + net - new), name, 'new principal / cash credit')
        P((q['rolloverPrincipalMinor'] is None) == (q['option'] != 'CUSTOM_PARTIAL_PRINCIPAL'), name, 'rolloverPrincipalMinor only for CUSTOM')
        tg = q['target']
        P(tg['newStartDate'] == q['valueDate'] and tg['newMaturityDate'] == add(q['valueDate'], tg['tenorDays']), name, 'target dates')
        P(tg['newExpectedReturnMinor'] == str(interest(tg['calculationPolicyCode'], new, tg['annualRateBps'], tg['newStartDate'], tg['newMaturityDate'])), name, 'target expected return')

    # rollover-funded successor = the executed PPNI quote
    for iid, rows in invs.items():
        name, d = rows[-1]
        if d['rolledOverFromInvestmentId'] is None:
            continue
        r = d['rollover']
        match = [q for _, q in rquotes.values() if q['investmentId'] == d['rolledOverFromInvestmentId'] and q['option'] == r['option']]
        P(len(match) == 1, name, 'no rollover quote for the successor')
        if match:
            q = match[0]
            P([r['sourcePrincipalMinor'], r['grossInterestMinor'], r['taxWithheldMinor'], r['newPrincipalMinor'], r['cashCreditMinor'], r['valueDate']]
              == [q['sourcePrincipalMinor'], q['grossInterestMinor'], q['taxWithheldMinor'], q['newPrincipalMinor'], q['cashCreditMinor'], q['valueDate']], name, 'successor != executed quote')
            P([d['productTermVersionId'], d['terms']['contentHash'], d['maturityDate'], d['maturity']['expectedReturnMinor']]
              == [q['target']['productTermVersionId'], q['target']['contentHash'], q['target']['newMaturityDate'], q['target']['newExpectedReturnMinor']], name, 'successor term / schedule != quote target')
            P(r['consentedAt'] <= d['createdAt'] and d['createdAt'][:10] == q['valueDate'], name, 'successor created on the rollover value date, after consent')

    # ── approval requests ──
    for f in FX:
        d = data(f)
        if f['status'] != 202 or not d or 'expiresAt' not in d:
            continue
        name = f['name']
        reason = ((f.get('request') or {}).get('body') or {}).get('reason')
        P(isinstance(reason, str) and d.get('reason') == reason.strip(), name, 'approval receipt reason != submitted reason')
        c = _dt.datetime.fromisoformat(d['createdAt'].replace('Z', '+00:00'))
        P(d['expiresAt'] == (c + _dt.timedelta(days=7)).strftime('%Y-%m-%dT%H:%M:%S.000Z'), name, 'expiresAt != createdAt + 7 days')
        det, tgt = d['details'], d['target']
        if tgt['type'] == 'investment' and tgt['id'] in invs:
            iname, inv = invs[tgt['id']][-1]
            if 'termVersion' in det:
                P(det['termVersion'] == inv['termVersion'], name, 'details.termVersion != investment term version')
            if inv['status'] == 'BOOKED' and tgt['version'] >= booked_version(inv):
                P(d['createdAt'] >= inv['valuationAsOf'], name, 'request on the booked investment made before booking')
            elif inv['status'] == 'BOOKED' and inv['history']:
                at = [e['occurredAt'] for e in inv['history']]
                P(at[tgt['version'] - 1] <= d['createdAt'] <= at[tgt['version']], name, 'request outside the life of the bound version')
        if d['action'] == 'INVESTMENT_REDEMPTION':
            q = quotes.get(det['quoteHash'])
            P(q is not None, name, 'no quote with this hash')
            if q:
                keys = ['principalMinor', 'redemptionType', 'valueDate', 'daysElapsed', 'outstandingBeforeMinor', 'outstandingAfterMinor', 'accruedInterestMinor',
                        'penaltyBps', 'penaltyMinor', 'whtPolicyCode', 'whtRateBps', 'taxableInterestMinor', 'taxWithheldMinor', 'netPayableMinor']
                P([det[k] for k in keys] == [q[k] for k in keys] and tgt['version'] == q['investmentVersion'], name, 'request details != presented quote')
                P(d['createdAt'][:10] == q['valueDate'], name, 'request not made on the quote value date')
        if d['action'] == 'INVESTMENT_ROLLOVER':
            rq = rquotes.get(det['quoteHash'])
            P(rq is not None, name, 'no rollover quote with this hash')
            if rq:
                q = rq[1]
                keys = ['option', 'sourcePrincipalMinor', 'grossInterestMinor', 'whtPolicyCode', 'taxWithheldMinor', 'newPrincipalMinor', 'cashCreditMinor']
                P([det.get(k) for k in keys] == [q[k] for k in keys] and det['targetTermVersionId'] == q['target']['productTermVersionId']
                  and det['newMaturityDate'] == q['target']['newMaturityDate'] and tgt['version'] == q['investmentVersion'], name, 'request details != presented quote')
                P(det['consent']['termsContentHash'] == q['target']['contentHash'] and det['consent']['consentedAt'] <= d['createdAt'], name, 'consent binding / time')
                if q['option'] == 'CUSTOM_PARTIAL_PRINCIPAL':
                    P(det['rolloverPrincipalMinor'] == q['rolloverPrincipalMinor'], name, 'custom amount')
        if f.get('request') and (f['request'].get('body') or {}).get('quoteHash'):
            P(f['request']['body']['quoteHash'] == det['quoteHash'], name, 'body quoteHash != details quoteHash')

    # ── maturities ──
    for f in FX:
        d = data(f)
        if not f['path'].startswith('/maturities/{maturityId}') or f['method'] != 'get' or not d:
            continue
        name = f['name']
        P(int(d['payableMinor']) == int(d['principalMinor']) + int(d['expectedReturnMinor']), name, 'payable != principal + expected')
        src = invs.get(d['investmentId'], [(None, None)])[-1][1]
        if src and src['maturity']['maturityId'] == d['maturityId']:
            P([d['principalMinor'], d['expectedReturnMinor'], d['dueDate'], d['calculationPolicyCode']]
              == [src['maturity']['principalMinor'], src['maturity']['expectedReturnMinor'], src['maturityDate'], src['terms']['calculationPolicyCode']], name, 'maturity != investment schedule')
            P(d['createdAt'] == src['valuationAsOf'], name, 'maturity not created at booking')
        P(d['version'] == 1 + len(d['history']), name, 'maturity version != 1 + history rows')
        if d['status'] == 'SETTLED':
            mode = POLICY.get(d['calculationPolicyCode'], POLICY[None])[1]
            g = int(d['actualReturnMinor'])
            P(d['taxWithheldMinor'] == str(rnd(g * d['whtRateBps'], 10000, mode)) and d['netReturnMinor'] == str(g - int(d['taxWithheldMinor'])), name, 'settled tax / net')
            P(d['settledAt'][:10] >= d['dueDate'] and d['history'][-1]['occurredAt'] == d['settledAt'], name, 'settled before due / history')
            if src:
                P(d['whtPolicyCode'] == src['terms']['withholdingTaxPolicyCode'], name, 'settlement WHT code != term code')

    # ── transactions ──
    for f in FX:
        d = data(f)
        if not (f['path'] == '/transactions/{transactionId}' and f['method'] == 'get' or f['name'] == 'createTransaction.201') or not d or 'history' not in d:
            continue
        name, h = f['name'], d['history']
        ts = [e['occurredAt'] for e in h]
        P(ts == sorted(ts) and d['version'] == len(h) and d['createdAt'] == h[0]['occurredAt'] and d['updatedAt'] == h[-1]['occurredAt'] and d['status'] == h[-1]['toStatus'],
          name, 'transaction version / chronology')
        ap = [e for e in h if e['event'] == 'TRANSACTION_APPROVED']
        P(not ap or ap[0]['approvalRequestId'] == d['approvalRequestId'], name, 'approved row != approvalRequestId')
        if d['status'] == 'POSTED':
            po = [e for e in h if e['event'] == 'TRANSACTION_POSTED'][0]
            P(d['occurredAt'] == po['occurredAt'] == d['settlement']['settledAt'] == d['journal']['postedAt'] and po['approvalRequestId'] == d['settlement']['approvalRequestId'],
              name, 'posting instant / settlement approval')
        if d.get('reservation'):
            P(d['reservation']['amountMinor'] == d['amountMinor'], name, 'reservation != amount')

    # ── interest schedule ──
    for f in FX:
        d = data(f)
        if f['path'] != '/investments/{investmentId}/interest-schedule' or not d:
            continue
        name, e = f['name'], d['entries']
        life = interest(d['calculationPolicyCode'], int(d['outstandingPrincipalMinor']), d['annualRateBps'], d['startDate'], d['maturityDate'])
        P(d['lifetimeInterestMinor'] == str(life), name, f'lifetime {d["lifetimeInterestMinor"]} != {life}')
        if e:
            P(e[0]['periodStart'] == d['startDate'] and e[-1]['periodEnd'] == d['maturityDate'] and all(a['periodEnd'] == b['periodStart'] for a, b in zip(e, e[1:])), name, 'periods not contiguous')
            P(e[-1]['cumulativeGrossMinor'] == str(life) and sum(int(x['grossInterestMinor']) for x in e) == life, name, 'Σ periods != lifetime')
            cg = ct = 0
            for x in e:
                cg += int(x['grossInterestMinor'])
                ct += int(x['taxWithheldMinor'])
                P(x['cumulativeGrossMinor'] == str(cg) and x['cumulativeTaxMinor'] == str(ct) and x['daysInPeriod'] == days(x['periodStart'], x['periodEnd'])
                  and x['netInterestMinor'] == str(int(x['grossInterestMinor']) - int(x['taxWithheldMinor'])), name, f'period {x["sequence"]} arithmetic')
            st = [x for x in e if x['state'] == 'SETTLED']
            P(d['paidGrossMinor'] == str(sum(int(x['grossInterestMinor']) for x in st)) and d['paidTaxMinor'] == str(sum(int(x['taxWithheldMinor']) for x in st)), name, 'paid totals')

    # ── finance summary ──
    for f in FX:
        d = data(f)
        if f['path'] != '/finance/summary' or not d:
            continue
        for c in d['totalsByCurrency']:
            acc = {a['ledgerAccountCode']: a for a in c['accounts']}
            P(sum(int(a['debitMinor']) for a in c['accounts']) == int(c['postedDebitMinor']) == int(c['postedCreditMinor']) == sum(int(a['creditMinor']) for a in c['accounts']),
              f['name'], 'debits != credits')
            for a in c['accounts']:
                bal = int(a['debitMinor']) - int(a['creditMinor'])
                P(a['balanceMinor'] == str(bal if a['normalBalance'] == 'DEBIT' else -bal), f['name'], f'{a["ledgerAccountCode"]} balance')
            P(c['investorCashMinor'] == acc['2010']['balanceMinor'] and c['investorPrincipalMinor'] == acc['2020']['balanceMinor']
              and int(c['availableInvestorCashMinor']) == int(c['investorCashMinor']) - int(c['reservedMinor']), f['name'], 'summary cash / principal / available')

    # ── money-flow verification ──
    for f in FX:
        d = data(f)
        if f['path'] != '/money-flow-verifications' or f['status'] != 201:
            continue
        reqs = [data(g) for g in FX if g['status'] == 202 and data(g) and data(g).get('id') == d['approvalRequestId'] and data(g).get('action') == d['action']]
        P(len(reqs) == 1, f['name'], 'no request for this verification')
        if reqs:
            a = reqs[0]
            P(d['verifiedAt'] > a['createdAt'] and d['targetId'] == a['target']['id'] and d['targetVersion'] == a['target']['version']
              and d['makerStaffId'] == a['maker']['staffId'] != d['verifiedByStaffId'], f['name'], 'verification binding / time / independence')
    return out
