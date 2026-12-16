# A4/A5 SYNTHETIC CONTRACT FIXTURES — TEST/DEV ONLY

**Nothing in this directory may be imported by a production code path.**

The JSON file contains illustrative examples of the draft vocabulary. The stateful test data for
the executable browser journeys is created separately in tests/a45/local.cjs. Those records use
disposable IDs, a synthetic clock relative to test time and synthetic staff identities. The app
does not import either source. The versioned OpenAPI and real backend examples are pending.

## Why they are isolated here

Contract §2 requires that "Pattern/test mode must be isolated to test/dev-only harness …
Production must call the real same-origin gateway and never switch to mock data on errors or
missing configuration."

The isolation is structural, in four layers. `scripts/a45-fixture-guard.ts` enforces all
four, and fails the fixture check if any of them is broken. This guards against a
`catch` block from quietly returning sample data.

1. **No import reaches here (`import`).** Only `scripts/` and `tests/` read these files. The
   guard scans `app/`, `lib/`, `components/` and `middleware.ts` for any static import, dynamic
   `import()`, `require` or re-export of a `fixtures/` path. Nothing in production code can
   reach this directory even by accident.

2. **No environment switch can turn fixtures on (`environment`).** No `process.env` variable
   whose name contains `FIXTURE`, `MOCK`, `STUB`, `FAKE` or `SYNTH` may be read by production
   code, and no `NEXT_PUBLIC_*` variable may exist for that purpose. `NEXT_PUBLIC_*` values are
   inlined at build time, so such a branch would ship in the production bundle whether or not
   the variable is set — which is exactly why it is forbidden rather than merely discouraged.

3. **No fallback on error (`fallback`).** A missing, unreachable or failing backend produces a
   5xx through the gateway, never synthetic data. The guard inspects every `catch` block in the
   A4/A5 runtime and fails if one mentions a fixture, a synthetic record or sample data; it also
   rejects `??` and `||` operators whose right-hand side resolves to fixture content.

4. **No synthetic value leaks into the app (`leak`).** The literal marker `[SYNTHETIC]` and any
   literal `SYNTH-` reference are refused anywhere outside `scripts/` and `tests/`. Copying a
   value out of this fixture into a component is a leak even if the component only uses it in a
   placeholder.

The guard also checks this file, because an isolation note that has drifted from the code is
worse than no note: it is asserted to still name all four layers, and the fixture itself is
asserted to be wholly marked synthetic, to carry the `SYNTH-` prefix on every reference, and to
keep every minor-unit amount a **string** rather than a JSON number.

## Contract status

PROPOSED v0.1. These files will be replaced wholesale when David supplies the first versioned
OpenAPI YAML + JSON (§2). Any divergence found then is recorded in
`docs/admin/A45_CONTRACT_DELTA.md` rather than silently absorbed.
