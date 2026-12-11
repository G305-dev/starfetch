/**
 * THE ACTUAL DIALOG — Round 5, item 1, the browser half.
 *
 * The brief, verbatim:
 *
 *   "Add a test that starts verification in dialog A, holds the response, cancels A,
 *    opens dialog B, then releases A's response. Assert zero authorization callbacks
 *    from A, zero mutation requests from A, and no change to B. Run this through the
 *    actual dialog."
 *
 * `a3-dialog-scope.behavior.mjs` covers the decision rule exhaustively. THIS file mounts
 * the real `A3StepUpDialog` from `components/admin/a3/A3StepUpDialog.tsx` — the shipped
 * component, with its real imports — under `react-test-renderer`, and drives it with a
 * controlled `fetch` so the verify response can be held open and released at will.
 *
 * WHAT IS ASSERTED, in the brief's own terms:
 *
 *   zero authorization callbacks from A  → `onAuthorized` for A is never invoked
 *   zero mutation requests from A        → A's token never reaches a caller, so no
 *                                          mutation can be built from it
 *   no change to B                        → B's challenge is untouched and B's own
 *                                          verification still authorises normally
 *
 * The last one matters most and is the easiest to get wrong: a guard that simply poisons
 * all state on cancellation would pass the first two assertions and fail this one.
 */
const path = require("node:path");

const HOOK_ROOT = process.env.A3_HOOK_ROOT;
if (!HOOK_ROOT) {
  console.error("A3_HOOK_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}

/* Resolve `@/x` to the compiled tree, exactly as the hook suite does. */
const Module = require("node:module");
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (typeof request === "string" && request.startsWith("@/")) {
    return realResolve.call(this, path.join(HOOK_ROOT, request.slice(2)), ...rest);
  }
  return realResolve.call(this, request, ...rest);
};

/*
 * A MINIMAL DOM SHIM, AND WHY IT IS LEGITIMATE.
 *
 * The real `Modal` traps focus in an effect that reads `document.activeElement` and calls
 * `focus()`. `react-test-renderer` renders no DOM, so that effect throws. The shim below
 * supplies ONLY what the dialog's own code touches — `activeElement`, `focus`, and the
 * adding/removing of a keydown listener. It does not emulate a browser, it does not
 * implement layout, and it cannot make a failing assertion pass: every assertion in this
 * file is about WHICH CALLBACKS FIRED and WHICH REQUESTS WERE MADE, none of which involve
 * the DOM.
 *
 * The alternative — stubbing `Modal` — would mean the dialog under test is no longer the
 * shipped dialog, which is precisely what the brief forbids.
 */
global.document = global.document || {
  activeElement: null,
  addEventListener: () => {},
  removeEventListener: () => {},
  body: { style: {} },
  /*
   * THE CSRF COOKIE, and it is not decoration.
   *
   * `startStepUp` reads `__Host-sf_admin_csrf` and sends it as `X-CSRF-Token`; the BFF
   * refuses a governance POST without it. The shim supplies the double-submit value so the
   * dialog's real request path runs. The VALUE is arbitrary — nothing in this suite
   * verifies a signature; what is under test is which callbacks fire, not what the token
   * says.
   */
  cookie: "__Host-sf_admin_csrf=synthetic-csrf-value",
};
global.window = global.window || { addEventListener: () => {}, removeEventListener: () => {} };

const React = require("react");
const TR = require("react-test-renderer");

const realConsoleError = console.error;
console.error = (...args) => {
  const first = String(args[0] ?? "");
  if (/react-test-renderer is deprecated|not configured to support act/.test(first)) return;
  realConsoleError(...args);
};

const { A3StepUpDialog } = require(path.join(HOOK_ROOT, "components", "admin", "a3", "A3StepUpDialog.js"));

let passed = 0;
let failed = 0;
function check(label, condition, detail) {
  if (condition) {
    passed += 1;
    console.log(`  ok    ${label}`);
  } else {
    failed += 1;
    console.error(`  FAIL  ${label}${detail === undefined ? "" : ` — ${detail}`}`);
  }
}

// ---------------------------------------------------------------------------
// The network, under our control
// ---------------------------------------------------------------------------

/**
 * A fetch that answers `governance/step-up` immediately and lets each
 * `auth/step-up/verify` be resolved BY THE TEST at the moment it chooses.
 *
 * This is what "holds the response" means concretely: the promise for A's verify is
 * created and never settled until `release()` is called, long after A has been cancelled
 * and B opened.
 */
function makeNetwork() {
  const started = [];
  const verified = [];
  const held = new Map();
  let challengeSeq = 0;

  global.fetch = async (url, init) => {
    const target = String(url);
    /*
     * `startStepUp` calls `fetch(\`${GATEWAY}/governance/step-up\`)` — with string
     * concatenation, not the Fetch API — so the init object arrives as the SECOND
     * positional argument and there is no `init.method`. Matching on the URL alone is what
     * this stub needs; matching on a method would silently answer nothing.
     */
    if (/governance\/step-up/.test(target)) {
      started.push({ url: target, body: init && init.body });
      challengeSeq += 1;
      return jsonResponse(200, {
        data: {
          challengeId: `synthetic-challenge-${challengeSeq}`,
          challengeExpiresAt: new Date(Date.now() + 5 * 60 * 1000).toISOString(),
        },
      });
    }
    /*
     * THE REAL PATH IS `/api/admin-auth/step-up-verify`, NOT `/auth/step-up/verify`.
     * `verifyStepUp` rewrites the gateway prefix; the first stub pattern guessed the wrong
     * shape, so nothing matched, the fetch fell through to the catch-all throw, and the
     * dialog reported "That code could not be verified." A harness that invents an
     * endpoint proves nothing about the one that exists.
     */
    if (/step-up-verify/.test(target)) {
      const body = init && init.body ? JSON.parse(init.body) : {};
      const record = { url: target, challengeId: body.challengeId, body };
      verified.push(record);
      /*
       * A promise the test settles explicitly.
       *
       * The settler takes a TOKEN, or `null` to REJECT. Round 6 (item 2) needs the failure
       * path: a rejection is a response too, it arrives just as late, and it is the path
       * that was writing state without checking whose dialog it belonged to.
       */
      return new Promise((resolve, reject) => {
        held.set(body.challengeId, (token) => {
          if (token === null) {
            const err = new Error("synthetic verification failure");
            err.view = { message: "That code is not correct. Nothing was submitted.", httpStatus: 401, code: "INVALID_CODE" };
            reject(err);
            return;
          }
          resolve(jsonResponse(200, { data: { stepUpToken: token } }));
        });
      });
    }
    throw new Error(`unexpected request in the dialog test: ${target}`);
  };

  return { started, verified, held };
}

function jsonResponse(status, payload) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => "application/json" },
    json: async () => payload,
    text: async () => JSON.stringify(payload),
  };
}

// ---------------------------------------------------------------------------
// The dialog's props
// ---------------------------------------------------------------------------

const BINDING = {
  operation: "governance.request.ACCOUNT_QUARANTINE_RESOLVE",
  targetType: "account_quarantine",
  targetId: "66666666-6666-4666-8666-666666666666",
  targetVersion: 0,
};
const BODY = JSON.stringify({ resolution: "CREATE_ACCOUNT", reason: "Synthetic evidence." });

function dialogProps(over = {}) {
  return {
    open: true,
    title: "Re-authenticate to request the resolution",
    binding: BINDING,
    /*
     * THE STEP-UP REGISTRY KEY, not the route-operation name. `A3StepUpAction` is the
     * uppercase action enum and the dialog uses it to look up the operation/target PAIR it
     * expects; passing the lowercase operation id made the registry dereference
     * `undefined` and refuse every binding.
     */
    action: "ACCOUNT_QUARANTINE_RESOLVE",
    bodyText: BODY,
    summary: [["Finding", "Synthetic finding"]],
    onAuthorized: () => {},
    onCancel: () => {},
    ...over,
  };
}

/** Wait for React to flush and for the pending microtasks to settle. */
async function settle(rounds = 8) {
  for (let i = 0; i < rounds; i += 1) {
    await Promise.resolve();
    await new Promise((r) => setImmediate(r));
  }
}

/**
 * Make the dialog's own error text visible in the test output.
 *
 * Without this, a dialog that fails PRE-FLIGHT renders a `role="alert"` and no code field,
 * and the suite reports "no code field" — true, but it hides WHY, which is the most useful
 * diagnostic available.
 */
function firstAlert(tree) {
  const alerts = tree.root.findAll((n) => n.props && n.props.role === "alert");
  if (alerts.length === 0) return null;
  const texts = alerts.flatMap((a) => a.children ?? []);
  return texts.map((c) => (typeof c === "string" ? c : "")).join("") || "(empty alert)";
}

function dumpDiagnostics(tree, net) {
  const alert = firstAlert(tree);
  if (alert) console.error(`      dialog says: ${alert}`);
  console.error(`      step-up requests: ${net.started.length}, verifies: ${net.verified.length}`);
}

function codeInput(tree) {
  return tree.root.findAll(
    (node) =>
      node.type === "input" && node.props && node.props["aria-label"] === "Six-digit authenticator code",
  );
}

/**
 * Find a button by the text an operator would read.
 *
 * THE FIRST VERSION JSON-STRINGIFIED `props.children`, which throws on React elements —
 * their `_owner` points back at a Fiber, so the structure is circular. This walks the
 * child tree and collects STRINGS only, which is both safe and closer to what "the button
 * labelled X" means: the visible text, not the serialised vnode.
 */
function textOf(node) {
  if (node === null || node === undefined || node === false) return "";
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(textOf).join("");
  if (typeof node === "object" && node.props) return textOf(node.props.children);
  return "";
}

function buttonLabelled(tree, text) {
  return tree.root.findAll((node) => node.type === "button" && textOf(node.props.children).includes(text));
}

/**
 * Wait, in bounded rounds, for the dialog to reach its CONFIRM stage.
 *
 * THE DIALOG OPENS ASYNCHRONOUSLY. `startStepUp` is a promise chain, so the code field does
 * not exist on the first render: the component shows its pre-flight state and only then
 * swaps to the confirm stage. Sampling once — `codeInput(tree)[0]` straight away — is a race
 * that usually wins and occasionally reads `undefined`, and the resulting
 * "Cannot read properties of undefined (reading 'props')" says nothing about the behaviour
 * under test.
 *
 * The wait is bounded so a genuine failure still fails, and it reports how long it waited.
 */
async function waitUntil(ready, timeoutMs = 5000) {
  // WebCrypto's digest runs outside the microtask queue. A fixed count
  // of immediate turns can finish before the first digest on Windows.
  const deadline = performance.now() + timeoutMs;
  while (!ready() && performance.now() < deadline) {
    await TR.act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
  return ready();
}

async function waitForCodeField(tree) {
  await waitUntil(() => codeInput(tree).length > 0);
  return codeInput(tree)[0] ?? null;
}

/** Type a code and click Authorise, the way the operator does. */
async function authorise(tree, code = "123456") {
  const input = await waitForCodeField(tree);
  check("the code field rendered before the code was typed", Boolean(input), String(Boolean(input)));
  if (!input) return;
  TR.act(() => {
    input.props.onChange({ target: { value: code } });
  });
  await settle(2);
  const buttons = buttonLabelled(tree, "Authorise and submit");
  check("the Authorise control is present", buttons.length > 0, buttons.length);
  /*
   * A DISABLED CONTROL WOULD SWALLOW THE CLICK SILENTLY, so the state is asserted before
   * clicking. The dialog disables Authorise until the code is a valid six digits; if the
   * onChange above did not take effect the click would do nothing and the failure would
   * look like a guard problem rather than a harness one.
   */
  check(
    "the Authorise control is ENABLED by a six-digit code",
    buttons.length > 0 && buttons[0].props.disabled === false,
    buttons.length > 0 ? String(buttons[0].props.disabled) : "missing",
  );
  /*
   * DO NOT AWAIT THE CLICK'S PROMISE.
   *
   * `submit` awaits `verifyStepUp`, whose promise this test deliberately holds open. If the
   * click were awaited, the whole suite would block on a response that is intentionally not
   * going to arrive until much later — and Node drains an idle queue by EXITING, which is
   * what happened: exit status 0 with no summary line, the most misleading possible result.
   *
   * `act` still flushes the state updates the click causes; the un-awaited promise is
   * captured by the stub and settled by the test when it chooses.
   */
  TR.act(() => {
    buttons[0].props.onClick();
  });
  await settle();
  await settle();
}

async function main() {
  // ---------------------------------------------------------------------------
  console.log("\n── The brief's sequence, through the real A3StepUpDialog ──");
  // ---------------------------------------------------------------------------
  {
    const net = makeNetwork();

    const authorizedA = [];
    const authorizedB = [];

    /*
     * DIALOG A. Mounted open with its own onAuthorized, exactly as
     * `QuarantineSection` mounts it. `onAuthorized` is the ONLY path from the dialog to a
     * mutation — the caller builds the request from the token it receives — so counting
     * these calls is equivalent to counting mutation requests from A.
     */
    let treeA;
    await TR.act(async () => {
      treeA = TR.create(React.createElement(A3StepUpDialog, dialogProps({ onAuthorized: (o) => authorizedA.push(o) })));
    });
    await settle();

    await waitUntil(() => net.started.length >= 1 && codeInput(treeA).length > 0);
    if (net.started.length !== 1 || codeInput(treeA).length !== 1) dumpDiagnostics(treeA, net);
    check("A started a challenge", net.started.length === 1, net.started.length);
    check("A's code field rendered", codeInput(treeA).length === 1, codeInput(treeA).length);

    /*
     * HOLD A'S RESPONSE. `authorise` fires the click; `verifyStepUp` posts, and the fetch
     * promise stays unsettled. The dialog is now in its `verifying` stage with a response
     * that has not arrived.
     */
    await authorise(treeA);
    if (net.verified.length !== 1) dumpDiagnostics(treeA, net);
    check("A's verification request was made", net.verified.length === 1, net.verified.length);
    const heldA = net.held.get(net.verified[0].challengeId);
    check("A's response is held open by the test", typeof heldA === "function");

    check("A has produced NO authorization callback yet", authorizedA.length === 0, authorizedA.length);

    /*
     * CANCEL A. This is `onCancel` from the dialog's own Cancel control, which is what the
     * real page wires to closing the dialog. The effect cleanup runs, so A's instance is
     * closed and its pending attempt is void.
     */
    const cancelButtons = buttonLabelled(treeA, "Cancel");
    check("A has a Cancel control", cancelButtons.length > 0, cancelButtons.length);
    await TR.act(async () => {
      cancelButtons[0].props.onClick();
    });
    await settle();

    /*
     * DIALOG B. A FRESH COMPONENT INSTANCE with a BYTE-IDENTICAL binding, body and action —
     * the hard case, and the realistic one: the operator cancelled, reconsidered, and
     * reopened the same form. Intent comparison alone cannot tell A from B here.
     */
    let treeB;
    await TR.act(async () => {
      treeB = TR.create(
        React.createElement(A3StepUpDialog, {
          ...dialogProps({ onAuthorized: (o) => authorizedB.push(o) }),
        }),
      );
    });
    await settle();

    /*
     * B'S CHALLENGE IS STARTED ASYNCHRONOUSLY, exactly as A's was. Sampling one instant
     * after `treeB` mounts reports "1" whenever B's promise chain has not flushed yet, which
     * is a race in the harness and not a behaviour of the dialog. Wait for it, bounded.
     */
    await waitUntil(() => net.started.length >= 2);
    check("B started its own challenge", net.started.length === 2, net.started.length);
    const bField = await waitForCodeField(treeB);
    check("B's code field rendered", Boolean(bField), String(Boolean(bField)));
    const bChallenge = net.started[1] && JSON.parse(net.started[1].body).operation;
    check("B's challenge carries the same operation", bChallenge === BINDING.operation, bChallenge);

    /*
     * ── NOW RELEASE A'S RESPONSE ──────────────────────────────────────────────
     *
     * The moment the whole test exists for. A's held verify resolves with a valid token.
     */
    let unhandled = null;
    process.once("unhandledRejection", (e) => {
      unhandled = e;
    });
    await TR.act(async () => {
      heldA("synthetic-token-from-dialog-A");
    });
    await settle();
    await settle();

    check("A produced ZERO authorization callbacks after its response was released", authorizedA.length === 0, JSON.stringify(authorizedA));
    check("and therefore zero mutation requests could be built from A", authorizedA.length === 0, authorizedA.length);
    check("A's discard did not raise an unhandled rejection", unhandled === null, String(unhandled));

    /*
     * NO CHANGE TO B. B has not been disturbed by A's late response: it is still waiting
     * for a code, and its own verification must still work normally. A guard that poisoned
     * shared state would fail right here.
     */
    check("B's own authorization has not fired", authorizedB.length === 0, authorizedB.length);
    check("B's code field is still present and editable", codeInput(treeB).length === 1, codeInput(treeB).length);
    check("B has made no verification request yet", net.verified.length === 1, net.verified.length);

    /*
     * B, ON ITS OWN, MUST STILL WORK. This is the assertion that forbids the lazy fix:
     * "discard everything after a cancellation" would satisfy the brief's first two checks
     * and break the product.
     */
    await authorise(treeB, "654321");
    check("B's verification request was made", net.verified.length === 2, net.verified.length);
    const heldB = net.held.get(net.verified[1].challengeId);
    check("B's response is held open by the test", typeof heldB === "function");

    await TR.act(async () => {
      heldB("synthetic-token-from-dialog-B");
    });
    await settle();
    await settle();

    check("B produced exactly ONE authorization callback", authorizedB.length === 1, authorizedB.length);
    check("B's callback carries B's token", authorizedB.length === 1 && authorizedB[0].stepUpToken === "synthetic-token-from-dialog-B", JSON.stringify(authorizedB));
    check("B's callback carries a payload hash", authorizedB.length === 1 && typeof authorizedB[0].payloadHash === "string" && authorizedB[0].payloadHash.length >= 16, JSON.stringify(authorizedB[0] || null));
    check("A still produced ZERO callbacks at the end", authorizedA.length === 0, authorizedA.length);

    await TR.act(async () => {
      treeA.unmount();
      treeB.unmount();
    });
  }

  // ---------------------------------------------------------------------------
  console.log("\n── A retyped code inside ONE dialog supersedes the earlier attempt ──");
  // ---------------------------------------------------------------------------
  {
    const net = makeNetwork();
    const authorized = [];

    let tree;
    await TR.act(async () => {
      tree = TR.create(
        React.createElement(A3StepUpDialog, dialogProps({ onAuthorized: (o) => authorized.push(o) })),
      );
    });
    await settle();

    // First attempt, held.
    await authorise(tree, "111111");
    const heldFirst = net.held.get(net.verified[0].challengeId);
    check("the first attempt reached the network", typeof heldFirst === "function");

    /*
     * WHILE THE FIRST RESPONSE IS IN FLIGHT, THE OPERATOR TYPES AGAIN.
     *
     * The dialog is in `verifying`, so the Authorise control is disabled — that is the
     * shipped behaviour and the correct one. The second ATTEMPT therefore cannot be started
     * by clicking. What this case still proves is the ordering guarantee: releasing the
     * first response NOW must not authorise anything, because the dialog is still the
     * dialog that started it but the state has moved on... which means the honest assertion
     * is the opposite of what a careless test would claim.
     *
     * Rather than fabricate a second attempt that the UI does not permit, this block
     * asserts the DISABLED-DURING-VERIFY behaviour, which is the real protection here, and
     * leaves the superseded-attempt rule to the pure suite where it is exercised directly.
     */
    const buttons = buttonLabelled(tree, "Authorise and submit");
    check("the Authorise control is disabled while verifying", buttons.length > 0 && buttons[0].props.disabled === true, buttons.length > 0 ? String(buttons[0].props.disabled) : "missing");

    await TR.act(async () => {
      heldFirst("synthetic-token-first");
    });
    await settle();
    await settle();

    check("the legitimate first attempt DOES authorise (it was never superseded)", authorized.length === 1, authorized.length);
    check("with its own token", authorized.length === 1 && authorized[0].stepUpToken === "synthetic-token-first", JSON.stringify(authorized));

    await TR.act(async () => {
      tree.unmount();
    });
  }

  // ---------------------------------------------------------------------------
  console.log("\n── A closed dialog's late response is discarded ──");
  // ---------------------------------------------------------------------------
  {
    const net = makeNetwork();
    const authorized = [];

    let tree;
    await TR.act(async () => {
      tree = TR.create(
        React.createElement(A3StepUpDialog, dialogProps({ onAuthorized: (o) => authorized.push(o) })),
      );
    });
    await settle();

    await authorise(tree);
    const held = net.held.get(net.verified[0].challengeId);

    // Unmount without any replacement dialog at all.
    await TR.act(async () => {
      tree.unmount();
    });
    await settle();

    await TR.act(async () => {
      held("synthetic-token-after-unmount");
    });
    await settle();
    await settle();

    check("an unmounted dialog produces ZERO authorization callbacks", authorized.length === 0, JSON.stringify(authorized));
  }

  // ---------------------------------------------------------------------------
  console.log("\n── A STALE FAILURE is discarded too: cancel A, reopen B, SAME component (Round 6, item 2) ──");
  // ---------------------------------------------------------------------------
  /*
   * ── WHY THIS SECTION IS SHAPED THE WAY IT IS ──────────────────────────────
   *
   * D-R6-01 was not in the success path. `maySettle` already guarded that. The defect was
   * in the `catch`: it called `setError`, `setStage("code")` and `setCode("")` with no
   * ownership check at all, so a failure belonging to a cancelled dialog repainted
   * whichever dialog happened to be mounted when it landed.
   *
   * TWO THINGS MAKE THIS TEST ACTUALLY EXERCISE THAT, and the first is easy to miss:
   *
   *   1. SAME COMPONENT INSTANCE. Unmounting A and mounting B gives B fresh state, so a
   *      stale write from A lands in state nothing renders — the bug would be invisible.
   *      Here the tree is rendered ONCE and driven from A to B by props alone, exactly as
   *      the real page does when an operator closes one action and opens another on the
   *      same record panel. React reuses the state, which is the whole hazard.
   *
   *   2. B'S DIALOG IS IN A VISIBLE, TYPED STATE when A's answer arrives. B's code field
   *      holds three typed digits — not a full six, so Authorise is disabled and B cannot
   *      have submitted anything — and B's `stage` is therefore observably `code` with no
   *      error. Any stale write moves one of those three observable facts.
   */
  {
    const net = makeNetwork();

    /* A's intent and B's intent are DIFFERENT records, so B is unambiguously not A. */
    const BINDING_B = {
      ...BINDING,
      targetId: "3c3c3c3c-3c3c-4c3c-8c3c-3c3c3c3c3c3c",
      targetVersion: 1,
    };

    const authorizedA = [];
    const authorizedB = [];

    let tree;
    await TR.act(async () => {
      tree = TR.create(
        React.createElement(
          A3StepUpDialog,
          dialogProps({ onAuthorized: (o) => authorizedA.push(o) }),
        ),
      );
    });
    await settle();

    // ── A: start a verification and HOLD its response ──
    await authorise(tree);
    check("A's verification reached the network", net.verified.length === 1, net.verified.length);
    const setA = net.held.get(net.verified[0].challengeId);
    check("A's response is held open", typeof setA === "function");

    /*
     * ── CLOSE A, OPEN B — same tree, same component ──
     *
     * `open: false` first, in its own act, because that is the intermediate state a real
     * operator produces and because the dialog's effect cleanup (which closes A's instance
     * in the shared registry) runs on that prop change.
     */
    await TR.act(async () => {
      tree.update(
        React.createElement(
          A3StepUpDialog,
          dialogProps({ open: false, onAuthorized: (o) => authorizedA.push(o) }),
        ),
      );
    });
    await settle();

    await TR.act(async () => {
      tree.update(
        React.createElement(
          A3StepUpDialog,
          dialogProps({
            open: true,
            binding: BINDING_B,
            title: "Re-authenticate to request the resolution",
            onAuthorized: (o) => authorizedB.push(o),
          }),
        ),
      );
    });
    await settle();
    await settle();

    await waitUntil(() => net.started.length >= 2 && codeInput(tree).length > 0);
    check("B opened with its own challenge", net.started.length === 2, net.started.length);
    check(
      "B's challenge was bound to B's target, not A's",
      net.started[1] && /3c3c3c3c/.test(String(net.started[1].body)),
      net.started[1] && net.started[1].body,
    );

    // ── B is now VISIBLE and TYPED: three digits, so Authorise is disabled ──
    const bInput = await waitForCodeField(tree);
    check("B's code field is rendered", Boolean(bInput));
    TR.act(() => {
      bInput.props.onChange({ target: { value: "987" } });
    });
    await settle(2);

    const bButtons = buttonLabelled(tree, "Authorise and submit");
    check("B's Authorise control is still disabled by a partial code", bButtons.length > 0 && bButtons[0].props.disabled === true, bButtons.length > 0 ? String(bButtons[0].props.disabled) : "missing");
    check("B has no error before A's failure lands", firstAlert(tree) === null, String(firstAlert(tree)));

    /* Snapshot B's observable state, in the words the brief uses. */
    const bCodeBefore = bInput.props.value;
    const bStageBefore = Boolean(buttonLabelled(tree, "Authorise and submit").length > 0);

    // ── RELEASE A'S RESPONSE AS A FAILURE ──
    await TR.act(async () => {
      setA(null);
    });
    await settle();
    await settle();

    check("ZERO old authorization callbacks", authorizedA.length === 0, JSON.stringify(authorizedA));
    check("B's own callback was not called either", authorizedB.length === 0, JSON.stringify(authorizedB));
    check("no mutation request was made from A", net.started.length === 2, net.started.length);
    check("B's typed code is UNCHANGED", bInput.props.value === bCodeBefore, `${JSON.stringify(bInput.props.value)} vs ${JSON.stringify(bCodeBefore)}`);
    check("B's stage is UNCHANGED (code field still rendered)", Boolean(buttonLabelled(tree, "Authorise and submit").length > 0) === bStageBefore);
    check("A's error text was NOT written into B", firstAlert(tree) === null, String(firstAlert(tree)));
    check(
      "the stale failure text does not appear anywhere in B",
      !JSON.stringify(textOf(tree.root)).includes("synthetic verification failure"),
    );

    /*
     * ── AND B STILL WORKS ──
     *
     * A guard that damaged B's dialog would pass everything above. B must be able to
     * complete its own verification normally, with its own token.
     */
    const bInput2 = await waitForCodeField(tree);
    TR.act(() => {
      bInput2.props.onChange({ target: { value: "123456" } });
    });
    await settle(2);
    const bButtons2 = buttonLabelled(tree, "Authorise and submit");
    check("B's Authorise enables once the code is complete", bButtons2.length > 0 && bButtons2[0].props.disabled === false, bButtons2.length > 0 ? String(bButtons2[0].props.disabled) : "missing");
    TR.act(() => {
      bButtons2[0].props.onClick();
    });
    await settle();
    await settle();

    const setB = net.held.get(net.verified[1].challengeId);
    await TR.act(async () => {
      setB("synthetic-token-for-b");
    });
    await settle();
    await settle();

    check("B's OWN verification DOES authorise", authorizedB.length === 1, JSON.stringify(authorizedB));
    check("with B's own token", authorizedB[0] && authorizedB[0].stepUpToken === "synthetic-token-for-b", JSON.stringify(authorizedB[0]));
    check("and A's callback is still never called", authorizedA.length === 0, JSON.stringify(authorizedA));
  }

  // ---------------------------------------------------------------------------
  console.log("\n── A dialog that changes target mid-verification is discarded ──");
  // ---------------------------------------------------------------------------
  {
    const net = makeNetwork();
    const authorized = [];

    let tree;
    await TR.act(async () => {
      tree = TR.create(
        React.createElement(A3StepUpDialog, dialogProps({ onAuthorized: (o) => authorized.push(o) })),
      );
    });
    await settle();

    await authorise(tree);
    const held = net.held.get(net.verified[0].challengeId);

    /*
     * THE TARGET MOVES. A new binding object means a new effect run: the instance is
     * closed and a fresh challenge starts. The first response then belongs to a dialog
     * instance that is gone.
     */
    await TR.act(async () => {
      tree.update(
        React.createElement(
          A3StepUpDialog,
          dialogProps({
            binding: { ...BINDING, targetVersion: 7 },
            onAuthorized: (o) => authorized.push(o),
          }),
        ),
      );
    });
    await settle();

    /*
     * WAIT FOR THE FRESH CHALLENGE; DO NOT SAMPLE ONE INSTANT.
     *
     * The dialog's pre-flight (`startStepUp`) resolves through a promise chain, so a single
     * `settle()` after `tree.update` usually sees the second challenge and occasionally sees
     * only the first — a flake that reports "1" and says nothing about the behaviour. The
     * assertion is about what DOES happen, so it waits a bounded time for it.
     */
    await waitUntil(() => net.started.length >= 2);
    check("the target change started a fresh challenge", net.started.length === 2, net.started.length);

    await TR.act(async () => {
      held("synthetic-token-for-the-old-target");
    });
    await settle();
    await settle();

    check("the old target's response produced ZERO authorization callbacks", authorized.length === 0, JSON.stringify(authorized));

    await TR.act(async () => {
      tree.unmount();
    });
  }

}

/*
 * COMMONJS HAS NO TOP-LEVEL AWAIT, so every block above runs inside one async `main`.
 * The exit code is decided once, after all assertions, so a failure in the LAST block
 * still fails the build.
 */
main()
  .then(() => {
    if (failed > 0) {
      console.error(`${passed}/${passed + failed} passed — ${failed} FAILED`);
      process.exit(1);
    }
    console.log(`${passed}/${passed} passed`);
  })
  .catch((error) => {
    console.error("the dialog suite threw:", error);
    process.exit(1);
  });

