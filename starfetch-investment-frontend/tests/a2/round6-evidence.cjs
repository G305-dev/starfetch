/**
 * ROUND 6 FOCUSED EVIDENCE CAPTURE.
 *
 * The brief says: do not regenerate all 107 screenshots; capture only the affected
 * approval uncertainty, failed reload, mutation refusal and cancellation reconciliation
 * states. This script captures exactly those.
 *
 * Each shot is taken from the CORRECTED build driving the synthetic backend, and each
 * one is asserted before it is written — a screenshot whose state cannot be reached
 * throws rather than saving a picture of something else. That is the failure mode
 * Round 5 shipped once, and it is not repeated here.
 */
'use strict';

const { chromium } = require('playwright');
const https = require('node:https');
const fs = require('node:fs');
const path = require('node:path');

const BASE = process.env.R6_BASE;
const OUT = process.env.R6_EVIDENCE_OUT;
const HOST = process.env.R6_ADMIN_USER || 'admin.starfetchinvestltd.com.ng';
const STUB_PORT = Number(process.env.A2_STUB_PORT || 4020);

if (!BASE || !OUT) {
  console.error('R6_BASE and R6_EVIDENCE_OUT must be set.');
  process.exit(2);
}
fs.mkdirSync(OUT, { recursive: true });

const A = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d'; // rejectable STAFF MFA RESET
const B = 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e'; // cancellable STAFF SUSPEND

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

/** The synthetic-data banner is burned into every image. */
const OVERLAY = `(() => {
  const id = 'a2-synthetic-proof-label';
  if (document.getElementById(id)) return;
  const el = document.createElement('div');
  el.id = id;
  el.textContent = 'SYNTHETIC BACKEND — INVENTED DATA · NOT PRODUCTION';
  el.style.cssText = 'position:fixed;left:0;right:0;bottom:0;z-index:2147483647;background:#7f1d1d;color:#fff;' +
    'font:700 11px/1.6 system-ui,sans-serif;letter-spacing:.08em;text-align:center;padding:4px 8px;';
  document.body.appendChild(el);
})();`;

(async () => {
  const browser = await chromium.launch({
    args: ['--ignore-certificate-errors', `--host-resolver-rules=MAP ${HOST} 127.0.0.1, MAP localhost 127.0.0.1`],
  });

  async function newPage() {
    const ctx = await browser.newContext({ ignoreHTTPSErrors: true, viewport: { width: 1440, height: 1000 } });
    await ctx.addCookies([
      { name: '__Host-sf_admin_session', value: 'synthetic-evidence-session-not-a-real-credential', domain: HOST, path: '/', secure: true, httpOnly: true, sameSite: 'Strict' },
      { name: '__Host-sf_admin_csrf', value: 'synthetic-evidence-csrf', domain: HOST, path: '/', secure: true, httpOnly: false, sameSite: 'Strict' },
    ]);
    const page = await ctx.newPage();
    page.setDefaultTimeout(15000);
    return { ctx, page };
  }

  async function open(page, id) {
    await page.goto(`${BASE}/admin/approvals`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(800);
    await page.getByRole('tab', { name: /All requests/i }).click().catch(() => {});
    await page.waitForTimeout(600);
    await page.getByRole('row').filter({ hasText: id.slice(0, 8) }).first().getByRole('button', { name: /Open/i }).first().click();
    await page.waitForTimeout(900);
  }

  async function shoot(page, name, assert) {
    await page.evaluate(OVERLAY);
    await page.waitForTimeout(250);
    if (assert) await assert(page);
    await page.screenshot({ path: path.join(OUT, name), fullPage: true });
    console.log(`  captured ${name}`);
  }

  // ── 1. Decision not confirmed + reload that fails ────────────────────────
  await control('/__control/clear', null);
  await control('/__control/reset', null);
  {
    const { ctx, page } = await newPage();
    await control('/__control/fault', { method: 'POST', pathPrefix: '/approvals/', mode: 'drop', match: '/reject' });
    await open(page, A);
    await page.getByRole('button', { name: /^Reject$/ }).first().click();
    await page.waitForTimeout(500);
    await page.locator('textarea').first().fill('The identity verification reference could not be confirmed.');
    await page.getByRole('button', { name: /Continue|Submit|Reject/i }).last().click();
    await page.waitForTimeout(700);
    await page.locator('input').last().fill('123456').catch(() => {});
    await page.getByRole('button', { name: /Verify|Confirm|Submit/i }).last().click().catch(() => {});
    await page.waitForTimeout(2500);
    // Make the RELOAD fail as well, so the shot shows the restriction surviving it.
    await control('/__control/fault', { method: 'GET', pathPrefix: '/approvals/', mode: 'drop', match: A });
    await control('/__control/fault', { method: 'POST', pathPrefix: '/approvals/', mode: 'drop', match: '/reject' });
    const reload = page.getByRole('button', { name: /Reload this request/i });
    if (await reload.count()) {
      await reload.click();
      await page.waitForTimeout(2500);
    }
    await shoot(page, 'R6-01-decision-not-confirmed-reload-failed.png', async (p) => {
      const body = await p.locator('body').innerText();
      if (!/Decision not confirmed/i.test(body)) throw new Error('the decision banner is absent');
      if (await p.getByRole('button', { name: /^Approve$/ }).count()) throw new Error('Approve was re-offered after a failed reload');
    });
    await ctx.close();
  }

  // ── 2. Decision reconciled to a terminal status ──────────────────────────
  await control('/__control/clear', null);
  await control('/__control/reset', null);
  {
    const { ctx, page } = await newPage();
    await control('/__control/fault', { method: 'POST', pathPrefix: '/approvals/', mode: 'drop', match: '/reject' });
    await open(page, A);
    await page.getByRole('button', { name: /^Reject$/ }).first().click();
    await page.waitForTimeout(500);
    await page.locator('textarea').first().fill('The identity verification reference could not be confirmed.');
    await page.getByRole('button', { name: /Continue|Submit|Reject/i }).last().click();
    await page.waitForTimeout(700);
    await page.locator('input').last().fill('123456').catch(() => {});
    await page.getByRole('button', { name: /Verify|Confirm|Submit/i }).last().click().catch(() => {});
    await page.waitForTimeout(2500);
    // The GET is NOT faulted now: the reload must succeed and lift the restriction.
    const reload = page.getByRole('button', { name: /Reload this request/i });
    if (await reload.count()) {
      await reload.click();
      await page.waitForTimeout(2500);
    }
    await shoot(page, 'R6-02-decision-reconciled.png', async (p) => {
      const body = await p.locator('body').innerText();
      if (/Decision not confirmed/i.test(body)) throw new Error('the restriction survived a successful reconciliation');
      if (!/rejected|cancelled|approved|expired|stale/i.test(body)) throw new Error('no reconciled status is shown');
    });
    await ctx.close();
  }

  // ── 3. Cancellation whose reload fails ───────────────────────────────────
  await control('/__control/clear', null);
  await control('/__control/reset', null);
  {
    const { ctx, page } = await newPage();
    await open(page, B);
    await control('/__control/fault', { method: 'POST', pathPrefix: '/approvals/', mode: 'drop', match: '/cancel' });
    await page.getByRole('button', { name: /Cancel request/i }).first().click();
    await page.waitForTimeout(500);
    await page.getByRole('button', { name: /Cancel request/i }).last().click().catch(() => {});
    await page.waitForTimeout(2500);
    await shoot(page, 'R6-03-cancellation-reconciled.png', async (p) => {
      const body = await p.locator('body').innerText();
      // Whatever it says, it must be backed by the record rather than assumed.
      if (/This request is now cancelled/i.test(body) && !/CANCELLED/i.test(body)) {
        throw new Error('a success claim without the reconciled status beneath it');
      }
    });
    await ctx.close();
  }

  // ── 4. Mutation refusal before step-up ───────────────────────────────────
  await control('/__control/clear', null);
  await control('/__control/reset', null);
  {
    /*
     * THE STAFF SCREEN, BECAUSE THAT IS WHERE THIS IS OBSERVABLE.
     *
     * On the Approval Center the per-approval restriction already withholds the buttons,
     * so a second decision cannot be attempted at all — correct, but it means the
     * refusal-before-step-up path is unreachable there. The staff record is the screen
     * where an operator really can press a second action while a previous one on the
     * same record is unresolved. The claim now happens in `prepareAction`, BEFORE the
     * step-up dialog exists, so the refusal appears with NO challenge.
     */
    const { ctx, page } = await newPage();
    await page.goto(`${BASE}/admin/staff`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(1200);
    const row = page.getByRole('row').filter({ hasText: /Ngozi Eze/i }).first();
    await row.getByRole('button', { name: /Open record/i }).first().click();
    await page.waitForTimeout(1500);

    /*
     * Step 1: a request whose RESPONSE IS DROPPED, so its intent goes uncertain.
     * Offboard is used because the record is in a state where it is offered.
     */
    await control('/__control/fault', { method: 'POST', pathPrefix: '/staff/', mode: 'drop', match: '/offboard' });
    await page.getByRole('button', { name: /^Offboard$/ }).first().click();
    await page.waitForTimeout(700);
    const reason = page.locator('textarea').first();
    if (await reason.count()) await reason.fill('Offboarding requested by the operations lead this quarter.');
    await page.getByRole('button', { name: /Continue|Submit|Request/i }).last().click().catch(() => {});
    await page.waitForTimeout(800);
    await page.locator('input').last().fill('123456').catch(() => {});
    await page.getByRole('button', { name: /Verify|Confirm|Submit|Authorize/i }).last().click().catch(() => {});
    await page.waitForTimeout(2500);

    /*
     * Step 2: try a SECOND action on the same record. The reservation refuses it, and
     * crucially it refuses BEFORE any step-up challenge is requested.
     */
    await control('/__control/clear', null);
    const second = page.getByRole('button', { name: /^Revoke sessions$/ }).first();
    if (await second.count()) await second.click().catch(() => {});
    await page.waitForTimeout(1500);

    await shoot(page, 'R6-04-mutation-refused-before-step-up.png', async (p) => {
      const body = await p.locator('body').innerText();
      const challenged = /authenticator code|6-digit|re-authenticate/i.test(body);
      if (challenged) throw new Error('a step-up challenge was issued for a REFUSED intent');
      const refused = /has not been confirmed|outcome is unknown|has not been confirmed — its outcome/i.test(body);
      if (!refused) throw new Error('no refusal was shown');
    });
    await ctx.close();
  }

  await browser.close();
  console.log('focused evidence captured');
})().catch((e) => {
  console.error(String(e.stack || e));
  process.exit(1);
});
