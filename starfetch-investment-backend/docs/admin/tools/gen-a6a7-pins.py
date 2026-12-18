#!/usr/bin/env python3
"""(Re)writes scripts/a6a7/A6A7_PINS.json: the exact A6/A7 change set against the base commit and the SHA-256 of every
changed file (CRLF normalised to LF, so a Windows checkout with autocrlf matches). Run from anywhere inside the repo
after the change set is final:  python3 starfetch-investment-backend/docs/admin/tools/gen-a6a7-pins.py"""
import hashlib, json, os, subprocess
BASE = 'df5dd82e16f0e7141da0cb8b1783146dd8d68a99'
M29 = 'starfetch-investment-backend/prisma/migrations/20261218090000_admin_a7_notifications/migration.sql'
PINS = 'starfetch-investment-backend/scripts/a6a7/A6A7_PINS.json'
here = os.path.dirname(os.path.abspath(__file__))
repo = subprocess.check_output(['git', '-C', here, 'rev-parse', '--show-toplevel'], text=True).strip()
git = lambda *a: subprocess.check_output(['git', '-C', repo, '-c', 'core.quotepath=off', *a], text=True).split('\n')
changed = sorted({p for p in git('diff', '--name-only', BASE) + git('ls-files', '--others', '--exclude-standard') if p} | {PINS})
sha = lambda p: hashlib.sha256(open(os.path.join(repo, p), 'rb').read().replace(b'\r\n', b'\n')).hexdigest()
files = {p: sha(p) for p in changed if p != PINS and os.path.exists(os.path.join(repo, p))}
deleted = [p for p in changed if p != PINS and not os.path.exists(os.path.join(repo, p))]
assert not deleted, f'deleted files are not expected in the A6/A7 change set: {deleted}'
doc = {'baseCommit': BASE, 'm29Sha256': sha(M29), 'note': 'changedFiles = exact set of paths that differ from baseCommit '
       '(tracked diff + untracked, gitignored excluded); files = CRLF-normalised SHA-256 of each (this pins file excluded).',
       'changedFiles': changed, 'files': files}
with open(os.path.join(repo, PINS), 'w', encoding='utf-8', newline='\n') as f:
    json.dump(doc, f, indent=1); f.write('\n')
print(f'A6A7_PINS written: {len(changed)} changed paths, {len(files)} SHA-256 pins, m29 {doc["m29Sha256"][:12]}')
