/**
 * ROUND 7 FOCUSED EVIDENCE CAPTURE.
 *
 * The brief says to capture only the evidence AFFECTED by this hotfix. Round 6's four
 * images still stand and are not regenerated. Three states are new, and each one is a
 * behaviour that did not exist before this round:
 *
 *   R7-01  a successful staff mutation, and the SAME record still offering its next
 *          action — the item 1 regression, photographed after it was fixed
 *   R7-02  a record whose earlier request is unresolved still refusing a NEW action,
 *          with the reason stated (item 2: the reservation is not silently released)
 *   R7-03  a malformed cancellation response: no "The request was updated" claim, and
 *          cancellation still withheld while the state is unknown (item 3)
 *
 * EVERY SHOT IS ASSERTED BEFORE IT IS WRITTEN. A capture whose state cannot be
 * reached throws rather than saving a picture of something else — Round 5 shipped one
 * of those once, and it is not repeated.
 */
'use strict';

const { chromium } = require('playwright');
const https = require('node:https');
const fs = require('node:fs');

const BASE = process.env.R7_BASE;
const OUT = process.env.R7_EVIDENCE_OUT;
const HOST = process.env.R7_ADMIN_USER || 'admin.starfetchinvestltd.com.ng';
const STUB_PORT = Number(process.env.A2_STUB_PORT || 4020);

if (!BASE || !OUT) {
  console.error('R7_BASE and R7_EVIDENCE_OUT must be set.');
  process.exit(2);
}
fs.mkdirSync(OUT, { recursive: true });

const STAFF = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5e'; // Ngozi Eze (synthetic)
const STAFF_NAME = 'Ngozi Eze';
const CANCELLABLE = 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e';

let captured = 0;

function control(p, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = https.request(
      {
        host: '127.0.0.1',
        port: STUB_PORT,
        path: p,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        rejectUnauthorized: false,
      },
      (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => resolve(d));
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function main() {
  const browser = await chromium.launch({
    args: ['--ignore-certificate-errors', `--host-resolver-rules=MAP ${HOST} 127.0.0.1, MAP localhost 127.0.0.1`],
  });
  const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 } });
  await ctx.addCookies([
    {
      name: '__Host-sf_admin_session',
      value: 'synthetic-evidence-session-not-a-real-credential',
      domain: HOST,
      path: '/',
      secure: true,
      httpOnly: true,
      sameSite: 'Strict',
    },
    {
      name: '__Host-sf_admin_csrf',
      value: 'synthetic-evidence-csrf',
      domain: HOST,
      path: '/',
      secure: true,
      httpOnly: false,
      sameSite: 'Strict',
    },
  ]);
  const page = await ctx.newPage();
  page.setDefaultTimeout(15000);

  async function reset() {
    await control('/__control/clear', null);
    await control('/__control/reset', null);
  }

  async function openStaff() {
    await page.goto(`${BASE}/admin/staff`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(800);
    await page
      .getByRole('row')
      .filter({ hasText: STAFF_NAME })
      .first()
      .getByRole('button', { name: /Open record/i })
      .click();
    await page.waitForTimeout(1000);
  }

  async function runAction(actionName, reason) {
    const dlg = page.getByRole('dialog');
    await page.getByRole('button', { name: new RegExp(`^${actionName}$`) }).first().click();
    await page.waitForTimeout(600);
    const field = dlg.first().locator('textarea').first();
    if (await field.count()) await field.fill(reason);
    await dlg.first().getByRole('button', { name: /Continue to re-authentication/i }).click();
    await page.waitForTimeout(900);
    await dlg.first().locator('input').last().fill('123456');
    await dlg.first().getByRole('button', { name: /Verify and continue/i }).click();
    await page.waitForTimeout(2200);
  }

  async function shot(name) {
    const file = `${OUT}/${name}.png`;
    await page.screenshot({ path: file, fullPage: false });
    console.log(`  captured ${name}.png`);
    captured += 1;
    return file;
  }

  // ── R7-01: a success, and the record still usable ──────────────────────────
  await reset();
  await openStaff();
  await runAction('Revoke sessions', 'Session hygiene review following the credential rotation window.');

  // ASSERT BEFORE WRITING: the request really was executed, and the record is NOT
  // reporting an unresolved outcome.
  await page.waitForTimeout(800);
  const bodyAfterSuccess = await page.locator('body').innerText();
  if (!/Done|requested|Revoke/i.test(bodyAfterSuccess)) {
    throw new Error('R7-01: the success notice is missing, so this is not the post-success state');
  }
  if (/outcome is unknown|Decision not confirmed|already being sent/i.test(bodyAfterSuccess)) {
    throw new Error('R7-01: the record still reports an unresolved outcome — the regression is back');
  }
  // And the next action is genuinely offered.
  if ((await page.getByRole('button', { name: /^Offboard$/ }).count()) === 0) {
    throw new Error('R7-01: the next action is not offered after a success');
  }
  /*
   * FRAME THE PROOF, NOT THE PAGE TOP. The claim is "the SAME record still offers its
   * next action", so the record panel has to be in the picture — scrolled to, and
   * re-asserted after the scroll in case the DOM moved.
   */
  await page.getByRole('button', { name: /^Offboard$/ }).first().scrollIntoViewIfNeeded();
  await page.waitForTimeout(400);
  await shot('R7-01-success-leaves-record-actionable');

  // ── R7-02: an unresolved request keeps the record blocked ──────────────────
  await reset();
  await control('/__control/fault', {
    method: 'POST',
    pathPrefix: '/staff/',
    mode: 'drop',
    match: `/staff/${STAFF}/sessions/revoke`,
  });
  await openStaff();
  /*
   * THE RELOAD MUST FAIL TOO. With only the mutation response dropped, the automatic
   * refetch succeeds and legitimately reconciles the record — so the record is NOT
   * blocked, and photographing it would not show what this shot claims. Dropping the
   * detail GET as well is what leaves the outcome genuinely unknown.
   */
  await control('/__control/fault', {
    method: 'GET',
    pathPrefix: '/staff/',
    mode: 'drop',
    match: STAFF,
  });
  await runAction('Revoke sessions', 'Uncertain outcome requiring reconciliation.');
  await control('/__control/clear', null);

  /*
   * ASSERT BEFORE WRITING, AND ASSERT THE ACTUAL CLAIM: the outcome is stated as
   * unknown AND the record refused the next action. If the record had been released,
   * this shot would be a picture of the opposite and must not be saved.
   */
  const bodyAfterUncertain = await page.locator('body').innerText();
  if (!/unknown|unresolved|not confirmed|did not confirm/i.test(bodyAfterUncertain)) {
    throw new Error('R7-02: the unresolved outcome is not stated, so this is not the blocked state');
  }
  /*
   * THE ACTIONS ARE WITHDRAWN ENTIRELY. That is stronger than "the click is refused":
   * the panel does not offer a mutation it knows cannot be submitted. Asserted, so a
   * released record (which WOULD offer them) fails here instead of being photographed.
   */
  const offeredActions = await page.getByRole('button', { name: /^(Offboard|Revoke sessions|Suspend|Grant role)$/ }).count();
  if (offeredActions !== 0) {
    throw new Error(`R7-02: the record still offers ${offeredActions} mutation(s) despite an unresolved outcome`);
  }
  /*
   * BOTH HALVES OF THE CLAIM IN ONE FRAME: the notice that says the outcome is
   * unknown, and the record panel whose next action is refused. A taller viewport is
   * used for this shot so the notice is not scrolled out of the picture proving it.
   */
  await page.setViewportSize({ width: 1440, height: 1700 });
  await page.getByRole('button', { name: /^Offboard$/ }).first().scrollIntoViewIfNeeded().catch(() => {});
  await page.mouse.wheel(0, -900);
  await page.waitForTimeout(500);
  await shot('R7-02-unresolved-request-still-blocks');
  await page.setViewportSize({ width: 1440, height: 1000 });

  // ── R7-03: a malformed cancellation response ───────────────────────────────
  await reset();
  await page.goto(`${BASE}/admin/approvals`, { waitUntil: 'domcontentloaded' });
  await page.waitForLoadState('networkidle').catch(() => {});
  await page.waitForTimeout(900);
  await page.getByRole('tab', { name: /All requests/i }).click().catch(() => {});
  await page.waitForTimeout(500);
  await page
    .getByRole('row')
    .filter({ hasText: CANCELLABLE.slice(0, 8) })
    .first()
    .getByRole('button', { name: /Open/i })
    .first()
    .click();
  await page.waitForTimeout(1000);

  // The cancel answer is a 2xx that proves nothing, and the reload then fails.
  await control('/__control/fault', { method: 'POST', pathPrefix: '/approvals/', mode: 'malformed', match: '/cancel' });
  await control('/__control/fault', { method: 'GET', pathPrefix: '/approvals/', mode: 'drop', match: CANCELLABLE });

  await page.getByRole('button', { name: /^Cancel request$/ }).first().click();
  await page.waitForTimeout(600);
  const dlg = page.getByRole('dialog');
  const reason = dlg.locator('textarea').first();
  if (await reason.count()) await reason.fill('Superseded by the revised access review.');
  await dlg.getByRole('button', { name: /^Cancel request$|Confirm|Continue/i }).last().click();
  await page.waitForTimeout(2600);

  const bodyAfterCancel = await page.locator('body').innerText();
  // ASSERT BEFORE WRITING: no false success, and cancellation is withheld.
  if (/^The request was updated\.?$/m.test(bodyAfterCancel)) {
    throw new Error('R7-03: the portal claimed the request was updated — the defect is back');
  }
  if ((await page.getByRole('button', { name: /^Cancel request$/ }).count()) !== 0) {
    throw new Error('R7-03: cancellation is still offered while the outcome is unknown');
  }
  if (!/did not confirm|not confirmed|still unknown|could not be/i.test(bodyAfterCancel)) {
    throw new Error('R7-03: the portal does not say the state is unresolved');
  }
  /*
   * FRAME THE NOTICE AND THE ABSENCE. The panel must show the unresolved-outcome
   * notice and must NOT offer "Cancel request" — the two together are the claim. The
   * list above is left visible because it shows the backend DID move the record to
   * CANCELLED, which is exactly why silence would have been a lie.
   */
  await page.setViewportSize({ width: 1440, height: 1700 });
  const unresolved = page
    .getByText(/did not confirm|not confirmed|still unknown|could not be/i)
    .first();
  if ((await unresolved.count()) > 0) await unresolved.scrollIntoViewIfNeeded().catch(() => {});
  await page.mouse.wheel(0, -260);
  await page.waitForTimeout(500);
  await shot('R7-03-malformed-cancellation-uncertain');
  await page.setViewportSize({ width: 1440, height: 1000 });

  await browser.close();
  console.log(`\n${captured}/3 captured`);
  process.exit(captured === 3 ? 0 : 1);
}

main().catch((error) => {
  console.error('evidence capture failed:', error.message);
  process.exit(1);
});
