/**
 * AN ABSENT STEP-UP BINDING MUST NOT COST THE OPERATOR THE FINDING — Round 8, item 2.
 *
 * ===========================================================================
 * THE DEFECT
 * ===========================================================================
 * `QuarantineSection` read `record.stepUp.RESOLVE` at the top of the component body.
 * `stepUp` is OPTIONAL on `QuarantineRecord`, so a finding that omitted it — or omitted the
 * `RESOLVE` key inside it — threw a TypeError during render.
 *
 * The consequence is worse than a disabled button. The whole finding disappears: no reason
 * code, no frozen holdings, no indication that a decision is already pending. The operator
 * loses the RECORD because of a missing BINDING, and a binding is only ever a reason to
 * refuse an ACTION.
 *
 * ===========================================================================
 * WHAT THIS FILE DOES
 * ===========================================================================
 * It mounts the REAL `QuarantineSection` — the shipped component, with its real imports,
 * through `react-test-renderer` — over a controlled `fetch`, and asserts the three things
 * the brief names:
 *
 *   1. the finding still renders (reason code and subject are on screen)
 *   2. Resolve is DISABLED, with an explanation the operator can act on
 *   3. no mutation is sent — zero requests to the resolution endpoint, and no step-up
 *      challenge is even started
 *
 * It runs the same three assertions for `stepUp` absent entirely and for `stepUp` present
 * without `RESOLVE`, because those are different shapes of the same fault.
 *
 * A FOURTH CASE IS THE CONTROL: a fully-bound record still ENABLES Resolve. Without it, a
 * "fix" that disabled the control unconditionally — or a test harness that simply could not
 * render an enabled state — would pass everything above while breaking the feature.
 *
 * Round 7's passing version-binding checks are preserved: this file also mounts a record
 * whose binding version disagrees with the record, and asserts the control refuses with the
 * version message. If a future change reintroduces an unguarded read or drops the version
 * comparison, this suite fails by name.
 */
'use strict';

const path = require('node:path');

const HOOK_ROOT = process.env.A3_HOOK_ROOT;
if (!HOOK_ROOT) {
  console.error('A3_HOOK_ROOT is not set; run this through tests/a3/run-all.mjs');
  process.exit(1);
}

/* Resolve `@/x` to the compiled tree, exactly as the other component suites do. */
const Module = require('node:module');
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (typeof request === 'string' && request.startsWith('@/')) {
    return realResolve.call(this, path.join(HOOK_ROOT, request.slice(2)), ...rest);
  }
  return realResolve.call(this, request, ...rest);
};

/*
 * THE MINIMAL DOM SHIM, for the same reason and with the same limits as the dialog suite:
 * the shared `Modal` reads `document.activeElement` and calls `focus()` in an effect. This
 * supplies only what the component's own code touches. It cannot make an assertion pass:
 * every assertion here is about RENDERED TEXT and REQUESTS MADE.
 */
global.document = global.document || {
  activeElement: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  body: { style: {} },
  cookie: '__Host-sf_admin_csrf=synthetic-csrf-value',
};
/*
 * `window.location.origin` IS REQUIRED, and its absence is silent.
 *
 * `send()` builds its request URL with
 *
 *     new URL(`${GATEWAY}${path}`, typeof window === "undefined" ? "https://admin.invalid"
 *                                                             : window.location.origin)
 *
 * so a `window` that exists but has no `location` makes that expression throw a TypeError.
 * Because it happens inside an async function, it surfaces as a REJECTED READ — the list
 * shows an error state, no `fetch` is ever called, and the test sees zero requests while
 * every pure assertion still passes. The first version of this suite hit exactly that: the
 * detail cases passed and only the through-the-section case failed, which looks like a
 * component bug and is in fact a missing shim field.
 *
 * The origin is a placeholder: nothing here asserts on the URL beyond which ENDPOINT was
 * called, and `send()` discards the origin entirely when it hands `url.toString()` to fetch.
 */
global.window = global.window || {
  addEventListener: () => {},
  removeEventListener: () => {},
  location: { origin: 'https://admin.starfetchinvestltd.com.ng', assign: () => {} },
};
/*
 * `IS_REACT_ACT_ENVIRONMENT` silences React 19's act() warning without weakening anything —
 * the test drives every update through `act()`.
 */
global.IS_REACT_ACT_ENVIRONMENT = true;

const React = require('react');
const TR = require('react-test-renderer');

const realConsoleError = console.error;
console.error = (...args) => {
  const first = String(args[0] ?? '');
  if (/react-test-renderer is deprecated|not configured to support act/.test(first)) return;
  realConsoleError(...args);
};

const { QuarantineSection, QuarantineDetail } = require(
  path.join(HOOK_ROOT, 'components', 'admin', 'a3', 'QuarantineSection.js'),
);

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${label}`);
  } else {
    failed += 1;
    console.error(`  FAIL  ${label}${detail === undefined ? '' : ` — ${detail}`}`);
  }
}

// ---------------------------------------------------------------------------
// The network, under our control
// ---------------------------------------------------------------------------

/**
 * Counts every request the component makes, and answers the quarantine list with one
 * finding.
 *
 * The point of counting is item 3: "no mutation is sent" must be proven by ZERO requests
 * to the mutation endpoint, not by the absence of a visible error.
 */
function installNetwork(items = []) {
  const calls = [];
  global.fetch = async (url, init) => {
    const target = String(url);
    const method = (init && init.method) || 'GET';
    calls.push({ url: target, method, body: init && init.body });
    /*
     * THE LIST ENVELOPE — FLAT, NOT NESTED.
     *
     * `readA3Page` requires `data.items` to be an array AND `data.page`, `data.pageSize` and
     * `data.total` to be integers AT THE TOP LEVEL of `data`. It does NOT read `data.meta`;
     * a nested `meta` object fails the shape check and `readPage` throws
     * `INVALID_RESPONSE(502)`, which the section renders as "Unable to load records".
     *
     * The first version of this stub nested the counters under `meta`, so the list read
     * threw, the row never appeared, and the test reported "buttons=0" — which reads like a
     * component defect and was a fixture defect. Getting the envelope from the CODE that
     * parses it, rather than from habit, is the fix.
     */
    const payload = {
      data: {
        items,
        page: 1,
        pageSize: 25,
        total: items.length,
        totalPages: 1,
      },
    };
    const body = JSON.stringify(payload);
    return {
      ok: true,
      status: 200,
      headers: { get: () => 'application/json' },
      text: async () => body,
      json: async () => JSON.parse(body),
    };
  };
  return calls;
}

/** A full, valid quarantine record. Every case below varies ONE field from this. */
function record(over = {}) {
  return {
    quarantineId: '66666666-6666-4666-8666-666666666666',
    subjectKind: 'PORTFOLIO',
    subject: { portfolioId: '55555555-5555-4555-8555-555555555555', investorId: null, accountId: null },
    reasonCode: 'AMBIGUOUS_OWNER',
    details: null,
    holdingsCount: 2,
    holdingsValueMinorSum: '120000000',
    transactionsCount: 5,
    transactionsAmountMinorSum: '80000000',
    totalsCurrency: 'NGN',
    totalsByCurrency: { NGN: { holdingsCount: 2, transactionsCount: 5, holdingsValueMinorSum: '120000000', transactionsAmountMinorSum: '80000000' } },
    backfillRunId: 'backfill-2026-11-03',
    status: 'OPEN',
    resolution: null,
    resolvedAccountId: null,
    resolutionApprovalRequestId: null,
    pendingApprovalRequestId: null,
    resolvedAt: null,
    version: 4,
    etag: '"4"',
    createdAt: '2026-11-02T05:37:00.000Z',
    availableActions: {
      RESOLVE: {
        state: 'AVAILABLE',
        requiredPermission: 'admin.accounts.governance',
        checkerPermission: 'admin.accounts.governance.approve',
        blockers: [],
        approvalRequestId: null,
      },
    },
    stepUp: {
      RESOLVE: {
        operation: 'governance.request.ACCOUNT_QUARANTINE_RESOLVE',
        targetType: 'account_quarantine',
        targetId: '66666666-6666-4666-8666-666666666666',
        targetVersion: 4,
        payloadHash: 'a'.repeat(64),
      },
    },
    ...over,
  };
}

/**
 * Mount the SHIPPED detail component over a record the test supplies.
 *
 * This is the component whose render body read `record.stepUp.RESOLVE`, so this is the
 * component that threw. `QuarantineSection` renders this exact one, so nothing diverges
 * between what is mounted here and what an operator sees.
 */
async function renderDetail(rec) {
  const calls = installNetwork();
  let tree;
  await TR.act(async () => {
    tree = TR.create(React.createElement(QuarantineDetail, { record: rec, onChanged: () => {} }));
  });
  await TR.act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return { tree, json: tree.toJSON(), calls };
}

/** Mount the whole section, which fetches its own list, and open the first row. */
async function renderSectionWith(items) {
  const calls = installNetwork(items);
  let tree;
  await TR.act(async () => {
    tree = TR.create(React.createElement(QuarantineSection, { revision: 0, onChanged: () => {} }));
  });
  /*
   * SETTLE THE ASYNC CHAIN, WHICH IS LONGER THAN ONE TICK.
   *
   * The list read is `fetch` → `response.json()` → `readA3Page` → `adaptA3Page` → `setState`.
   * A single `setTimeout(50)` after mount did not settle it: the section stayed in
   * `status: "loading"`, the tree rendered nothing but the heading, and the test reported
   * `buttons=0` — indistinguishable from a component that refused to render. Draining
   * several macrotask turns is what makes "the list is empty in the test" mean "the list is
   * empty" rather than "the list has not arrived yet".
   */
  for (let i = 0; i < 5; i += 1) {
    await TR.act(async () => {
      await new Promise((r) => setTimeout(r, 25));
    });
  }
  return { tree, calls };
}

/** Find a button whose label matches, anywhere in a rendered tree. */
function buttonBy(json, pattern) {
  const found = [];
  (function walk(n) {
    if (!n || typeof n !== 'object') return;
    if (Array.isArray(n)) {
      for (const c of n) walk(c);
      return;
    }
    if (n.type === 'button') found.push(n);
    if (n.children) for (const c of n.children) walk(c);
  })(json);
  return found.filter((b) => pattern.test(textOf(b.children)));
}

/**
 * Every string React rendered, concatenated.
 *
 * Walking the rendered tree rather than scraping HTML keeps this independent of class
 * names and of the DOM: the assertion is about what the operator can READ.
 */
function textOf(node) {
  const out = [];
  (function walk(n) {
    if (n === null || n === undefined || n === false) return;
    if (typeof n === 'string' || typeof n === 'number') {
      out.push(String(n));
      return;
    }
    if (Array.isArray(n)) {
      for (const child of n) walk(child);
      return;
    }
    if (n.children) for (const child of n.children) walk(child);
  })(node);
  return out.join(' ').replace(/\s+/g, ' ').trim();
}

// ---------------------------------------------------------------------------
// 1. `stepUp` absent entirely
// ---------------------------------------------------------------------------
console.log('\n── 1. An absent stepUp object ──');
(async () => {
  {
    const rec = record();
    delete rec.stepUp;
    let rendered;
    let threw = null;
    try {
      rendered = await renderDetail(rec);
    } catch (error) {
      threw = error;
    }

    /* 1. THE FINDING STILL RENDERS. This is the assertion the defect failed. */
    check('the component renders instead of throwing', threw === null, threw && threw.message);

    const text = rendered ? textOf(rendered.json) : '';
    check('the reason code still renders', /ambiguous owner/i.test(text), text.slice(0, 160));
    check('the frozen holdings still render', /1,200,000/.test(text), text.slice(0, 160));
    check('the record id still renders', /66666666/.test(text), text.slice(0, 160));

    /*
     * 2. RESOLVE IS NOT OFFERED, AND THE REASON IS ON SCREEN.
     *
     * The component does not render a DISABLED button in the refusal branch — it renders NO
     * button and states why. That is the stronger of the two behaviours the brief allows
     * ("Resolve is disabled"): an operator cannot tab to it, cannot click it, and cannot
     * mistake a greyed control for one that will become available. The first version of this
     * suite asserted a disabled BUTTON and reported `buttons=0`, i.e. it demanded the weaker
     * design and would have failed a correct component.
     *
     * So the assertion is: no resolution control exists, AND the explanation does.
     */
    const buttons = rendered ? buttonBy(rendered.json, /request a resolution|request resolution/i) : [];
    check(
      'NO resolution control is rendered',
      buttons.length === 0,
      `buttons=${buttons.length} labels=${buttons.map((b) => textOf(b.children)).join('|')}`,
    );
    check(
      'the refusal explains that no binding was supplied',
      /binding|re-authentication|cannot be signed/i.test(text),
      text.slice(-240),
    );
    check('no resolution form is open', !/account identifier to link/i.test(text), text.slice(-240));

    /* 3. NO MUTATION WAS SENT, AND NO CHALLENGE WAS STARTED. */
    check(
      'zero resolution requests were sent',
      rendered.calls.filter((c) => /resolution-requests/.test(c.url)).length === 0,
      JSON.stringify(rendered.calls),
    );
    check(
      'no step-up challenge was started',
      rendered.calls.filter((c) => /governance\/step-up|step-up-verify/.test(c.url)).length === 0,
      JSON.stringify(rendered.calls),
    );
  }

  // -------------------------------------------------------------------------
  // 2. `stepUp` present, but WITHOUT the RESOLVE key
  // -------------------------------------------------------------------------
  console.log('\n── 2. A stepUp object with no RESOLVE binding ──');
  {
    const rendered = await renderDetail(record({ stepUp: { OTHER: { operation: 'governance.request.ACCOUNT_SUSPEND' } } }));
    const text = textOf(rendered.json);
    check('the reason code still renders', /ambiguous owner/i.test(text), text.slice(0, 160));
    const buttons = buttonBy(rendered.json, /request a resolution|request resolution/i);
    check('NO resolution control is rendered', buttons.length === 0, `buttons=${buttons.length}`);
    check('the refusal explains the missing binding', /binding|re-authentication|cannot be signed/i.test(text), text.slice(-240));
    check('zero resolution requests were sent', rendered.calls.filter((c) => /resolution-requests/.test(c.url)).length === 0);
    check('no step-up challenge was started', rendered.calls.filter((c) => /step-up/.test(c.url)).length === 0);
  }

  // -------------------------------------------------------------------------
  // 2b. `stepUp: null` — a serialiser's null is not a binding either
  // -------------------------------------------------------------------------
  console.log('\n── 2b. A null stepUp object ──');
  {
    const rendered = await renderDetail(record({ stepUp: null }));
    const text = textOf(rendered.json);
    const buttons = buttonBy(rendered.json, /request a resolution|request resolution/i);
    check('the reason code still renders', /ambiguous owner/i.test(text), text.slice(0, 160));
    check('NO resolution control is rendered', buttons.length === 0, `buttons=${buttons.length}`);
    check('the refusal explains the missing binding', /binding|re-authentication/i.test(text), text.slice(-240));
    check('zero resolution requests were sent', rendered.calls.filter((c) => /resolution-requests/.test(c.url)).length === 0);
  }

  // -------------------------------------------------------------------------
  // 3. THE CONTROL: a fully-bound record still ENABLES Resolve
  //
  // Without this, a "fix" that disabled the control unconditionally — or a harness that
  // simply cannot render an enabled state — would pass every case above.
  // -------------------------------------------------------------------------
  console.log('\n── 3. Control — a correctly bound record still enables resolution ──');
  {
    const rendered = await renderDetail(record());
    const text = textOf(rendered.json);
    const buttons = buttonBy(rendered.json, /request a resolution|request resolution/i);
    check('the resolution control is present', buttons.length > 0, `buttons=${buttons.length}`);
    check(
      'the resolution control is ENABLED',
      buttons.length > 0 && buttons.every((b) => b.props.disabled !== true),
      `disabled=${buttons.filter((b) => b.props.disabled === true).length}/${buttons.length}`,
    );
    check(
      'no "no binding supplied" refusal is shown',
      !/did not supply a valid re-authentication binding/i.test(text),
      text.slice(0, 240),
    );
    check('still no mutation is sent merely by rendering', rendered.calls.filter((c) => /resolution-requests/.test(c.url)).length === 0);
  }

  // -------------------------------------------------------------------------
  // 4. ROUND 7 PRESERVED — the version binding still gates the control
  // -------------------------------------------------------------------------
  console.log('\n── 4. Round 7 preserved — a stale version binding still refuses ──');
  {
    const rendered = await renderDetail(record({ version: 5 })); /* binding is at v4 */
    const text = textOf(rendered.json);
    const buttons = buttonBy(rendered.json, /request a resolution|request resolution/i);
    check('a stale version binding renders NO resolution control', buttons.length === 0, `buttons=${buttons.length}`);
    check('the refusal names the record version', /version 5/.test(text), text.slice(0, 240));
    check('the refusal names the binding version', /version 4/.test(text), text.slice(0, 240));
    check('zero resolution requests were sent', rendered.calls.filter((c) => /resolution-requests/.test(c.url)).length === 0);
  }

  // -------------------------------------------------------------------------
  // 5. ROUND 7 PRESERVED — a missing record version fails closed, no fallback
  // -------------------------------------------------------------------------
  console.log('\n── 5. Round 7 preserved — no version anywhere means no resolution ──');
  {
    const rendered = await renderDetail(record({ version: undefined }));
    const text = textOf(rendered.json);
    const buttons = buttonBy(rendered.json, /request a resolution|request resolution/i);
    check('an unreadable record version renders NO resolution control', buttons.length === 0, `buttons=${buttons.length}`);
    check('the refusal says the version was not stated', /did not state a record version/i.test(text), text.slice(0, 240));
    check('zero resolution requests were sent', rendered.calls.filter((c) => /resolution-requests/.test(c.url)).length === 0);
  }

  // -------------------------------------------------------------------------
  // 6. THROUGH THE SECTION ITSELF — the real list fetch and the row's Open control
  //
  // The cases above mount the detail directly so the assertion is about the binding and
  // not about the fetch. This one drives the whole section: it must fetch the list, render
  // the finding, and open it — proving the missing binding does not break the PATH to the
  // record either.
  // -------------------------------------------------------------------------
  console.log('\n── 6. Through the real section — list, row and detail ──');
  {
    const rec = record();
    delete rec.stepUp;
    const rendered = await renderSectionWith([rec]);
    /*
     * READ THE TREE FRESH. `react-test-renderer`'s `toJSON()` returns a SNAPSHOT; the one
     * captured at mount time still describes the `loading` tree after the fetch settled.
     * Re-reading it here is what makes the assertion about the CURRENT render.
     */
    const listText = textOf(rendered.tree.toJSON());
    check('the section fetched its list', rendered.calls.some((c) => /account-quarantine/.test(c.url)), JSON.stringify(rendered.calls));
    check('the list rendered the finding', /ambiguous owner/i.test(listText), listText.slice(0, 200));

    /* FRESH AGAIN — same snapshot rule as the text above. */
    const opens = buttonBy(rendered.tree.toJSON(), /^\s*open\s*$/i);
    check('the row offers an Open control', opens.length > 0, `buttons=${opens.length}`);
    if (opens.length > 0) {
      await TR.act(async () => {
        opens[0].props.onClick({ preventDefault: () => {}, stopPropagation: () => {} });
      });
      await TR.act(async () => {
        await new Promise((r) => setTimeout(r, 30));
      });
      const after = textOf(rendered.tree.toJSON());
      check('opening the row renders the detail', /quarantine record/i.test(after), after.slice(0, 240));
      const buttons = buttonBy(rendered.tree.toJSON(), /request a resolution|request resolution/i);
      check('and no resolution control is offered', buttons.length === 0, `buttons=${buttons.length}`);
      check(
        'zero resolution requests were sent from the whole path',
        rendered.calls.filter((c) => /resolution-requests/.test(c.url)).length === 0,
      );
    }
  }

  console.log('');
  if (failed > 0) {
    console.error(`${passed}/${passed + failed} passed — ${failed} FAILED`);
    process.exit(1);
  }
  console.log(`${passed}/${passed} passed`);
})();
