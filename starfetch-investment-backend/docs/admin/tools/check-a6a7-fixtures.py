#!/usr/bin/env python3
"""Checks the written A6/A7 fixtures and (re)writes the operation × status matrix.

    python3 docs/admin/tools/check-a6a7-fixtures.py              # check + self-test (exit 1 on any problem)
    python3 docs/admin/tools/check-a6a7-fixtures.py --matrix     # also rewrite docs/admin/ADMIN_A6_A7_FIXTURE_MATRIX.md

Checks: every fixture passes a6a7_fixture_checks (schema + semantics); every operation has a 2xx fixture (publishCampaign:
its 422 MARKETING_DELIVERY_BLOCKED); index.json and ADMIN_A6_A7_FIXTURES.json equal the directory and pin the contract sha256.
Self-test: a set of deliberately malformed copies of real fixtures must each be REJECTED (proves the checker bites).
"""
import copy, hashlib, json, os, sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from a6a7_fixture_checks import Checker, check_fixtures, load_doc  # noqa: E402

ADMIN = os.path.join(HERE, '..')
DOC_PATH = os.path.join(ADMIN, 'ADMIN_A6_A7_OPENAPI.json')
DIR = os.path.join(ADMIN, 'fixtures', 'a6a7')
MATRIX = os.path.join(ADMIN, 'ADMIN_A6_A7_FIXTURE_MATRIX.md')


def load():
    out = {}
    for f in sorted(os.listdir(DIR)):
        if f.endswith('.json') and f != 'index.json':
            with open(os.path.join(DIR, f), encoding='utf-8') as fh:
                out[f[:-5]] = json.load(fh)
    return out


def mutations(fx):
    """(label, fixture name, mutate(fixture)) — every one must be rejected."""
    def m(name, fn):
        def apply(f):
            g = copy.deepcopy(f)
            fn(g)
            return g
        return name, apply
    first = lambda pred: next(n for n, f in fx.items() if pred(f))
    tb = first(lambda f: f['operationId'] == 'getTrialBalance' and f['status'] == 200 and f['response']['data']['accounts'])
    ab = first(lambda f: f['operationId'] == 'getAccountBalances' and f['variant'] == 'CONSISTENT')
    ob = first(lambda f: f['operationId'] == 'listObligations' and f['status'] == 200 and f['response']['data']['items'])
    dl = first(lambda f: f['operationId'] == 'getNotificationDelivery' and f['status'] == 200)
    ap = first(lambda f: f['operationId'] == 'requestNotificationSend' and f['status'] == 202)
    pub = first(lambda f: f['operationId'] == 'publishCampaign')
    cg = first(lambda f: f['operationId'] == 'getCampaign' and f['status'] == 200)
    pt = first(lambda f: f['operationId'] in ('updateNotificationRequest', 'updateCampaign') and f['status'] == 200)
    ch = first(lambda f: f['operationId'] == 'getNotificationChannels' and f['status'] == 200)
    st = first(lambda f: f['operationId'] == 'getNotificationSettings' and f['status'] == 200)
    er = first(lambda f: f['status'] == 403)
    other_email = 'DELIVERED' if dl and fx[dl]['response']['data']['channel'] == 'EMAIL' else 'ACCEPTED'

    def bump_total(f):
        t = f['response']['data']['totals']
        t['debitMinor'] = str(int(t['debitMinor']) + 1)
    return [
        (tb, *m('trial balance total ≠ Σ accounts', bump_total)),
        (tb, *m('trial balance balanced flag flipped', lambda f: f['response']['data']['totals'].__setitem__('balanced', not f['response']['data']['totals']['balanced']))),
        (ab, *m('available ≠ postedCash − reserved', lambda f: f['response']['data']['balances'][0].__setitem__('availableMinor', str(int(f['response']['data']['balances'][0]['availableMinor']) + 1)))),
        (ab, *m('money as a JSON number', lambda f: f['response']['data']['balances'][0].__setitem__('postedCashMinor', 1))),
        (ob, *m('Σ countsByDueState ≠ total', lambda f: f['response']['data'].__setitem__('total', f['response']['data']['total'] + 1))),
        (dl, *m('delivery status impossible for the channel', lambda f: f['response']['data'].update(status=other_email, statusLabel={'DELIVERED': 'Delivered to inbox', 'ACCEPTED': 'Accepted by mail server (not a delivery confirmation)'}[other_email]))),
        (dl, *m('delivery label not the label table', lambda f: f['response']['data'].__setitem__('statusLabel', 'Delivered'))),
        (ap, *m('approval details leak payload', lambda f: f['response']['data']['details'].__setitem__('templateId', 'x'))),
        (ap, *m('real step-up token in a header', lambda f: f['request']['headers'].__setitem__('X-SF-Step-Up', 'eyJhbGciOi.real.token'))),
        (ap, *m('2xx maker request without Idempotency-Key', lambda f: f['request']['headers'].pop('Idempotency-Key'))),
        (pub, *m('publish blocked by something other than D-37', lambda f: f['response']['error']['context'].__setitem__('blockers', ['CAMPAIGN_NOT_APPROVED']))),
        (cg, *m('campaign publish AVAILABLE', lambda f: f['response']['data']['availableActions']['publish'].update(state='AVAILABLE', blockers=[]))),
        (cg, *m('etag ≠ version', lambda f: f['response']['data'].__setitem__('etag', '"999"'))),
        (pt, *m('PATCH version ≠ If-Match + 1', lambda f: f['request']['headers'].__setitem__('If-Match', '"41"'))),
        (ch, *m('SMS claimed available', lambda f: next(c for c in f['response']['data']['channels'] if c['channel'] == 'SMS').__setitem__('status', 'ENABLED'))),
        (st, *m('settings default flag inconsistent', lambda f: f['response']['data'].__setitem__('isDefault', not f['response']['data']['isDefault']))),
        (er, *m('error code not allowed for the status', lambda f: f['response']['error'].__setitem__('code', 'NOT_FOUND'))),
        (er, *m('missing no-store', lambda f: f.__setitem__('cacheControl', 'private'))),
        (er, *m('undocumented response key', lambda f: f['response'].__setitem__('debug', True))),
    ]


def main(write_matrix):
    doc = load_doc(DOC_PATH)
    fx = load()
    problems = check_fixtures(doc, fx)
    ok2xx = {f['operationId'] for f in fx.values() if f['status'] < 300}
    for r in doc['x-starfetch-route-matrix']:
        if r['operationId'] != 'publishCampaign' and r['operationId'] not in ok2xx:
            problems.append(f'{r["operationId"]}: no 2xx fixture')
    if not any(f['operationId'] == 'publishCampaign' and f['status'] == 422 for f in fx.values()):
        problems.append('publishCampaign: no 422 fixture')
    sha = hashlib.sha256(open(DOC_PATH, 'rb').read().replace(b'\r\n', b'\n')).hexdigest()
    index = json.load(open(os.path.join(DIR, 'index.json'), encoding='utf-8'))
    combined = json.load(open(os.path.join(ADMIN, 'ADMIN_A6_A7_FIXTURES.json'), encoding='utf-8'))
    if set(index['fixtures']) != set(fx) or combined['fixtures'] != fx:
        problems.append('index.json / ADMIN_A6_A7_FIXTURES.json ≠ directory')
    if index['contractSha256'] != sha or combined['contractSha256'] != sha:
        problems.append('fixtures were captured against another contract (sha256 differs): regenerate')
    c = Checker(doc)
    survived = []
    muts = mutations(fx)
    for name, label, mutate in muts:
        if not c.check(name, mutate(fx[name])):
            survived.append(label)
    problems += [f'self-test: malformed fixture ACCEPTED: {s}' for s in survived]
    if write_matrix:
        rows = ['# A6 / A7 fixture matrix', '', f'Generated by `docs/admin/tools/check-a6a7-fixtures.py --matrix` from `fixtures/a6a7/` '
                f'(contract `{doc["info"]["version"]}`, sha256 `{sha}`). Every fixture was captured from a restricted-role sandbox e2e run '
                '(synthetic data), validated strictly against the contract and checked semantically.', '',
                '| Operation | operationId | Permission | Success | Documented statuses | Fixtures |', '|---|---|---|---|---|---|']
        for r in doc['x-starfetch-route-matrix']:
            docd = sorted(doc['paths'][r['path']][r['method'].lower()]['responses'])
            have = sorted(n for n, f in fx.items() if f['operationId'] == r['operationId'])
            rows.append(f'| `{r["method"]} {r["path"]}` | {r["operationId"]} | {r["permission"]} | {r["successStatus"]} | {", ".join(docd)} | '
                        + '<br>'.join(f'`{h}`' for h in have) + ' |')
        rows += ['', f'{len(fx)} fixtures for {len({f["operationId"] for f in fx.values()})} operations. '
                 'publishCampaign has no 2xx by design: D-37 (marketing consent standard) is unresolved, so publication is always 422 MARKETING_DELIVERY_BLOCKED.', '']
        with open(MATRIX, 'w', encoding='utf-8', newline='\n') as fh:
            fh.write('\n'.join(rows))
    if problems:
        print('\n'.join(problems))
        print(f'A6A7_FIXTURES_FAIL {len(problems)}')
        return 1
    print(f'A6A7_FIXTURES_OK {len(fx)} fixtures, {len(ok2xx | {"publishCampaign"})} operations, self-test {len(muts)}/{len(muts)} malformed fixtures rejected')
    return 0


if __name__ == '__main__':
    sys.exit(main('--matrix' in sys.argv))
