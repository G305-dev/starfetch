import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { opsCatalogue } from './ops-catalogue';

/**
 * A4/A5 operational closeout — the read-only governance verification script embeds the code catalogue. These checks fail
 * when the catalogue drifts (regenerate with `npx ts-node scripts/ops-catalogue-json.ts`) or when the script loses one of
 * its read-only / redaction guarantees. Runtime behaviour is exercised by $W2/scripts/ps-verify-harness.sh (pwsh + PG).
 */
const SCRIPT = join(__dirname, '../../../../scripts/ops/Verify-StarfetchGovernanceReadOnly.ps1');

describe('ops read-only governance verification script', () => {
  // Git may check out PowerShell scripts with CRLF on Windows. Keep every assertion, normalizing only line endings.
  const src = readFileSync(SCRIPT, 'utf8').replace(/\r\n/g, '\n');
  const sql = (src.match(/@"\n[\s\S]*?\n"@/g) ?? []).join('\n');

  it('OPS-PS-01 embeds exactly the current code catalogue', () => {
    const m = /# BEGIN-CATALOGUE-JSON[^\n]*\n\$CatalogueJson = @'\n([\s\S]*?)\n'@\n# END-CATALOGUE-JSON/.exec(src);
    expect(m).not.toBeNull();
    expect(JSON.parse(m![1])).toEqual(JSON.parse(JSON.stringify(opsCatalogue())));
  });

  it('OPS-PS-02 the catalogue reflects the governance rules the report relies on', () => {
    const c = opsCatalogue();
    expect(c.roleKeys).toHaveLength(7);
    expect(c.superAdminBaselineV1).toHaveLength(36);
    expect(c.superAdminBaselineV1).not.toContain('finance.read');
    expect(c.grantable).toContain('finance.read');
    expect(c.governance.find((g) => g.action === 'ROLE_DEFINITION_CHANGE')).toEqual({ action: 'ROLE_DEFINITION_CHANGE', maker: 'staff.role.assign.request', checker: 'staff.permissions.approve' });
    expect(c.moneyActions.filter((a) => c.threePersonActions.includes(a.action as never)).map((a) => a.action).sort()).toEqual([...c.threePersonActions].sort());
    expect(c.nonGrantable).toEqual(['approvals.approve', 'approvals.reject']);
  });

  it('OPS-PS-03 read-only session, READ ONLY transaction, preflight abort; no write / DDL / role switch in any SQL text', () => {
    expect(src).toContain('default_transaction_read_only=on');
    expect(src).toContain('BEGIN TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY;');
    expect(src).toContain("if ($pre.transactionReadOnly -ne 'on' -or $pre.defaultTransactionReadOnly -ne 'on') { Fail 3");
    expect((sql.match(/\bSELECT\b/g) ?? []).length).toBeGreaterThanOrEqual(5);
    expect(sql).not.toMatch(/\b(INSERT\s+INTO|UPDATE\s+\w+\s+SET|DELETE\s+FROM|TRUNCATE|CREATE\s|ALTER\s|DROP\s|GRANT\s|REVOKE\s|COPY\s|SET\s+ROLE|SET\s+SESSION|pg_terminate|pg_cancel|nextval|setval|lo_)/i);
  });

  it('OPS-PS-04 never selects secrets or personal data; the URL never reaches a command line; ASCII only', () => {
    for (const col of ['passwordHash', 'secret', 'tokenHash', '"email"', 'displayName', '"reason"', 'idempotency', '"ip', 'userAgent']) expect(sql).not.toContain(col);
    expect(src).toContain("$psi.Arguments = '-X -q -A -t -v ON_ERROR_STOP=1 -f \"' + $tmp + '\"'");
    expect(src).not.toMatch(/\$psi\.Arguments[^\n]*(url|PGPASSWORD|\$pw)/i);
    expect(src).toContain("Fail 5 ('Redaction self-check failed");
    expect([...src].every((ch) => ch.charCodeAt(0) < 128)).toBe(true);
  });
  it('OPS-PS-05 MFA fails closed and locked accounts are separated from operational eligibility (1.1.0)', () => {
    expect(src).toContain("$ScriptVersion = 'ops-governance-readonly/1.1.0'");
    // unknown MFA (not readable) is never eligible: only a positively visible active factor counts
    expect(src).toContain("$policyEligible = ($st -eq 'ACTIVE') -and (-not $s.recoveryReview) -and ($mfa -eq $true)");
    expect(src).not.toContain('($mfa -ne $false)');
    expect(src).toContain('$operational = $policyEligible -and (-not $locked)');
    expect(src).toContain("if ($operational) { $eligible += ");
    // no complete conclusion without MFA visibility; absence findings are not drawn from an unknown
    expect(src).toContain("conclusionsComplete = (($mode -eq 'FULL') -and $canMfa)");
    expect(src).toContain("Finding 'STAFF-MFA-NOT-VISIBLE' 'BLOCKER'");
    for (const f of ['GOV-FEWER-THAN-TWO-SUPER-ADMINS', 'GOV-NO-INDEPENDENT-NON-SA-CHECKER', 'MONEY-THREE-PEOPLE-NOT-AVAILABLE']) {
      const line = src.split('\n').find((l) => l.includes(`Finding '${f}'`)) ?? '';
      expect(line).toContain('$canMfa -and');
    }
    for (const k of ['policyEligibleActors', 'lockedPolicyEligibleActors', 'operationallyEligibleActors', 'mfaUnknown', 'mfaVisible']) expect(src).toContain(`${k} = `);
  });
});
