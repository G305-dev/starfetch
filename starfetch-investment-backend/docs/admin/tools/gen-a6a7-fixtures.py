#!/usr/bin/env python3
"""Builds the A6/A7 fixtures from CAPTURED restricted-role e2e exchanges (synthetic sandbox data only).

The e2e suites (test/admin-a7-notifications.e2e-spec.ts, test/admin-a4a5-products-ledger.e2e-spec.ts A6-*) validate every
A6 / A7 / investor-inbox response strictly against ADMIN_A6_A7_OPENAPI.json; with A67_FIXTURE_CAPTURE_DIR set they also
append each validated exchange as one JSON line (token values are never written). This tool selects one exchange per
(operation, status, error code, variant), runs the semantic checker on the selection (refusing to write anything that
fails) and writes:
    docs/admin/fixtures/a6a7/<operationId>.<status>[.<variant>].json   + index.json
    docs/admin/ADMIN_A6_A7_FIXTURES.json                                (the same fixtures in one file)

    python3 docs/admin/tools/gen-a6a7-fixtures.py <capture-dir> [<capture-dir> ...]
Captured values are kept as returned (ids, hashes, timestamps of the synthetic test clock) so every hash and binding
stays internally consistent.
"""
import hashlib, json, os, re, sys

sys.dont_write_bytecode = True
HERE = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, HERE)
from a6a7_fixture_checks import check_fixtures, load_doc  # noqa: E402

ADMIN = os.path.join(HERE, '..')
DOC_PATH = os.path.join(ADMIN, 'ADMIN_A6_A7_OPENAPI.json')
OUT_DIR = os.path.join(ADMIN, 'fixtures', 'a6a7')
COMBINED = os.path.join(ADMIN, 'ADMIN_A6_A7_FIXTURES.json')
MAX_VARIANTS = 6
doc = load_doc(DOC_PATH)
OPID = {f'{m.upper()} {p}': o['operationId'] for p, ms in doc['paths'].items() for m, o in ms.items()}


def variant(op_id, status, resp):
    """A short variant label for the shapes worth showing separately (state-dependent views)."""
    if status >= 300:
        err = resp.get('error', {})
        code = err.get('code', 'ERROR')
        blockers = (err.get('context') or {}).get('blockers') or []
        return code + (('-' + blockers[0]) if blockers else '')
    d = resp.get('data')
    if not isinstance(d, dict):
        return None
    if op_id in ('getNotificationRequest', 'getCampaign', 'cancelNotificationRequest', 'cancelCampaign'):
        hold = (d.get('dispatch') or {}).get('hold')
        return d.get('status') + ('-HOLD' if hold else '')
    if op_id in ('getNotificationDelivery',):
        return f"{d.get('channel')}-{d.get('status')}"
    if op_id == 'getTrialBalance':
        return d.get('mode')
    if op_id == 'getAccountBalances':
        return '-'.join(sorted({b['status'] for b in d.get('balances', [])})) or 'EMPTY'
    if op_id == 'getNotificationTemplate':
        return 'SYSTEM' if d.get('system') else ('WITH-DRAFT' if any(v['status'] == 'DRAFT' for v in d.get('versions', [])) else 'ACTIVE')
    if op_id == 'getNotificationChannels':
        email = next((c for c in d.get('channels', []) if c['channel'] == 'EMAIL'), {})
        return 'EMAIL-' + email.get('status', '?')
    if 'items' in d:
        return 'EMPTY' if not d['items'] else None
    return None


def main(dirs):
    lines = []
    for d in dirs:
        files = sorted((os.path.join(d, f) for f in os.listdir(d) if f.endswith('.jsonl')), key=lambda f: (os.path.getmtime(f), f))
        for f in files:
            with open(f, encoding='utf-8') as fh:
                lines.extend(json.loads(x) for x in fh if x.strip())
    chosen, per_op = {}, {}
    for x in lines:
        op_id = OPID[x['operation']]
        v = variant(op_id, x['status'], x['response'])
        key = (op_id, x['status'], v)
        if key in chosen:
            continue
        if per_op.get(op_id, 0) >= MAX_VARIANTS and x['status'] < 300 and any(k[0] == op_id and k[1] == x['status'] for k in chosen):
            continue
        per_op[op_id] = per_op.get(op_id, 0) + 1
        chosen[key] = x
    fixtures = {}
    for (op_id, status, v), x in sorted(chosen.items(), key=lambda kv: (kv[0][0], kv[0][1], kv[0][2] or '')):
        same = [k for k in chosen if k[0] == op_id and k[1] == status]
        name = f'{op_id}.{status}' + (f'.{re.sub(r"[^A-Za-z0-9-]+", "-", v)}' if v and len(same) > 1 else '')
        fixtures[name] = {
            'operation': x['operation'], 'operationId': op_id, 'status': status, 'variant': v,
            'description': (f'{status} ' + ('success' if status < 300 else x['response']['error']['code']) + (f' — {v}' if v and status < 300 else '')),
            'request': {'path': x['path'], 'headers': dict(sorted(x['request']['headers'].items())), 'body': x['request']['body']},
            'response': x['response'], 'cacheControl': x['cacheControl'],
            'source': 'captured from a restricted-role sandbox e2e run (synthetic data); validated strictly against the contract'}
    problems = check_fixtures(doc, fixtures)
    if problems:
        print('\n'.join(problems))
        raise SystemExit(f'REFUSED: {len(problems)} problem(s); nothing written')
    os.makedirs(OUT_DIR, exist_ok=True)
    for f in os.listdir(OUT_DIR):
        if f.endswith('.json'):
            os.remove(os.path.join(OUT_DIR, f))
    for name, fx in fixtures.items():
        with open(os.path.join(OUT_DIR, name + '.json'), 'w', encoding='utf-8', newline='\n') as fh:
            json.dump(fx, fh, indent=1, ensure_ascii=False)
            fh.write('\n')
    index = {'contract': 'ADMIN_A6_A7_OPENAPI.json', 'contractVersion': doc['info']['version'],
             'contractSha256': hashlib.sha256(open(DOC_PATH, 'rb').read().replace(b'\r\n', b'\n')).hexdigest(),
             'fixtures': {n: {'operation': f['operation'], 'status': f['status'], 'description': f['description']} for n, f in fixtures.items()}}
    with open(os.path.join(OUT_DIR, 'index.json'), 'w', encoding='utf-8', newline='\n') as fh:
        json.dump(index, fh, indent=1, ensure_ascii=False)
        fh.write('\n')
    with open(COMBINED, 'w', encoding='utf-8', newline='\n') as fh:
        json.dump({**{k: v for k, v in index.items() if k != 'fixtures'}, 'generatedBy': 'docs/admin/tools/gen-a6a7-fixtures.py',
                   'provenance': 'Captured from restricted-role sandbox e2e runs (synthetic staff, investors, ledger data). Not production data. '
                                 'Token values are placeholders. Each fixture validated strictly against the contract and checked semantically.',
                   'fixtures': fixtures}, fh, indent=1, ensure_ascii=False)
        fh.write('\n')
    ops = {f['operationId'] for f in fixtures.values()}
    print(f'{len(fixtures)} fixtures for {len(ops)} operations; 0 problems')


if __name__ == '__main__':
    main(sys.argv[1:])
