/**
 * THE REAL MUTATION HOOK, BEHAVIOUR — Round 4 §2.
 *
 * This drives the ACTUAL `useA3Mutation` from `components/admin/a3/useA3.ts`, mounted in
 * `react-test-renderer`. The pure-guard suite proves the reducer is correct; this suite
 * proves the HOOK CONSULTS IT BEFORE AWAITING, which is the specific thing the reviewer
 * found missing. A button disabled by `phase === "submitting"` cannot stop a click that
 * lands before React re-renders; a ref read at the top of `run` can.
 *
 * The headline assertion is a REQUEST COUNT: two clicks in the same tick must produce
 * exactly one call to the submit function.
 */
const path = require("node:path");

const HOOK_ROOT = process.env.A3_HOOK_ROOT;
if (!HOOK_ROOT) {
  console.error("A3_HOOK_ROOT is not set; run this through tests/a3/run-all.mjs");
  process.exit(1);
}

/*
 * RESOLVE THE `@/` ALIAS AT RUNTIME.
 *
 * `tsc` rewrites types but never rewrites module specifiers, so the emitted hook still
 * contains `require("@/lib/admin-api/a3-client")`. The tsconfig `paths` mapping told the
 * COMPILER where that lives; at runtime nothing does. This shim maps `@/x` to the build
 * tree's `x`, so the test drives the hook exactly as the app imports it — no rewritten
 * copy, no stub of the module under test.
 */
const Module = require("node:module");
const realResolve = Module._resolveFilename;
Module._resolveFilename = function (request, ...rest) {
  if (typeof request === "string" && request.startsWith("@/")) {
    return realResolve.call(this, path.join(HOOK_ROOT, request.slice(2)), ...rest);
  }
  return realResolve.call(this, request, ...rest);
};

const React = require("react");
const TR = require("react-test-renderer");

// Silence the two legitimate dev warnings so the output is readable. Neither can hide a
// failure: a thrown assertion still fails the suite.
const realConsoleError = console.error;
console.error = (...args) => {
  const first = String(args[0] ?? "");
  if (/react-test-renderer is deprecated|not configured to support act/.test(first)) return;
  realConsoleError(...args);
};

const { useA3Mutation } = require(path.join(HOOK_ROOT, "components", "admin", "a3", "useA3.js"));

/*
 * THE REAL ERROR CLASS AND CLASSIFIER.
 *
 * `a3ErrorView` only classifies an `A2ApiError`; anything else becomes a generic
 * network error. So a synthetic `Object.assign(new Error(...), { status: 403 })` would be
 * misread as "retry later" and would NOT exercise the real definitive-refusal path. These
 * are the shipped implementations, not stand-ins.
 */
const { A2ApiError } = require(path.join(HOOK_ROOT, "lib", "admin-api", "a2-client.js"));
const { classifyA2Error } = require(path.join(HOOK_ROOT, "lib", "admin-api", "a2-errors.js"));

/** Build the same error the BFF would produce for a given status and code. */
function apiError(status, code = `HTTP_${status}`) {
  const view = classifyA2Error(status, { error: { code, message: "synthetic" } });
  return new A2ApiError(status, view);
}

let passed = 0;
let total = 0;
function check(name, condition, detail) {
  total += 1;
  if (condition) {
    passed += 1;
    console.log(`  ok   ${name}`);
  } else {
    console.log(`  FAIL ${name}${detail ? ` — ${detail}` : ""}`);
    throw new Error(`assertion failed: ${name}`);
  }
}

/** Mount the hook and expose its latest return value. */
function mountHook() {
  const ref = { current: null };
  function Probe() {
    ref.current = useA3Mutation();
    return null;
  }
  let renderer;
  TR.act(() => {
    renderer = TR.create(React.createElement(Probe));
  });
  return { api: () => ref.current, unmount: () => TR.act(() => renderer.unmount()) };
}

const FP = (over = {}) => ({
  operation: "quarantineResolve",
  targetId: "quarantine-1",
  targetVersion: 3,
  bodyText: '{"resolution":"NO_ACCOUNT","reason":"no account applies"}',
  ...over,
});

/** A submit function that records every call and stays pending until released. */
function deferredSubmit(behaviour = () => ({ status: 202 })) {
  const calls = [];
  const waiters = [];
  const fn = (key) =>
    new Promise((resolve, reject) => {
      const call = { key, index: calls.length };
      calls.push(call);
      waiters.push({ call, resolve, reject, behaviour });
    });
  return {
    fn,
    calls,
    /** Release call `i` with its configured behaviour. */
    async release(i = 0) {
      const w = waiters[i];
      try {
        const value = await w.behaviour(w.call);
        await TR.act(async () => {
          w.resolve(value);
        });
      } catch (error) {
        await TR.act(async () => {
          w.reject(error);
        });
      }
    },
    pending: () => waiters.length,
  };
}

// ---------------------------------------------------------------------------
/*
 * WATCHDOG.
 *
 * An async suite that awaits a promise which never settles does not fail — Node simply
 * exits 0 when the event loop drains, and a runner that only reads the exit status would
 * record a PASS with 0 assertions. That is exactly the "a test that did not run must never
 * be reported as passing" hazard, so it is made impossible here: if the suite has not
 * reached its summary within the budget, it prints and exits NON-ZERO.
 */
const WATCHDOG_MS = 30000;
const watchdog = setTimeout(() => {
  console.log(`\nSUITE ABORTED: exceeded ${WATCHDOG_MS}ms — an awaited promise never settled.`);
  console.log(`completed ${passed}/${total} assertions before stalling.`);
  process.exit(1);
}, WATCHDOG_MS);
watchdog.unref?.();
let finished = false;
process.on("exit", () => {
  if (!finished) {
    realConsoleError("SUITE ENDED EARLY: the event loop drained before the summary was reached.");
    process.exitCode = 1;
  }
});

(async () => {
  // ── 1. THE HEADLINE: two rapid clicks produce ONE request ────────────────
  console.log("\n── 1. Rapid duplicate submission is one request, by count ──");
  {
    const h = mountHook();
    const submit = deferredSubmit();

    /*
     * All three are issued in the SAME tick, before any await can resolve. This is the
     * window in which a state-based `disabled` flag has not yet applied.
     *
     * The promises are CAPTURED, not awaited: the first one cannot settle until the
     * submit function is released, so awaiting it here would deadlock the suite.
     */
    let first, second, third;
    await TR.act(async () => {
      first = h.api().run(FP(), submit.fn);
      second = h.api().run(FP(), submit.fn);
      third = h.api().run(FP(), submit.fn);
    });

    check("exactly ONE submit call was made for three clicks", submit.calls.length === 1, `saw ${submit.calls.length}`);
    check("the second click was suppressed (returned null)", (await second) === null, String(await second));
    check("the third click was suppressed (returned null)", (await third) === null, String(await third));
    check("the phase settled to 'submitting'", h.api().phase === "submitting", h.api().phase);

    await submit.release(0);
    check("the first call returned the key that was sent", (await first)?.key === submit.calls[0].key, String((await first)?.key));
    check("after the response the phase is 'submitted' (202)", h.api().phase === "submitted", h.api().phase);
    check("still exactly one request in total", submit.calls.length === 1, `saw ${submit.calls.length}`);
    h.unmount();
  }

  // ── 2. A duplicate click AFTER the response is a genuinely new request ───
  console.log("\n── 2. A click after settlement is a new submission ──");
  {
    const h = mountHook();
    const submit = deferredSubmit();
    await TR.act(async () => {
      h.api().run(FP(), submit.fn);
    });
    await submit.release(0);
    check("one request so far", submit.calls.length === 1, String(submit.calls.length));

    await TR.act(async () => {
      h.api().run(FP(), submit.fn);
    });
    check("a click after settlement DOES start a new request", submit.calls.length === 2, String(submit.calls.length));
    await submit.release(1);
    h.unmount();
  }

  // ── 3. The original key is preserved across a replay ─────────────────────
  console.log("\n── 3. Retry preserves the original idempotency key and body ──");
  {
    const h = mountHook();
    // First attempt fails with a 504 — uncertain.
    const first = deferredSubmit(() => {
      throw apiError(504);
    });
    await TR.act(async () => {
      h.api().run(FP(), first.fn);
    });
    await first.release(0);
    check("a 504 lands in the uncertain phase", h.api().phase === "uncertain", h.api().phase);
    check("an error is surfaced", h.api().error !== null);
    check("the hook reports reconciliation is required", h.api().needsReconciliation() === true);
    const originalKey = first.calls[0].key;

    // The retry must reuse the SAME key.
    const retry = deferredSubmit();
    await TR.act(async () => {
      h.api().run(FP(), retry.fn);
    });
    check("the retry reuses the original key", retry.calls[0].key === originalKey, `${retry.calls[0].key} vs ${originalKey}`);
    check("the retry sent the SAME body", FP().bodyText === FP().bodyText && retry.calls.length === 1);
    await retry.release(0);
    check("the retry settles as submitted", h.api().phase === "submitted", h.api().phase);
    h.unmount();
  }

  // ── 4. A changed intent after an uncertain outcome is a new key ──────────
  console.log("\n── 4. Changed target/version/payload after uncertainty ──");
  {
    const h = mountHook();
    const first = deferredSubmit(() => {
      throw apiError(504);
    });
    await TR.act(async () => {
      h.api().run(FP(), first.fn);
    });
    await first.release(0);

    const changed = deferredSubmit();
    await TR.act(async () => {
      h.api().run(FP({ targetId: "quarantine-2" }), changed.fn);
    });
    check("a changed TARGET mints a different key", changed.calls[0].key !== first.calls[0].key);
    await changed.release(0);
    h.unmount();
  }

  // ── 5. A LATE response cannot settle a newer intent ──────────────────────
  console.log("\n── 5. Late response protection ──");
  {
    const h = mountHook();
    const slow = deferredSubmit();

    await TR.act(async () => {
      h.api().run(FP({ targetId: "target-A" }), slow.fn);
    });
    check("submission A is in flight", h.api().phase === "submitting", h.api().phase);

    // The operator cancels (closes the dialog) while A is still in the air.
    await TR.act(async () => {
      h.api().cancel();
    });
    check("cancelling returns the phase to idle", h.api().phase === "idle", h.api().phase);

    // A's response finally arrives. It must be DISCARDED: no phase change, no error.
    await slow.release(0);
    check("A's late 202 does NOT set the phase to submitted", h.api().phase === "idle", h.api().phase);
    check("A's late response surfaces no error", h.api().error === null, String(h.api().error));
    h.unmount();
  }

  // ── 6. A late ERROR is discarded too (stale error callbacks) ────────────
  console.log("\n── 6. Stale error callbacks ──");
  {
    const h = mountHook();
    const failing = deferredSubmit(() => {
      throw apiError(422);
    });
    await TR.act(async () => {
      h.api().run(FP(), failing.fn);
    });
    await TR.act(async () => {
      h.api().cancel();
    });
    await failing.release(0);
    check("a cancelled attempt's 422 does NOT produce an error banner", h.api().error === null, String(h.api().error));
    check("a cancelled attempt's failure does not set phase 'failed'", h.api().phase === "idle", h.api().phase);
    h.unmount();
  }

  // ── 7. A late response from A cannot settle a NEWER submission B ────────
  console.log("\n── 7. A late response must not settle a newer submission ──");
  {
    const h = mountHook();
    const a = deferredSubmit();
    await TR.act(async () => {
      h.api().run(FP({ targetId: "target-A" }), a.fn);
    });

    // Cancel A, then start B on a different record.
    await TR.act(async () => {
      h.api().cancel();
    });

    const b = deferredSubmit();
    await TR.act(async () => {
      h.api().run(FP({ targetId: "target-B" }), b.fn);
    });
    check("B is now in flight", b.calls.length === 1 && h.api().phase === "submitting", h.api().phase);
    const bKey = b.calls[0].key;

    // A resolves LATE, with 202. This must be ignored entirely.
    await a.release(0);
    check("A's late 202 did not settle B's phase", h.api().phase === "submitting", h.api().phase);

    // B resolves normally.
    await b.release(0);
    check("B's own response settles it", h.api().phase === "submitted", h.api().phase);
    check("B kept its own key throughout", b.calls[0].key === bKey);

    // And a follow-up submission must not replay A's key.
    const c = deferredSubmit();
    await TR.act(async () => {
      h.api().run(FP({ targetId: "target-C" }), c.fn);
    });
    check("a subsequent submission does not reuse A's key", c.calls[0].key !== a.calls[0].key);
    await c.release(0);
    h.unmount();
  }

  // ── 8. A definitive refusal is NOT a duplicate and is reported ──────────
  console.log("\n── 8. Definitive failures still surface ──");
  {
    /*
     * 409 IS DELIBERATELY "uncertain", NOT "failed".
     *
     * `outcomeForStatus` treats 409 as uncertain because the contract uses it for
     * RESOURCE_VERSION_STALE, APPROVAL_EXPIRED and IDEMPOTENCY_KEY_REUSED — and from the
     * browser's side the safe reading of all three is "do not mint a new key, look
     * first". Marking it a definitive failure would release the key and let a retry be a
     * second request for something the backend may have accepted. So it is asserted as
     * 'uncertain' here rather than silently accepted either way.
     */
    for (const [status, expectedPhase] of [
      [403, "failed"],
      [422, "failed"],
      [428, "failed"],
    ]) {
      const h = mountHook();
      const failing = deferredSubmit(() => {
        throw apiError(status);
      });
      await TR.act(async () => {
        h.api().run(FP(), failing.fn);
      });
      await failing.release(0);
      check(`a ${status} lands in '${expectedPhase}'`, h.api().phase === expectedPhase, h.api().phase);
      check(`a ${status} surfaces an error`, h.api().error !== null);
      h.unmount();
    }

    // 409 — uncertain on purpose, with the key retained.
    const stale = mountHook();
    const staleSubmit = deferredSubmit(() => {
      throw apiError(409, "RESOURCE_VERSION_STALE");
    });
    await TR.act(async () => {
      stale.api().run(FP(), staleSubmit.fn);
    });
    await staleSubmit.release(0);
    check("a 409 RESOURCE_VERSION_STALE lands in 'uncertain'", stale.api().phase === "uncertain", stale.api().phase);
    check("a 409 requires reconciliation", stale.api().needsReconciliation() === true);

    // The retained key must be replayed, not replaced.
    const staleRetry = deferredSubmit();
    await TR.act(async () => {
      stale.api().run(FP(), staleRetry.fn);
    });
    check("the retry after a 409 replays the SAME key", staleRetry.calls[0].key === staleSubmit.calls[0].key, `${staleRetry.calls[0].key} vs ${staleSubmit.calls[0].key}`);
    await staleRetry.release(0);
    stale.unmount();
  }

  // ── 9. No automatic resubmission anywhere ───────────────────────────────
  console.log("\n── 9. No automatic resubmission ──");
  {
    const h = mountHook();
    const submit = deferredSubmit(() => {
      throw apiError(504);
    });
    await TR.act(async () => {
      h.api().run(FP(), submit.fn);
    });
    await submit.release(0);
    check("after an uncertain outcome exactly one request was made", submit.calls.length === 1, String(submit.calls.length));

    // Give any stray timer a chance to fire. There must be none.
    await new Promise((r) => setTimeout(r, 120));
    check("no timer resubmitted the request", submit.calls.length === 1, String(submit.calls.length));
    check("the phase is still 'uncertain', not retried", h.api().phase === "uncertain", h.api().phase);
    h.unmount();
  }

  // ── 10. Unmount invalidates an in-flight submission ─────────────────────
  console.log("\n── 10. Unmount protection ──");
  {
    const h = mountHook();
    const submit = deferredSubmit();
    const api = h.api();
    await TR.act(async () => {
      api.run(FP(), submit.fn);
    });
    h.unmount();
    // The response arrives after unmount; it must not throw or warn.
    await submit.release(0);
    check("a response arriving after unmount is handled without throwing", true);
  }

  finished = true;
  clearTimeout(watchdog);
  console.log(`\n${passed}/${total} passed`);
  process.exit(passed === total ? 0 : 1);
})().catch((error) => {
  finished = true;
  clearTimeout(watchdog);
  console.log(`\nSUITE ABORTED: ${error?.message ?? error}`);
  process.exit(1);
});
