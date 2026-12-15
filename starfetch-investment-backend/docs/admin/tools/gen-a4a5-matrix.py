#!/usr/bin/env python3
"""Renders docs/admin/ADMIN_A4_A5_ACTION_MATRIX.md (action / permission / approval / step-up / state matrix) from the generated
contract docs/admin/ADMIN_A4_A5_OPENAPI.json — the matrix can never drift from the contract.

    python3 docs/admin/tools/gen-a4a5-matrix.py docs/admin/ADMIN_A4_A5_OPENAPI.json docs/admin/ADMIN_A4_A5_ACTION_MATRIX.md
"""
import json, sys

doc = json.load(open(sys.argv[1], encoding='utf-8'))
out = []
w = out.append
w('# Admin A4 + A5 — action, permission, approval, step-up and state matrix')
w('')
w(f'GENERATED from `ADMIN_A4_A5_OPENAPI.json` ({doc["info"]["version"]}) by `docs/admin/tools/gen-a4a5-matrix.py`. Do not edit by hand.')
w('')
w('Every action is a maker REQUEST (202, PENDING) decided only in the A2 Approval Center. The engine enforces maker ≠ checker and')
w('re-checks maker authority, target version and every blocker at approval; `Independent of` lists the earlier actors the checker must')
w('ALSO differ from (403 INDEPENDENT_ACTOR_REQUIRED, request stays PENDING). Proposed keys are not in any role baseline and block')
w('production use (PERMISSION_NOT_APPROVED) until POL-09 is approved.')
w('')
w('## 1. Actions')
w('')
w('| Action | Route | Target type | Maker permission | Checker permission | Independent of (maker + checker of) | Feature(s) | Policies | Effect on approval |')
w('|---|---|---|---|---|---|---|---|---|')
for a in doc['x-starfetch-action-matrix']:
    prop = set(a['proposedPermissions'])
    mk = f'`{a["makerPermission"]}`' + (' (PROPOSED)' if a['makerPermission'] in prop else '')
    ck = f'`{a["checkerPermission"]}`' + (' (PROPOSED)' if a['checkerPermission'] in prop else '')
    ind = ', '.join(a['independentOf']) or '—'
    if 'STATEMENT_IMPORT' in a['independentOf']:
        ind = 'STATEMENT_IMPORT (the importer)'
    w(f'| `{a["action"]}` | `{a["route"]}` | `{a["targetType"]}` | {mk} | {ck} | {ind} | {", ".join(a["feature"])} | {", ".join(a["policies"]) or "—"} | {a["effect"]} |')
w('')
w('## 1a. Distinct people per money flow (0.5.0, DEC-2 #6 design direction — POL-27 PRINCIPLE_APPROVED, not a staffing confirmation)')
w('')
w('| Action | Distinct people | Independent verification | Verifier permission | Rule |')
w('|---|---|---|---|---|')
for a in doc['x-starfetch-action-matrix']:
    iv = a.get('independentVerification') or {}
    req = 'REQUIRED: `POST /money-flow-verifications`' if iv.get('required') else '—'
    w(f'| `{a["action"]}` | {a.get("distinctPeople", "—")} | {req} | {("`" + iv["permission"] + "` (PROPOSED)") if iv.get("permission") else "—"} | {iv.get("rule", "maker ≠ checker (A2 engine)")} |')
w('')
w('Three-person flows: the A2 approval stays PENDING and APPROVE returns 403 `INDEPENDENT_ACTOR_REQUIRED` with `context.blockers: ["INDEPENDENT_VERIFICATION_REQUIRED"]` until an insert-only verification')
w('record exists for the current request version and payload hash. Verification step-up: `finance.money-flow.verify` / `admin_approval_request` /')
w('request id / request version / SHA-256 of the verification body. No role-name shortcut, no SUPER_ADMIN grant, no self-verification; the')
w('database rejects a verifier equal to the maker and an approver equal to the maker or the verifier.')
w('')
w('## 2. Step-up bindings')
w('')
w('| Step | operation | targetType | targetId | targetVersion | payloadHash |')
w('|---|---|---|---|---|---|')
w('| Maker request | `governance.request.<ACTION>` | action target type | resource id (path); currency code for `ledger_currency` | resource version = If-Match | SHA-256 of the exact request body bytes |')
w('| Approve / reject (A2, unchanged) | `governance.approve` / `governance.reject` | `admin_approval_request` | approval request id | request version = If-Match | SHA-256 of the decision body bytes |')
w('')
w('Grants are single-use, expire, and are bound to the session; a different operation, target, version or body digest is rejected (403 STEP_UP_INVALID).')
w('')
w('## 3. Direct (non-approval) operations')
w('')
w('| Operation | Permission | Step-up | Effect |')
w('|---|---|---|---|')
for p, ops in doc['paths'].items():
    for m, o in ops.items():
        if m != 'get' and 'x-starfetch-approval-actions' not in o:
            w(f'| `{m.upper()} {p}` | `{o["x-starfetch-permission"]}` | none | {o["summary"]} |')
w('')
w('Reads: every GET requires its read permission (`products.read`, `investments.read`, `maturities.read`, `transactions.read`, `finance.read`).')
w('')
w('## 4. State machine')
w('')
w('| Subject | Via | From | To | Note |')
w('|---|---|---|---|---|')
for t in doc['x-starfetch-state-machine']:
    w(f'| {t["subject"]} | `{t["via"]}` | {", ".join(t["from"]) or "(new)"} | {t["to"]} | {t["note"]} |')
w('')
w('Rejection, cancellation, expiry and STALE closure of a request change NOTHING on the subject (no REJECTED / CANCELLED subject status; the request carries it).')
w('')
w('## 5. Pending policy register')
w('')
w('| Id | Status | Owner | Decision needed |')
w('|---|---|---|---|')
for p in doc['x-starfetch-policy-register']:
    w(f'| {p["id"]} | {p["status"]} | {p["owner"]} | {p["title"]} |')
w('')
open(sys.argv[2], 'w', encoding='utf-8', newline='\n').write('\n'.join(out))
print('matrix rows', len(doc['x-starfetch-action-matrix']), 'transitions', len(doc['x-starfetch-state-machine']))
