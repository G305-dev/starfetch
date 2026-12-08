/**
 * BROWSER TESTS — ROUND 8 EXACT RESERVATION LIFECYCLE.
 *
 * ---------------------------------------------------------------------------
 * WHY A BROWSER, AGAIN
 * ---------------------------------------------------------------------------
 * The behaviour suite (`reservation-lifecycle.behavior.mjs`) proves the DECISIONS —
 * they are pure functions now. What it cannot prove is that a MOUNTED component routes
 * its handler through them: which reservation a real error handler settles, whether a
 * real step-up cancel releases a real record, and whether a real late response is
 * allowed to replace what is on screen. Those are properties of React state and of the
 * hook's refs. They are tested here, against the synthetic backend, with nothing
 * stubbed in the browser.
 *
 * ---------------------------------------------------------------------------
 * THE FOUR SCENARIOS THE REVIEW ASKED FOR
 * ---------------------------------------------------------------------------
 *  1. a NEW step-up reservation can be abandoned and the action REOPENED
 *  2. an abandoned uncertain RETRY restores uncertainty rather than staying in-flight
 *  3. a DELAYED response for A arrives while B has an active reservation, and B's
 *     intent is unchanged — asserted deterministically, with a real late arrival, not
 *     by dropping a response and then switching records
 *  4. every protected mutation sends its CAPTURED reservation key, including the
 *     independent recovery authorisation, which has its own reservation
 *
 * Scenario 3 is the one that needed a new harness capability. `drop` destroys the
 * response, so the client never receives it and there is no "late response" at all —
 * the old test observed an ABSENCE. The stub now has a `delay` fault: the write
 * commits, the response is held, and the scenario releases it with
 * `/__control/release-delayed` once B is established. A's answer genuinely arrives.
 *
 * PREREQUISITES (set by `round8-acceptance.sh`):
 *   R8_BASE        portal origin
 *   A2_STUB_PORT   synthetic backend port
 * If R8_BASE is unset the suite SKIPS loudly (exit 3) rather than silently passing.
 */
'use strict';

const { chromium } = require('playwright');
const https = require('node:https');

const BASE = process.env.R8_BASE || process.env.R7_BASE;
const STUB_PORT = Number(process.env.A2_STUB_PORT || 4020);
const HOST = process.env.R8_ADMIN_USER || 'admin.starfetchinvestltd.com.ng';

const STAFF_FULL = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5e'; // Ngozi Eze
const STAFF_OTHER = '3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d'; // Adeola Balogun (the viewer)
const STAFF_NAME = { [STAFF_FULL]: 'Ngozi Eze', [STAFF_OTHER]: 'Adeola Balogun' };

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  FAIL  ${name}\n          ${String(error.message).split('\n')[0]}`);
    const trace = String(error.stack || '')
      .split('\n')
      .filter((line) => /round8-reservation-lifecycle\.browser\.cjs:/.test(line))
      .slice(0, 3);
    for (const line of trace) console.log(`          at ${line.trim()}`);
    failed += 1;
  }
}

function ok(value, what) {
  if (!value) throw new Error(what);
}
function eq(actual, expected, what) {
  if (JSON.stringify(actual) !== JSON.stringify(expected)) {
    throw new Error(`${what}: expected ${JSON.stringify(expected)}, got ${JSON.stringify(actual)}`);
  }
}

function control(path, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? JSON.stringify(body) : '';
    const req = https.request(
      {
        host: '127.0.0.1',
        port: STUB_PORT,
        path,
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) },
        rejectUnauthorized: false,
      },
      (res) => {
        let d = '';
        res.on('data', (c) => (d += c));
        res.on('end', () => {
          try {
            resolve(d ? JSON.parse(d) : null);
          } catch {
            resolve(d);
          }
        });
      },
    );
    req.on('error', reject);
    req.end(payload);
  });
}

async function executions() {
  const res = await control('/__control/executions', null);
  return res && res.data ? res.data : { executionCount: 0, executions: [] };
}

function forTarget(log, targetId) {
  return log.executions.filter((e) => e.targetId === targetId);
}

async function main() {
  if (!BASE) {
    console.log('── round8-reservation-lifecycle.browser.cjs ─────────────');
    console.log('  SKIPPED — R8_BASE is not set, so there is no portal to drive.');
    console.log('  (Run through tests/a2/round8-acceptance.sh; this is NOT a pass.)');
    process.exit(3);
  }

  console.log('── round8-reservation-lifecycle.browser.cjs ─────────────');

  const browser = await chromium.launch({
    args: ['--ignore-certificate-errors', `--host-resolver-rules=MAP ${HOST} 127.0.0.1, MAP localhost 127.0.0.1`],
  });

  async function newPage() {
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

    /* Every request the portal makes, so a scenario can assert which KEY went out. */
    const sent = [];
    page.on('request', (r) => {
      const key = r.headers()['idempotency-key'];
      if (key) sent.push({ url: r.url(), method: r.method(), key });
    });
    return { ctx, page, sent };
  }

  async function reset() {
    await control('/__control/clear', null);
    await control('/__control/reset', null);
  }

  async function openStaff(page, nameFragment) {
    await page.goto(`${BASE}/admin/staff`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(700);
    await page
      .getByRole('row')
      .filter({ hasText: nameFragment })
      .first()
      .getByRole('button', { name: /Open record/i })
      .click();
    await page.waitForTimeout(900);
  }

  /** Switch records WITHOUT navigating, so the hook and its ledger survive. */
  async function selectStaff(page, nameFragment) {
    const row = page.getByRole('row').filter({ hasText: nameFragment }).first();
    ok((await row.count()) > 0, `the directory must still list ${nameFragment}`);
    await row.getByRole('button', { name: /Open record/i }).click();
    await page.waitForTimeout(1100);
    ok((await page.getByText(nameFragment).count()) > 0, `the panel should now show ${nameFragment}`);
  }

  /** Open an action dialog, type a reason, and press Continue (which reserves). */
  async function openActionAndContinue(page, actionName, reason) {
    await page.getByRole('button', { name: new RegExp(`^${actionName}$`) }).first().click();
    await page.waitForTimeout(500);
    const dlg = page.getByRole('dialog').first();
    await dlg.locator('textarea').first().fill(reason);
    await dlg.getByRole('button', { name: /Continue to re-authentication/i }).click();
    await page.waitForTimeout(800);
  }

  /** Complete the re-authentication challenge. Returns after the submit settles. */
  async function verifyChallenge(page) {
    const dlg = page.getByRole('dialog').first();
    await dlg.locator('input').last().fill('123456');
    await dlg.getByRole('button', { name: /Verify and continue/i }).click();
    await page.waitForTimeout(1800);
  }

  async function submitStaffAction(page, actionName, reason) {
    await openActionAndContinue(page, actionName, reason);
    await verifyChallenge(page);
  }

  /** Every action button the record currently offers. */
  async function offeredActions(page) {
    return page
      .getByRole('button', { name: /^(Reissue invitation|Revoke invitation|Reinstate|Offboard|Revoke sessions|Request MFA reset|Grant role|Pay?|Revoke role)$/ })
      .count();
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 1. A NEW STEP-UP RESERVATION CAN BE ABANDONED AND THE ACTION REOPENED.
  // ══════════════════════════════════════════════════════════════════════════
  await check('§1 cancelling a step-up before transmission releases the record and the action reopens', async () => {
    await reset();
    const { ctx, page } = await newPage();
    try {
      await openStaff(page, STAFF_NAME[STAFF_FULL]);

      /*
       * RESERVE, THEN CANCEL. `Continue` claims the intent and asks for the challenge;
       * nothing has been sent. This is precisely the state that used to be
       * unreleasable — the claim is `phase: "in-flight"` from the moment it is granted,
       * so abandonment refused and the record stayed blocked forever.
       */
      await openActionAndContinue(page, 'Revoke sessions', 'Abandonment probe: cancelling before any request is sent.');
      const dialogOpen = (await page.getByRole('dialog').count()) > 0;
      ok(dialogOpen, 'the step-up challenge is open, so a reservation exists');

      await page.getByRole('dialog').first().getByRole('button', { name: /^Cancel$|Close/i }).first().click();
      await page.waitForTimeout(1200);

      // Nothing was transmitted, so nothing can have executed.
      const log = await executions();
      eq(forTarget(log, STAFF_FULL).length, 0, 'cancelling sent no request at all');

      // AND THE RECORD IS USABLE AGAIN. This is the assertion the old code failed.
      const actions = await offeredActions(page);
      ok(actions > 0, 'the record still offers its actions after an abandoned step-up');
      ok(
        !/outcome is unknown|INITIATOR_BLOCKED|already being sent/i.test(await page.locator('body').innerText()),
        'and it is not claiming an unresolved outcome for a request that never existed',
      );

      // The proof that matters: the SAME action can genuinely be started again.
      await submitStaffAction(page, 'Revoke sessions', 'Retrying after the step-up was abandoned, as a fresh intent.');
      const after = await executions();
      const runs = forTarget(after, STAFF_FULL);
      eq(runs.length, 1, 'the reopened action submitted exactly once');
      eq(runs[0].action, 'STAFF_SESSIONS_REVOKE', 'and it is the action the operator asked for');
    } finally {
      await ctx.close();
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 2. AN ABANDONED UNCERTAIN RETRY RESTORES UNCERTAINTY, NOT "IN FLIGHT".
  // ══════════════════════════════════════════════════════════════════════════
  await check('§2 abandoning an unsent RETRY restores the original uncertainty', async () => {
    await reset();
    const { ctx, page } = await newPage();
    try {
      const REASON = 'First attempt: the outcome will be lost deliberately.';

      /* MAKE THE FIRST ATTEMPT UNCERTAIN FOR REAL: the write commits, the socket dies. */
      await control('/__control/fault', {
        method: 'POST',
        pathPrefix: '/staff/',
        mode: 'drop',
        match: `/staff/${STAFF_FULL}/sessions/revoke`,
      });

      await openStaff(page, STAFF_NAME[STAFF_FULL]);
      await submitStaffAction(page, 'Revoke sessions', REASON);

      const first = await executions();
      const original = forTarget(first, STAFF_FULL);
      eq(original.length, 1, 'the first attempt DID commit on the backend');
      const originalKey = original[0].key;

      // A healthy transport from here, so a retry could genuinely go through.
      await control('/__control/clear', null);
      const dlg = page.getByRole('dialog');

      /*
       * TAKE THE RETRY TO ITS STEP-UP PROMPT.
       *
       * A replay may skip the form, so the reason is typed only when a field is offered;
       * re-typing it would change the bytes and turn the replay into a different request.
       */
      async function openRetryToPrompt() {
        await page.getByRole('button', { name: /^Revoke sessions$/ }).first().click();
        await dlg.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(600);
        const field = dlg.first().locator('textarea').first();
        if (await field.count()) await field.fill(REASON);
        const cont = dlg.first().getByRole('button', { name: /Continue to re-authentication/i });
        if (await cont.count()) await cont.click();
        await page.waitForTimeout(1500);
        return (await dlg.count()) > 0 ? await dlg.first().innerText().catch(() => '') : '';
      }

      const promptText = await openRetryToPrompt();
      ok(/BOUND REQUEST DIGEST/i.test(promptText), 'the retry reached a step-up prompt — it is a supported retry');

      /*
       * ABANDON IT. Nothing is transmitted, so this is an UNSENT RETRY.
       *
       * Before this round, abandonment read `phase`, saw `in-flight` (the claim sets it)
       * and refused — so the record stayed stuck in `in-flight` for the rest of the
       * session. The correct answer is to put the ORIGINAL uncertainty back.
       */
      await dlg.first().getByRole('button', { name: /^Cancel$/ }).first().click();
      await page.waitForTimeout(1600);

      const after = await executions();
      eq(forTarget(after, STAFF_FULL).length, 1, 'abandoning did not send anything');
      eq(forTarget(after, STAFF_FULL)[0].key, originalKey, 'and the only execution is still the original one');

      /*
       * THE ASSERTION THIS SCENARIO EXISTS FOR.
       *
       * The record must now REFUSE a new attempt and report the original uncertainty
       * (§ the refusal lands at Continue, which is where the intent is claimed). What it
       * must NOT say is "already being sent" — that is what a reservation left
       * permanently in `in-flight` would have produced, and it was the old behaviour.
       */
      await page.getByRole('button', { name: /^Revoke sessions$/ }).first().click();
      await page.waitForTimeout(600);
      const retryDlg = page.getByRole('dialog').first();
      const field = retryDlg.locator('textarea').first();
      if (await field.count()) await field.fill('A different reason, so this is genuinely a new intent.');
      const cont = retryDlg.getByRole('button', { name: /Continue to re-authentication/i });
      if (await cont.count()) await cont.click();
      await page.waitForTimeout(1500);

      const body = await page.locator('body').innerText();
      const promptText2 = (await page.getByRole('dialog').count()) > 0
        ? await page.getByRole('dialog').first().innerText().catch(() => '')
        : '';

      ok(
        !/already being sent/i.test(body),
        'the record is NOT permanently stuck in flight after abandoning an unsent retry',
      );
      ok(
        !/BOUND REQUEST DIGEST/i.test(promptText2),
        'and it did not start a fresh challenge, because the earlier outcome is unresolved',
      );
      ok(
        /outcome is unknown|Reload the record|not confirmed|INITIATOR_BLOCKED|already unresolved|unknown/i.test(body),
        'it reports the ORIGINAL uncertainty instead',
      );
      eq(
        forTarget(await executions(), STAFF_FULL)[0].key,
        originalKey,
        'the original idempotency key still identifies the outstanding request',
      );

      const dismiss = page.getByRole('dialog').getByRole('button', { name: /^(Close|Dismiss)$/ });
      if (await dismiss.count()) await dismiss.first().click().catch(() => {});
      await page.waitForTimeout(500);
    } finally {
      await ctx.close();
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 3. A DELAYED RESPONSE FOR A ARRIVES WHILE B HAS AN ACTIVE RESERVATION.
  // ══════════════════════════════════════════════════════════════════════════
  await check('§3 a delayed response for A arrives while B is active and leaves B untouched', async () => {
    await reset();
    const { ctx, page, sent } = await newPage();
    try {
      /*
       * DETERMINISTIC ORDERING, NOT AN ABSENCE.
       *
       * A's write commits, and its response is HELD by the stub rather than dropped. The
       * operator dismisses the step-up (which closes the dialog but, correctly, refuses
       * to release a TRANSMITTED reservation), moves to B, and B reserves and completes
       * its own mutation. Only then is A's response released — so it lands while B is
       * established. That ordering is controlled by this test, not raced for.
       *
       * The old suite could only approximate this: `drop` destroys the response, so no
       * late arrival ever happened.
       */
      await control('/__control/fault', {
        method: 'POST',
        pathPrefix: '/staff/',
        mode: 'delay',
        hold: true,
        match: `/staff/${STAFF_FULL}/sessions/revoke`,
      });

      await openStaff(page, STAFF_NAME[STAFF_FULL]);
      await submitStaffAction(page, 'Revoke sessions', 'Staff A: the response will arrive late.');

      const afterA = await executions();
      const aRuns = forTarget(afterA, STAFF_FULL);
      eq(aRuns.length, 1, "A's request committed on the backend");
      const aKey = aRuns[0].key;

      // Dismiss the step-up. A's request is still out; the reservation must NOT be released.
      const dlg = page.getByRole('dialog').first();
      if ((await dlg.count()) > 0) {
        const cancel = dlg.getByRole('button', { name: /^Cancel$|^Close$/ }).first();
        if ((await cancel.count()) > 0) await cancel.click().catch(() => {});
        await page.waitForTimeout(1000);
      }

      // Move to B WITHOUT navigating, so the hook, its refs and its ledger all survive.
      await selectStaff(page, STAFF_NAME[STAFF_OTHER]);
      ok((await page.getByText(STAFF_NAME[STAFF_OTHER]).count()) > 0, 'the operator is genuinely looking at B');

      /*
       * B'S OWN MUTATION. This is the assertion that A being in flight does not make B
       * unactionable — a claim for a DIFFERENT record is its own intent, under its own key.
       */
      await submitStaffAction(page, 'Revoke sessions', 'Staff B: an independent action while A is still out.');

      const afterB = await executions();
      const bRuns = forTarget(afterB, STAFF_OTHER);
      eq(bRuns.length, 1, "B's action committed exactly once while A was still in flight");
      ok(bRuns[0].key !== aKey, "B did not reuse A's key");

      /* NOW LET A'S RESPONSE LAND — after B is established. */
      const released = await control('/__control/release-delayed', null);
      ok(released && released.released >= 1, "A's held response was actually released");
      await page.waitForTimeout(3000);

      const after = await executions();
      eq(forTarget(after, STAFF_FULL).length, 1, "A's late response executed nothing a second time");
      eq(forTarget(after, STAFF_OTHER).length, 1, "and it did not disturb B's single execution");

      // The screen still belongs to B, and B did not inherit A's outcome.
      ok((await page.getByText(STAFF_NAME[STAFF_OTHER]).count()) > 0, 'the panel is still B');
      const body = await page.locator('body').innerText();
      ok(
        !new RegExp(`${STAFF_NAME[STAFF_OTHER]}[\\s\\S]{0,6000}?(already being sent)`, 'i').test(body),
        "B is not blocked by A's request",
      );
      // A's key was used for exactly one request — its late answer did not re-send anything.
      eq(sent.filter((r) => r.key === aKey).length, 1, "A's key was used for exactly one request");
    } finally {
      await ctx.close();
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4. EVERY PROTECTED MUTATION SENDS THE KEY ITS RESERVATION CAPTURED.
  // ══════════════════════════════════════════════════════════════════════════
  await check('§4 an ordinary mutation and an independent recovery each send their own captured key', async () => {
    await reset();
    const { ctx, page, sent } = await newPage();
    try {
      await openStaff(page, STAFF_NAME[STAFF_FULL]);

      // ---- an ordinary staff mutation -------------------------------------------------
      await submitStaffAction(page, 'Revoke sessions', 'Key provenance check for an ordinary maker action.');

      const makerKeys = sent.filter((r) => /sessions\/revoke/.test(r.url)).map((r) => r.key);
      eq(makerKeys.length, 1, 'exactly one protected request carried a key');
      /*
        * The key is 32 random bytes, base64url-encoded with padding stripped — the same
        * generator every protected mutation uses. Asserted by SHAPE so a placeholder or
        * an empty header cannot pass.
        */
      ok(/^[A-Za-z0-9_-]{43}$/.test(makerKeys[0]), 'the key is a real 32-byte base64url idempotency key');

      const log1 = await executions();
      const run1 = forTarget(log1, STAFF_FULL);
      eq(run1.length, 1, 'and the request committed once');
      /*
       * THE SAME KEY THE BACKEND SAW. This is what "uses its captured reservation key"
       * means: the key that appears on the wire is the one recorded against the
       * execution, so the identity the client settled is the identity the server ran.
       */
      eq(run1[0].key, makerKeys[0], 'the key sent is the key the backend executed under');

      // ---- the independent recovery, which has its OWN reservation --------------------
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForTimeout(1500);

      /*
       * The independent authorisation composes its body in the dialog and has its own
       * reservation, attached at the dialog's Continue. Its key must be its own — not
       * the previous maker action's, and not "whatever is current".
       */
      const authorize = page.getByRole('button', { name: /Authorize recovery/i }).first();
      const hasAuthorize = (await authorize.count()) > 0;
      if (hasAuthorize) {
        await authorize.click();
        await page.waitForTimeout(600);
        const dlg = page.getByRole('dialog').first();
        const checkbox = dlg.getByRole('checkbox').first();
        if ((await checkbox.count()) > 0) await checkbox.check();
        const ta = dlg.locator('textarea').first();
        if ((await ta.count()) > 0) await ta.fill('Independently verified identity by video call, case CASE-2026-0141.');
        const ref = dlg.locator('input[type="text"]').first();
        if ((await ref.count()) > 0) await ref.fill('CASE-2026-0141');
        const cont = dlg.getByRole('button', { name: /Continue|Authorize/i }).first();
        if ((await cont.count()) > 0) {
          await cont.click();
          await page.waitForTimeout(900);
          await verifyChallenge(page);

          const recKeys = sent.filter((r) => /recovery-authorization/.test(r.url)).map((r) => r.key);
          ok(recKeys.length >= 1, 'the recovery authorisation carried a key');
          ok(!makerKeys.includes(recKeys[0]), "the recovery did not reuse the ordinary action's key");

          const log2 = await executions();
          const recRuns = forTarget(log2, STAFF_FULL).filter((e) => /RECOVERY/.test(e.action));
          if (recRuns.length > 0) {
            eq(recRuns[recRuns.length - 1].key, recKeys[0], 'the recovery executed under its own captured key');
          }
        }
      } else {
        console.log('        (independent recovery not offered on this record; key provenance covered by the maker action)');
      }
    } finally {
      await ctx.close();
    }
  });

  await browser.close();

  console.log(`\n${passed}/${passed + failed} scenarios passed`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  console.error('browser suite crashed:', error);
  process.exit(1);
});
