# David's isolated-backend A7 checker readiness

**Status: prepared specification and offline preflight only. None of the three delivery-sensitive approval browser workflows is completed or enabled by this document.** Send, retry and settings approvals remain denied by the live HTTP path. Do not expose the branded in-process test seam over HTTP or change the production gate for testing.

## Six browser cases awaiting a safe integration

| Action | Viewports | Checker permission | Side effects that must be impossible in the test |
|---|---|---|---|
| `NOTIFICATION_SEND` | desktop 1440×1024, mobile 390×844 | `notifications.approve` | schedule or dispatch to a real delivery provider |
| `NOTIFICATION_RETRY` | desktop 1440×1024, mobile 390×844 | `notifications.approve` | enqueue a real email or retry external delivery |
| `NOTIFICATION_SETTINGS_CHANGE` | desktop 1440×1024, mobile 390×844 | `settings.change.approve` | enable real event email or change live settings |

All cases use a synthetic maker, a different synthetic checker, authoritative signed approval detail and backend-provided `governance.approve` step-up binding for `admin_approval_request`, current approval id/version, exact body digest, CSRF, current If-Match and the original idempotency key. Run each in a clean session/isolated state. Drive Approval Center, review, enter a synthetic reason, perform the backend's real test challenge/verification flow, submit once and verify the authoritative final receipt/status and checker. Do not assert delivery from a mere approval.

## Mandatory isolation and sign-off

1. David must supply a backend proven to be synthetic and delivery-incapable: no production credentials/data, provider adapters, external mail/notification workers, shared queue, host-mounted provider socket or other IPC delivery path. Network namespace alone is insufficient. Obtain explicit human sign-off for its isolation and test data.
2. Use a separate Linux network namespace, with only loopback, no IPv4/IPv6 external routes and no provider-accessible Unix sockets; confine process filesystem/IPC as well. Run the non-mutating offline audit from the frontend root:
   `sudo unshare -n sh -c 'ip link set lo up; sudo -u user env NODE_ENV=development node tests/a67/david-checker-preflight.cjs'`
   It verifies the interface/routing shape and official fixture action, permission and binding metadata. It never contacts a backend and **cannot establish** provider/IPC isolation or real MFA.
3. Integrate a separately reviewed test-only adapter that connects the existing UI to David's authorized isolated backend without making the direct branded in-process seam a general HTTP endpoint. No such adapter currently exists. Keep production denial and all host, session, permission, MFA, separation, binding and D-37 checks intact. Capture safe correlation-only logs, never credentials or sensitive references.
4. Add and run the six browser cases above against that verified adapter. Also assert self-approval, missing checker permission, missing/expired/reused step-up, stale version and modified body fail without side effects; retry the same key/body only under documented backend ledger semantics. Confirm missing/ambiguous receipts remain uncertain. Verify zero real provider/queue/settings effects with backend audit evidence.

Existing supporting tests: `tests/a67/a7-checker-browser.cjs` covers five rejections and template/campaign approvals only, and explicitly refuses the three sensitive approvals; `scripts/a7-inprocess-checker-check.ts` exercises those three through a synthetic direct-handler seam, separately from the browser. Neither test proves David backend integration. The two campaign cancellation fixtures lacking step-up remain pending David's clarification; do not weaken the step-up gate.
