#!/usr/bin/env python3
"""(Re)writes scripts/ops/A4A5_OPS_PINS.json — the content-identity profile of scripts/a6a7/a6a7-local.ps1 -Pins for the
cumulative change set main 5f8b0b11 + PR #93 (A6/A7 final + COMPAT FL28) + the A4/A5 operational closeout:

  expectedTree       git tree of the whole working tree (HEAD + every change, gitignored excluded, this pins file removed),
                     computed in a throw-away index exactly like a6a7-local.ps1 does — so the runner accepts the change set
                     uncommitted on the reviewed base, committed on a branch, or merged, as long as the CONTENT is identical
  changedFiles/files every path that differs from baseCommit with its CRLF-normalised SHA-256 (diagnostics + lint scope)
  expectedMigrations / migrationSha256   30 migrations; m29 (A7, frozen) and m30 (WHT remittance) pinned

Run last, after the change set is final:  python3 starfetch-investment-backend/docs/admin/tools/gen-a4a5-ops-pins.py
"""
import hashlib, json, os, subprocess, tempfile
BASE = '5f8b0b112a91b180b4b63f0f2377cfcb026909c4'
PINS = 'starfetch-investment-backend/scripts/ops/A4A5_OPS_PINS.json'
MIG = {'20261218090000_admin_a7_notifications': None, '20261219090000_admin_a4a5_wht_remittance': None}
here = os.path.dirname(os.path.abspath(__file__))
repo = subprocess.check_output(['git', '-C', here, 'rev-parse', '--show-toplevel'], text=True).strip()
git = lambda *a, env=None: subprocess.check_output(['git', '-C', repo, '-c', 'core.quotepath=off', *a], text=True, env=env)
sha = lambda p: hashlib.sha256(open(os.path.join(repo, p), 'rb').read().replace(b'\r\n', b'\n')).hexdigest()
with tempfile.TemporaryDirectory() as td:
    env = {**os.environ, 'GIT_INDEX_FILE': os.path.join(td, 'index')}
    git('read-tree', 'HEAD', env=env)
    git('-c', 'core.autocrlf=input', '-c', 'core.safecrlf=false', 'add', '-A', '--', '.', env=env)
    git('update-index', '--force-remove', '--', PINS, env=env)
    tree = git('write-tree', env=env).strip()
    changed = sorted(p for p in git('diff', '--cached', '--name-only', BASE, env=env).split('\n') if p)
files = {p: sha(p) for p in changed if os.path.exists(os.path.join(repo, p))}
deleted = [p for p in changed if not os.path.exists(os.path.join(repo, p))]
mig = {m: sha(f'starfetch-investment-backend/prisma/migrations/{m}/migration.sql') for m in MIG}
CONTRACT = {'version': '0.7.0-a4a5-ops',
            'stage': 'CONTRACT 0.7.0-a4a5-ops — IMPLEMENTED AND TESTED IN THE SANDBOX, NOT DEPLOYED; OWNER APPROVALS PENDING'}
doc = {'baseCommit': BASE, 'expectedTree': tree, 'expectedMigrations': 30, 'migrationSha256': mig, 'a4a5Contract': CONTRACT,
       'note': 'Content-identity profile for a6a7-local.ps1 -Pins. expectedTree = git write-tree of the working tree with this '
               'file removed (throw-away index). changedFiles = paths that differ from baseCommit (A6/A7 final + COMPAT FL28 + A4/A5 '
               'operational closeout); files = CRLF-normalised SHA-256 of each existing path; deletedFiles must be absent.',
       'changedFiles': [p for p in changed if p not in deleted], 'deletedFiles': deleted, 'files': files}
with open(os.path.join(repo, PINS), 'w', encoding='utf-8', newline='\n') as f:
    json.dump(doc, f, indent=1); f.write('\n')
print(f'A4A5_OPS_PINS written: tree {tree[:12]}, {len(files)} SHA-256 pins, {len(deleted)} deleted, migrations ' + ', '.join(f'{k[:14]}={v[:12]}' for k, v in mig.items()))
