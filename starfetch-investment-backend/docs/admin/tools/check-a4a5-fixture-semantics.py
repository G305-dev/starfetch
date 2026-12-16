#!/usr/bin/env python3
"""Runs the semantic fixture rules (a4a5_fixture_semantics.py) on a WRITTEN fixture directory.

    python3 docs/admin/tools/check-a4a5-fixture-semantics.py docs/admin/fixtures/a4a5
Exit 0 = no problem; exit 1 = problems listed (one per line).
"""
import json, os, sys

sys.dont_write_bytecode = True
sys.path.insert(0, os.path.dirname(os.path.abspath(__file__)))
from a4a5_fixture_semantics import semantic_problems  # noqa: E402

d = sys.argv[1]
FX = []
for fn in sorted(os.listdir(d)):
    if not fn.endswith('.json') or fn == 'index.json':
        continue
    f = json.load(open(os.path.join(d, fn), encoding='utf-8'))
    m, p = f['operation'].split(' ', 1)
    FX.append({'name': fn[:-5], 'method': m.lower(), 'path': p, 'status': f['status'], 'request': f['request'], 'response': f['response']})
probs = semantic_problems(FX)
print('\n'.join(probs))
print(f'{len(FX)} fixtures, {len(probs)} semantic problem(s)')
sys.exit(1 if probs else 0)
