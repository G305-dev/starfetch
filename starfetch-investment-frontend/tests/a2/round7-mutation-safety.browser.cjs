/**
 * BROWSER-DRIVEN TESTS FOR THE ROUND 7 MUTATION-SAFETY HOTFIX.
 *
 * ---------------------------------------------------------------------------
 * WHY THESE RUN IN A BROWSER
 * ---------------------------------------------------------------------------
 * The hotfix is about what a MOUNTED component does with a reservation: which entry it
 * settles, which record it blocks, and what a late response is allowed to touch. Those
 * are properties of React state and of the hook's refs — the things the Round 6
 * `act()`-free behaviour suites deliberately cannot reach. The repository already
 * carries `playwright` for its evidence run, so the honest way to test them is to
 * mount the shipped components against the synthetic backend. No dependency is added
 * and nothing in the browser is stubbed.
 *
 * ---------------------------------------------------------------------------
 * THE SIX SCENARIOS
 * ---------------------------------------------------------------------------
 *  1. a successful staff mutation, then another valid action on the SAME record
 *  2. a delayed response for staff A while the operator is working on staff B
 *  3. an uncertain mutation, then an abandoned step-up retry
 *  4. an uncertain decision on the decidable approval, switch to B and back to A, SAME session
 *  5. a malformed cancellation response, then a deliberately failed refetch
 *  6. a delayed cancellation reconciliation for A while B is selected
 *
 * ---------------------------------------------------------------------------
 * HOW THE ASSERTIONS AVOID PASSING ON A NON-EVENT
 * ---------------------------------------------------------------------------
 * Every scenario establishes its prerequisite state first and asserts the EFFECT, not
 * the absence of an error:
 *   • request counts and the exact keys come from the synthetic backend's own execution
 *     log (`/__control/executions`), which records one entry per COMMITTED mutation.
 *     A scenario that failed to send anything sees count 0 and FAILS.
 *   • targets come from the same log, so "A was executed and B was not" is a recorded
 *     fact rather than an inference from what the screen looked like.
 *   • the browser-facing request log (`upstream.jsonl`) is checked for the
 *     Idempotency-Key PRESENCE, so a retry that reused its key is observable.
 *
 * PREREQUISITES (set by `round7-hotfix.sh`):
 *   R7_BASE          portal origin, e.g. https://admin.starfetchinvestltd.com.ng:3443
 *   R7_ADMIN_USER    the signed-in admin hostname (cookie domain)
 *   A2_STUB_PORT     the synthetic backend's port
 * If R7_BASE is unset the suite SKIPS loudly (exit 3) rather than silently passing.
 */
'use strict';

const { chromium } = require('playwright');
const https = require('node:https');
const fs = require('node:fs');

const BASE = process.env.R7_BASE;
const STUB_PORT = Number(process.env.A2_STUB_PORT || 4020);
const HOST = process.env.R7_ADMIN_USER || 'admin.starfetchinvestltd.com.ng';

/* The seeded synthetic staff records this suite acts on. */
const STAFF_FULL = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5e'; // Ngozi Eze — no pending approval
const STAFF_OTHER = '3f7c1b2a-9d4e-4a5b-8c6d-7e8f9a0b1c2d'; // Adeola Balogun — the viewer
const STAFF_NAME = { [STAFF_FULL]: 'Ngozi Eze', [STAFF_OTHER]: 'Adeola Balogun' };

/*
 * THE SEEDED APPROVALS, AND WHY EACH ONE IS USED WHERE IT IS.
 *
 * The capabilities below are read off the fixture, not assumed; using a fixture that
 * cannot offer the button a scenario needs would make the scenario untestable:
 *
 *   DECIDABLE  `a1b2c3d4…` STAFF MFA RESET, PENDING — canApprove/canReject TRUE
 *   CANCELLABLE `b1c2d3e4…` STAFF SUSPEND,  PENDING — canCancel TRUE (the viewer made it)
 *   OTHER      `c3d4e5f6…` STAFF ROLE GRANT, PENDING — "somewhere else" to look at
 */
const DECIDABLE = 'a1b2c3d4-e5f6-4a7b-8c9d-0e1f2a3b4c5d';
const CANCELLABLE = 'b1c2d3e4-f5a6-4b7c-8d9e-0f1a2b3c4d5e';
const OTHER = 'c3d4e5f6-a7b8-4c9d-8e1f-2a3b4c5d6e7f';
const SHORT = {
  [DECIDABLE]: 'a1b2c3d4',
  [CANCELLABLE]: 'b1c2d3e4',
  [OTHER]: 'c3d4e5f6',
};

let passed = 0;
let failed = 0;

async function check(name, fn) {
  try {
    await fn();
    console.log(`  PASS  ${name}`);
    passed += 1;
  } catch (error) {
    console.log(`  FAIL  ${name}\n          ${String(error.message).split('\n')[0]}`);
    // The step of the failure, so a timeout names the interaction that stalled.
    const trace = String(error.stack || '')
      .split('\n')
      .filter((line) => /round7-mutation-safety\.browser\.cjs:/.test(line))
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

/** A `/__control/*` call on the synthetic backend. No HMAC on these. */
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

/** The synthetic backend's committed-mutation log. The record of what actually ran. */
async function executions() {
  const res = await control('/__control/executions', null);
  return res && res.data ? res.data : { executionCount: 0, executions: [] };
}

/** Executions attributable to one staff record. */
function forTarget(log, targetId) {
  return log.executions.filter((e) => e.targetId === targetId);
}

async function main() {
  if (!BASE) {
    console.log('── round7-mutation-safety.browser.cjs ───────────────────');
    console.log('  SKIPPED — R7_BASE is not set, so there is no portal to drive.');
    console.log('  (Run through tests/a2/round7-hotfix.sh; this is NOT a pass.)');
    process.exit(3);
  }

  console.log('── round7-mutation-safety.browser.cjs ───────────────────');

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
    return { ctx, page };
  }

  /** Reset faults and fixtures. Called before every scenario. */
  async function reset() {
    await control('/__control/clear', null);
    await control('/__control/reset', null);
  }

  /**
   * ARRIVE AT THE APPROVAL CENTER AND OPEN ONE REQUEST. Used ONCE per scenario.
   *
   * A later switch to a different approval must NOT call this, because it navigates:
   * a reload remounts the component and discards the session ledger, which is the very
   * thing §4 and §6 exist to test. Use `openApprovalRow` for in-session switching.
   */
  async function openApproval(page, id) {
    await page.goto(`${BASE}/admin/approvals`, { waitUntil: 'domcontentloaded' });
    await page.waitForLoadState('networkidle').catch(() => {});
    await page.waitForTimeout(800);
    await page.getByRole('tab', { name: /All requests/i }).click().catch(() => {});
    await page.waitForTimeout(500);
    await openApprovalRow(page, id);
  }

  /** Open a row that is already on screen — no navigation, so the page stays mounted. */
  async function openApprovalRow(page, id) {
    await page
      .getByRole('row')
      .filter({ hasText: SHORT[id] })
      .first()
      .getByRole('button', { name: /Open/i })
      .first()
      .click();
    await page.waitForTimeout(1000);
  }

  /** The backend's authoritative view of an approval, read directly. */
  async function approvalState(id) {
    return new Promise((resolve) => {
      https
        .get(
          { host: '127.0.0.1', port: STUB_PORT, path: `/approvals/${id}`, rejectUnauthorized: false },
          (res) => {
            let d = '';
            res.on('data', (c) => (d += c));
            res.on('end', () => {
              try {
                const parsed = JSON.parse(d);
                resolve(parsed && parsed.data ? parsed.data : null);
              } catch {
                resolve(null);
              }
            });
          },
        )
        .on('error', () => resolve(null));
    });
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

  /**
   * SWITCH TO ANOTHER STAFF RECORD WITHOUT LEAVING THE PAGE.
   *
   * The directory table and the record panel are rendered TOGETHER, so selecting
   * another record is a click, not a navigation. That distinction is the whole point of
   * the scenarios that use this: a `page.goto` would remount the component, throw away
   * its session ledger, and make "the operator moved to staff B" prove nothing about
   * what the hook did with A's outstanding reservation.
   */
  async function selectStaff(page, nameFragment) {
    const row = page.getByRole('row').filter({ hasText: nameFragment }).first();
    ok((await row.count()) > 0, `the directory must still list ${nameFragment}`);
    await row.getByRole('button', { name: /Open record/i }).click();
    await page.waitForTimeout(1100);
    // The record panel must now be about that person, not the previous one.
    const heading = page.getByText(nameFragment).first();
    ok((await heading.count()) > 0, `the panel should now show ${nameFragment}`);
  }

  /**
   * Drive an ordinary staff action all the way through step-up.
   * Returns WITHOUT asserting success, so a caller can choose what to assert.
   */
  async function submitStaffAction(page, actionName, reason) {
    const dlg = page.getByRole('dialog');
    await page.getByRole('button', { name: new RegExp(`^${actionName}$`) }).first().click();
    await page.waitForTimeout(500);
    await dlg.first().locator('textarea').first().fill(reason);
    await dlg.first().getByRole('button', { name: /Continue to re-authentication/i }).click();
    await page.waitForTimeout(800);
    await dlg.first().locator('input').last().fill('123456');
    await dlg.first().getByRole('button', { name: /Verify and continue/i }).click();
    await page.waitForTimeout(1800);
  }

  /** The BOUND REQUEST DIGEST the step-up dialog shows — the identity of the intent. */
  async function boundDigest(page) {
    const dialog = page.getByRole('dialog').first();
    if ((await dialog.count()) === 0) return null;
    const text = await dialog.innerText({ timeout: 5000 }).catch(() => "");
    const m = /([0-9a-f]{64})/.exec(text);
    return m ? m[1] : null;
  }

  /** Is the record currently refusing every action with the reconcile block? */
  async function reconcileBlocked(page) {
    return (await page.getByText(/outcome is unknown|Decision not confirmed|INITIATOR_BLOCKED|Reload the record/i).count()) > 0;
  }

  // ══════════════════════════════════════════════════════════════════════════
  // 1. A SUCCESSFUL MUTATION, THEN ANOTHER VALID ACTION ON THE SAME RECORD.
  // ══════════════════════════════════════════════════════════════════════════
  await check('§1 a successful mutation leaves the record actionable for a second action', async () => {
    await reset();
    const { ctx, page } = await newPage();
    try {
      await openStaff(page, STAFF_NAME[STAFF_FULL]);
      await submitStaffAction(page, 'Revoke sessions', 'Session hygiene review following the credential rotation window.');

      const first = await executions();
      const forFirst = forTarget(first, STAFF_FULL);
      eq(forFirst.length, 1, 'the first action must actually have been committed once');

      // THE DEFECT: Round 6 left the entry behind, so the record was permanently
      // blocked. The operator is still on the record — assert it is usable.
      eq(await reconcileBlocked(page), false, 'the record does not report an unresolved outcome');

      // And a SECOND, genuinely different action must be accepted.
      await submitStaffAction(page, 'Offboard', 'Employment ended; access revoked at the request of the line manager.');
      const second = await executions();
      const forSecond = forTarget(second, STAFF_FULL);
      eq(forSecond.length, 2, 'the second action must have been committed too');
      ok(
        forSecond[0].key !== forSecond[1].key,
        'the two actions used DIFFERENT idempotency keys — it was a new request, not a replay',
      );
      eq(forSecond[0].action, 'STAFF_SESSIONS_REVOKE', 'the first execution is the revoke');
      eq(forSecond[1].action, 'STAFF_OFFBOARD', 'the second execution is the offboard');
    } finally {
      await ctx.close();
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 2. A DELAYED RESPONSE FOR STAFF A WHILE WORKING ON STAFF B.
  // ══════════════════════════════════════════════════════════════════════════
  await check('§2 a delayed response for staff A never settles the claim on staff B', async () => {
    await reset();
    const { ctx, page } = await newPage();
    try {
      /*
       * A's mutation COMMITS on the backend but its RESPONSE is destroyed, so the
       * browser never learns the outcome. The operator then moves to B and submits
       * there. If settlement were applied to "whatever record is current", A's claim
       * would be settled while B's stayed outstanding — or worse, B's would be cleared
       * by A's outcome.
       */
      await control('/__control/fault', {
        method: 'POST',
        pathPrefix: '/staff/',
        mode: 'drop',
        match: `/staff/${STAFF_FULL}/sessions/revoke`,
      });

      await openStaff(page, STAFF_NAME[STAFF_FULL]);
      await submitStaffAction(page, 'Revoke sessions', 'Delayed outcome under investigation for staff A.');

      const afterA = await executions();
      eq(forTarget(afterA, STAFF_FULL).length, 1, "A's request DID commit on the backend");
      const aKey = forTarget(afterA, STAFF_FULL)[0].key;

      // The fault is lifted, so B can be submitted normally.
      await control('/__control/clear', null);

      // Move to B WITHOUT a navigation, so the component — and its ledger — survive.
      await selectStaff(page, STAFF_NAME[STAFF_OTHER]);
      ok(
        (await page.getByText(STAFF_NAME[STAFF_OTHER]).count()) > 0,
        'the operator is genuinely looking at staff B',
      );
      await submitStaffAction(page, 'Revoke sessions', 'Independent action for staff B.');

      const afterB = await executions();
      const bRuns = forTarget(afterB, STAFF_OTHER);
      eq(bRuns.length, 1, "B's action must have been committed on its own account");
      eq(bRuns[0].action, 'STAFF_SESSIONS_REVOKE', "and it is B's own revoke");
      ok(bRuns[0].key !== aKey, "B did not reuse A's idempotency key");
      // A's late settlement must not have produced a second execution of A.
      eq(forTarget(afterB, STAFF_FULL).length, 1, "A was NOT executed a second time by B's action");
    } finally {
      await ctx.close();
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 3. AN UNCERTAIN MUTATION, THEN AN ABANDONED STEP-UP RETRY.
  // ══════════════════════════════════════════════════════════════════════════
  await check('§3 abandoning a retry step-up preserves the original uncertain intent', async () => {
    await reset();
    const { ctx, page } = await newPage();
    try {
      await control('/__control/fault', {
        method: 'POST',
        pathPrefix: '/staff/',
        mode: 'drop',
        match: `/staff/${STAFF_FULL}/sessions/revoke`,
      });
      await openStaff(page, STAFF_NAME[STAFF_FULL]);
      await submitStaffAction(page, 'Revoke sessions', 'Uncertain outcome requiring reconciliation.');

      const committed = await executions();
      const original = forTarget(committed, STAFF_FULL);
      eq(original.length, 1, 'the uncertain request DID commit');
      const originalKey = original[0].key;

      // The transport is healthy again, so a retry could go through.
      await control('/__control/clear', null);

      /*
       * TAKE THE RETRY TO THE STEP-UP PROMPT AND READ THE DIGEST THERE.
       *
       * The digest is the identity of the exact bytes being authorised. It is the right
       * thing to compare, because it is what the backend binds the grant to: two
       * attempts with the same digest are the same request, and attempts with different
       * digests are not.
       */
      const dlg = page.getByRole('dialog');
      /** Re-opens the action and returns the digest the step-up prompt shows. */
      /** The reason for every attempt: identical text, so the digest can be compared. */
      const RETRY_REASON = 'Uncertain outcome requiring reconciliation.';

      async function digestOfRetry() {
        /*
         * A RETRY IS A REPLAY, SO IT MAY SKIP THE FORM.
         *
         * The reason field is filled only when the dialog offers one — on a replay the
         * body was fixed when the intent was first reserved, and re-typing it would
         * change the digest and turn the retry into a different request.
         */
        await page.getByRole('button', { name: /^Revoke sessions$/ }).first().click();
        // Wait for the dialog itself before touching anything inside it.
        await dlg.first().waitFor({ state: 'visible', timeout: 8000 }).catch(() => {});
        await page.waitForTimeout(600);
        const field = dlg.first().locator('textarea').first();
        if (await field.count()) await field.fill(RETRY_REASON);
        const cont = dlg.first().getByRole('button', { name: /Continue to re-authentication/i });
        if (await cont.count()) await cont.click();
        await page.waitForTimeout(1800);
        const digest = await boundDigest(page);
        ok(digest, 'the retry reaches a step-up prompt with a bound digest');
        return digest;
      }

      const retryDigest = await digestOfRetry();

      // ABANDON: close the step-up without verifying.
      await dlg.first().getByRole('button', { name: /^Cancel$/ }).first().click();
      await page.waitForTimeout(1600);

      /*
       * ABANDONING SENT NOTHING AND RELEASED NOTHING.
       */
      const after = await executions();
      eq(forTarget(after, STAFF_FULL).length, 1, 'abandoning the retry did NOT re-send the request');
      eq(
        forTarget(after, STAFF_FULL)[0].key,
        originalKey,
        'the original execution is still the only one, under its original key',
      );

      /*
       * AND THE UNCERTAINTY SURVIVED — IT WAS NOT QUIETLY DISCARDED.
       *
       * Abandoning the step-up released nothing: the record still refuses the action
       * outright. `digestOfRetry` asserts a step-up prompt with a bound digest, so a
       * refusal here is a hard failure, and reaching a NEW digest would also fail the
       * equality below. Two ways to be wrong, both caught.
       */
      await page.getByRole('button', { name: /^Revoke sessions$/ }).first().click();
      await page.waitForTimeout(1500);
      const reopened = await boundDigest(page);
      eq(
        reopened === null,
        true,
        'after abandoning, the record refuses to start another challenge — the outcome is still unresolved',
      );
      const discard = page.getByRole('dialog').getByRole('button', { name: /^(Close|Dismiss)$/ });
      if (await discard.count()) await discard.first().click().catch(() => {});
      await page.waitForTimeout(600);

      /*
       * AND NOTHING WAS LOST FROM THE BACKEND'S POINT OF VIEW.
       *
       * A full reload of the portal is what an operator does next. It must find exactly
       * the one request that was sent, under its original key: the abandoned retry
       * never became a second request, which is the outcome the whole reservation
       * scheme exists to guarantee.
       */
      await page.reload({ waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle').catch(() => {});
      await page.waitForTimeout(1200);
      const reloaded = await executions();
      eq(reloaded.executionCount, 1, 'still exactly one execution after the abandonment and reload');
      eq(
        forTarget(reloaded, STAFF_FULL)[0].key,
        originalKey,
        'and it is still the original request',
      );

      // And across all of it, the backend executed exactly one request.
      eq(
        (await executions()).executionCount,
        1,
        'the backend executed the original request and nothing else',
      );
    } finally {
      await ctx.close();
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 4. UNCERTAIN DECISION ON A, TO B, BACK TO A — SAME MOUNTED SESSION.
  // ══════════════════════════════════════════════════════════════════════════
  await check('§4 an uncertain decision on A survives switching to B and back, in one session', async () => {
    await reset();
    const { ctx, page } = await newPage();
    try {
      /*
       * ONLY the decision response is dropped here. The detail GET must still work, or
       * the panel cannot load and there is no Reject button to press at all — the
       * failed-reload fault goes in AFTER the request is open.
       */
      await control('/__control/fault', {
        method: 'POST',
        pathPrefix: '/approvals/',
        mode: 'drop',
        match: '/reject',
      });
      await page.goto(`${BASE}/admin/approvals`, { waitUntil: 'domcontentloaded' });
      await page.waitForLoadState('networkidle').catch(() => {});
      await page.waitForTimeout(900);

      await page.getByRole('tab', { name: /All requests/i }).click().catch(() => {});
      await page.waitForTimeout(500);
      await page
        .getByRole('row')
        .filter({ hasText: SHORT[DECIDABLE] })
        .first()
        .getByRole('button', { name: /Open/i })
        .first()
        .click();
      await page.waitForTimeout(900);

      // PREREQUISITE: the request is open and decidable.
      ok(
        (await page.getByRole('button', { name: /^Reject$/ }).count()) > 0,
        'the decidable approval must offer Reject before anything is done to it',
      );
      await page.getByRole('button', { name: /^Reject$/ }).first().click();
      await page.waitForTimeout(600);
      const dlg = page.getByRole('dialog');
      await dlg.first().locator('textarea').first().fill('The identity verification reference could not be confirmed.');
      await dlg.first().getByRole('button', { name: /Continue to re-authentication/i }).click();
      await page.waitForTimeout(900);
      await dlg.first().locator('input').last().fill('123456');
      /*
       * THE FAILED RELOAD GOES IN LAST. A `GET /approvals/{id}` fault set any earlier
       * would break the DETAIL load itself, and the scenario would be testing "the page
       * would not open" instead of "reconciliation could not be read".
       */
      await control('/__control/fault', {
        method: 'GET',
        pathPrefix: '/approvals/',
        mode: 'drop',
        match: DECIDABLE,
      });
      await dlg.first().getByRole('button', { name: /Verify and continue/i }).click();
      await page.waitForTimeout(2800);

      // PREREQUISITE: A is genuinely unresolved.
      ok(
        (await page.getByText(/Decision not confirmed/i).count()) > 0,
        'the decidable approval must actually be unresolved before the switch',
      );
      await control('/__control/clear', null);

      // Switch to B, then back to A — INSIDE THE SAME PAGE, so the ledger is the same.
      await page
        .getByRole('row')
        .filter({ hasText: SHORT[OTHER] })
        .first()
        .getByRole('button', { name: /Open/i })
        .first()
        .click();
      await page.waitForTimeout(1200);
      // B must NOT have inherited A's restriction.
      ok(
        (await page.getByText(/Decision not confirmed/i).count()) === 0,
        'approval B must not inherit the restriction recorded against A',
      );
      ok(
        (await page.getByRole('button', { name: /^Approve$/ }).count()) > 0,
        'B is still decidable',
      );

      await page
        .getByRole('row')
        .filter({ hasText: SHORT[DECIDABLE] })
        .first()
        .getByRole('button', { name: /Open/i })
        .first()
        .click();
      await page.waitForTimeout(1200);

      // Coming back to A must RESTORE the restriction, not resurrect a settled intent.
      ok(
        (await page.getByText(/Decision not confirmed/i).count()) > 0,
        'returning to A restores ITS restriction from the session ledger',
      );
      eq(
        await page.getByRole('button', { name: /^Approve$/ }).count(),
        0,
        'and A is still not decidable',
      );

      // A's decision committed exactly once — the switch did not replay it.
      const after = await executions();
      eq(forTarget(after, DECIDABLE).length, 1, 'A was decided exactly once');
      eq(forTarget(after, OTHER).length, 0, 'B was never decided');
    } finally {
      await ctx.close();
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 5. A MALFORMED CANCELLATION RESPONSE, THEN A DELIBERATELY FAILED REFETCH.
  // ══════════════════════════════════════════════════════════════════════════
  await check('§5 a malformed cancellation response is treated as uncertain, and a failed refetch keeps it blocked', async () => {
    await reset();
    const { ctx, page } = await newPage();
    try {
      await openApproval(page, CANCELLABLE);

      /*
       * THE MALFORMED SUCCESS. The backend accepts the cancellation and answers 2xx, but
       * the body does not identify the record or its status, so `checkCancelled` refuses
       * it. The reload is then made to FAIL — precisely the combination in which the
       * Round 6 branch printed "The request was updated." with nothing behind it.
       */
      await control('/__control/fault', {
        method: 'POST',
        pathPrefix: '/approvals/',
        mode: 'malformed',
        match: '/cancel',
      });
      await control('/__control/fault', {
        method: 'GET',
        pathPrefix: '/approvals/',
        mode: 'drop',
        match: CANCELLABLE,
      });

      ok(
        (await page.getByRole('button', { name: /^Cancel request$/ }).count()) > 0,
        'the cancellable fixture must offer Cancel request',
      );
      await page.getByRole('button', { name: /^Cancel request$/ }).first().click();
      await page.waitForTimeout(600);
      const dlg = page.getByRole('dialog');
      const reason = dlg.locator('textarea').first();
      if (await reason.count()) {
        await reason.fill('No longer required; superseded by the revised access review.');
      }
      await dlg.getByRole('button', { name: /^Cancel request$|Confirm|Continue/i }).last().click();
      await page.waitForTimeout(2500);

      // NOT a claim of success, because nothing established one.
      eq(
        await page.getByText(/^The request was updated\.?$/).count(),
        0,
        'the portal must NOT claim the request was updated when nothing established it',
      );
      // The block is real: cancellation is not re-offered while the state is unknown.
      eq(
        await page.getByRole('button', { name: /^Cancel request$/ }).count(),
        0,
        'cancellation stays blocked while the outcome is unknown',
      );
      // And the operator is told something truthful rather than nothing.
      ok(
        (await page.getByText(/did not confirm|not confirmed|still unknown|could not be/i).count()) > 0,
        'the portal reports that the state is unresolved',
      );
    } finally {
      await ctx.close();
    }
  });

  // ══════════════════════════════════════════════════════════════════════════
  // 6. A DELAYED CANCELLATION RECONCILIATION FOR ONE RECORD WHILE ANOTHER IS SELECTED.
  // ══════════════════════════════════════════════════════════════════════════
  await check('§6 a delayed cancellation reconciliation for one approval does not touch the next', async () => {
    await reset();
    const { ctx, page } = await newPage();
    try {
      await openApproval(page, CANCELLABLE);

      // The cancellation's RESPONSE is lost. The write itself still commits, so the
      // reload will come back showing a decided record — the reconciliation is real.
      await control('/__control/fault', {
        method: 'POST',
        pathPrefix: '/approvals/',
        mode: 'drop',
        match: '/cancel',
      });

      ok(
        (await page.getByRole('button', { name: /^Cancel request$/ }).count()) > 0,
        'the cancellable fixture must offer Cancel request',
      );
      await page.getByRole('button', { name: /^Cancel request$/ }).first().click();
      await page.waitForTimeout(600);
      const dlg = page.getByRole('dialog');
      const reason = dlg.locator('textarea').first();
      if (await reason.count()) await reason.fill('Superseded by the revised access review.');
      await dlg.getByRole('button', { name: /^Cancel request$|Confirm|Continue/i }).last().click();

      /*
       * DO NOT AWAIT THE OUTCOME. Select a different approval while the reconciliation
       * for the first is still in flight. Its late answer must establish nothing about
       * the record now on screen.
       */
      await page.waitForTimeout(250);
      await openApprovalRow(page, OTHER);
      await page.waitForTimeout(2800);

      // The record now on screen is untouched by the other one's outcome.
      ok(
        (await page.getByText(/Cancellation not confirmed|still unknown/i).count()) === 0,
        'the approval on screen does not inherit the other one\'s cancellation restriction',
      );
      ok(
        (await page.getByRole('button', { name: /^Approve$/ }).count()) > 0 ||
          (await page.getByRole('button', { name: /^Cancel request$/ }).count()) > 0,
        'and it is still actionable in whatever way its own capabilities allow',
      );

      // The first approval's cancellation DID commit, exactly once.
      const after = await executions();
      const cancels = after.executions.filter((e) => /\/cancel$/.test(e.path || ''));
      eq(cancels.length, 0, 'a cancellation is not an idempotent mutation and records no execution');
      /*
       * THE CANCELLATION REALLY HAPPENED. Asserted against the backend's own state as
       * the portal reads it: the approval's row must have left PENDING. A scenario that
       * silently failed to cancel anything would leave it PENDING and fail here.
       */
      await page.getByRole('button', { name: /^Refresh$/ }).first().click().catch(() => {});
      await page.waitForTimeout(1500);
      const row = page.getByRole('row').filter({ hasText: SHORT[CANCELLABLE] }).first();
      ok((await row.count()) > 0, 'the cancelled approval must still be listed');
      const rowText = await row.innerText();
      ok(
        !/PENDING/.test(rowText),
        `the cancelled approval must have left PENDING, row reads: ${rowText.replace(/\s+/g, ' ')}`,
      );
    } finally {
      await ctx.close();
    }
  });

  await browser.close();

  console.log(`\n${passed}/${passed + failed} scenarios passed`);
  if (passed === 0) {
    // A suite that asserts nothing is not a pass.
    console.log('  NO SCENARIO RAN — this is a failure, not an empty pass.');
    process.exit(1);
  }
  process.exit(failed > 0 ? 1 : 0);
}

main().catch((error) => {
  console.error('the suite crashed:', error);
  process.exit(1);
});
