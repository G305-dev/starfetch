const { chromium } = require("playwright"),
  assert = require("node:assert/strict"),
  fs = require("node:fs"),
  path = require("node:path");
const out = process.env.A45_SHOTS || path.resolve("a45-evidence");
fs.mkdirSync(out, { recursive: true });
module.exports = async ({ s, people, origin, account, at, tls }) => {
  const executablePath = process.env.CHROMIUM_PATH;
  const browser = await chromium.launch({
    executablePath,
    args: ["--no-proxy-server", "--host-resolver-rules=MAP admin.a45.test 127.0.0.1"],
  });

  try {
    // Test the real frontend route before bringing up the two interactive sessions.
    const base = "/api/admin-gateway/";
    const actor = people[0],
      cookieFor = (p) => "__Host-sf_admin_session=" + p.session + "; __Host-sf_admin_csrf=" + p.csrf;
    const defaults = {
      host: new URL(origin).host,
      origin,
      "sec-fetch-site": "same-origin",
      "content-type": "application/json",
      cookie: cookieFor(actor),
    };
    const wire = (
      path,
      expected,
      { method = "GET", headers = {}, body, port = 3543, anonymous = false } = {},
    ) =>
      new Promise((resolve, reject) => {
        const req = require("node:https").request(
          {
            hostname: "127.0.0.1",
            ca: tls.cert,
            port,
            path,
            method,
            headers: { ...defaults, ...headers, ...(anonymous ? { cookie: "" } : {}) },
          },
          (res) => {
            res.resume();
            res.on("end", () => {
              try {
                assert.equal(
                  res.statusCode,
                  expected,
                  method + " " + path + " expected " + expected + " got " + res.statusCode,
                );
                if (port === 3543 && expected !== 404)
                  assert.match(res.headers["cache-control"] ?? "", /no-store/);
                console.log("PASS", method, path, expected);
                resolve();
              } catch (e) {
                reject(e);
              }
            });
          },
        );
        req.setTimeout(65000, () => req.destroy(new Error("Test request timed out")));
        req.on("error", reject);
        req.end(body);
      });
    await wire("/api/v1/admin/products", 404, { port: 4030 });
    await wire(base + "products", 401, { anonymous: true });
    await wire(base + "products?status=DRAFT&status=APPROVED", 400);
    await wire(base + "maturities?currency=NGN", 400);
    await wire(base + "products/unknown", 404);
    await wire(base + "products", 404, { method: "PATCH", body: "{}" });
    const draft = JSON.stringify({
      name: "Synthetic draft",
      solutionCode: "FIXED_NOTE",
      currency: "NGN",
      termReference: "SYNTH-DRAFT",
      minAmountMinor: "100",
      eligibility: ["INDIVIDUAL"],
    });
    const testWrite = { method: "POST", body: draft };
    await wire(base + "products", 403, testWrite);
    await wire(base + "products", 403, { ...testWrite, headers: { "x-csrf-token": "invalid" } });
    await wire(base + "products", 403, {
      ...testWrite,
      headers: { origin: "https://public.a45.test", "x-csrf-token": actor.csrf },
    });
    await wire(base + "products", 422, {
      ...testWrite,
      headers: { "x-csrf-token": actor.csrf },
      body: '{"unknown":1}',
    });
    assert.equal(s.count.signed, 0);
    const other = people[1],
      newKey = () => require("node:crypto").randomBytes(32).toString("base64url");
    await wire(base + "products", 403, {
      ...testWrite,
      headers: { cookie: cookieFor(other), "x-csrf-token": other.csrf, "idempotency-key": newKey() },
    });
    assert.equal(s.count.denied, 1);
    assert.equal(s.db["/products"].length, 0);
    for (const [fault, status] of Object.entries({
      expired: 401,
      disabled: 503,
      throttle: 429,
      invalid: 502,
    })) {
      s.fault = fault;
      await wire(base + "products", status);
      assert.equal(s.fault, null);
    }
    await wire(base + "products", 200);
    const sessions = await Promise.all(
      people.map(async (p) => {
        const context = await browser.newContext({
          ignoreHTTPSErrors: true,
          viewport: { width: 1440, height: 1024 },
        });
        // Only resolve the isolated test host. Forward unchanged requests over pinned loopback TLS.
        await context.route("**/*", async (route) => {
          const request = route.request(),
            url = new URL(request.url());
          if (url.origin !== origin) return route.abort();
          const headers = await request.allHeaders();
          const result = await new Promise((resolve, reject) => {
            const req = require("node:https").request(
              {
                ca: tls.cert,
                hostname: "127.0.0.1",
                port: 3543,
                method: request.method(),
                path: url.pathname + url.search,
                headers: { ...headers, host: url.host, "accept-encoding": "identity" },
              },
              (resp) => {
                const parts = [];
                resp.on("data", (d) => parts.push(d));
                resp.on("end", () => {
                  const h = { ...resp.headers };
                  delete h.connection;
                  delete h["transfer-encoding"];
                  delete h["keep-alive"];
                  resolve({
                    status: resp.statusCode,
                    headers: Object.fromEntries(Object.entries(h).map(([k, v]) => [k, String(v)])),
                    body: Buffer.concat(parts),
                  });
                });
              },
            );
            req.on("error", reject);
            req.end(request.postDataBuffer() ?? undefined);
          });
          await route.fulfill(result);
        });
        await context.addCookies(
          ["session", "csrf"].map((k) => ({
            name: "__Host-sf_admin_" + k,
            value: p[k],
            url: origin,
            secure: true,
            httpOnly: k === "session",
            sameSite: "Lax",
          })),
        );
        const page = await context.newPage();
        page.setDefaultTimeout(24000);
        page.on("pageerror", (err) => console.log("Page error", err.message.slice(0, 130)));
        page.on("response", (r) => {
          if (r.status() >= 400 && r.url().includes("/api/"))
            console.log("HTTP", r.status(), new URL(r.url()).pathname);
        });
        return page;
      }),
    );
    const [m, c] = sessions;
    const goto = async (pg, route) => {
      await pg.goto(origin + "/admin/" + route, { timeout: 40000, waitUntil: "domcontentloaded" });
    };
    const shot = async (pg, name) => {
      await pg.waitForTimeout(200);
      await pg.screenshot({
        path: path.join(out, name + ".png"),
        fullPage: true,
        animations: "disabled",
        style: "nextjs-portal{display:none!important}",
      });
    };
    const btn = (pg, name) => pg.getByRole("button", { name, exact: true }).first();
    const click = (pg, name) => btn(pg, name).click();
    const field = (name, pg = m) => pg.locator('form [name="' + name + '"]').first();
    const fill = async (obj) => {
      for (const [k, v] of Object.entries(obj)) await field(k).fill(v);
    };
    const select = (k, v) => field(k).selectOption(v);

    const review = () => click(m, "Review request");
    const submit = async () => {
      await review();
      await click(m, "Confirm draft");
      await m.getByText("Draft saved.", { exact: false }).waitFor();
    };
    const detail = async (t, r) => {
      await goto(m, t + "?record=" + r);
      await m.locator("h3").last().waitFor();
    };
    const verify = async (pg, checker = false) => {
      const code = pg.locator('input[maxlength="6"],input[inputmode="numeric"]').last();
      await code.fill(s.code);
      await click(pg, checker ? "Verify and continue" : "Authorise and submit");
    };
    const decide = async (yes = true) => {
      const req = s.pending[0].approval;
      await goto(c, "approvals?approval=" + req.id);
      await btn(c, "Approve").waitFor();
      if (req.action === "PRODUCT_APPROVE") {
        await goto(m, "approvals?approval=" + req.id);
        await m.getByText("You made this request", { exact: false }).first().waitFor();
        assert.equal(await btn(m, "Approve").count(), 0);
        await shot(m, "04-maker-denied");
        console.log("PASS maker cannot decide own request");
      }
      if (req.action === "PRODUCT_APPROVE") await shot(c, "05-approval");
      await click(c, yes ? "Approve" : "Reject");
      await c.locator("textarea").last().fill("Independent review complete");
      await click(c, "Continue to re-authentication");
      const response = c.waitForResponse(
        (r) => r.url().endsWith(yes ? "/approve" : "/reject") && r.status() === 200,
        { timeout: 24000 },
      );
      await verify(c, true);
      await response;
      assert.equal(req.status, yes ? "APPROVED" : "REJECTED");
      await c.waitForTimeout(300);
      console.log("PASS", req.action, req.status);
    };
    const request = async (label, extra = async () => {}, yes = true) => {
      await click(m, label);
      await field("note").fill("Synthetic review case");
      await extra();
      await review();
      await click(m, "Verify and submit");
      await verify(m);
      await m.getByText("Request filed for independent review.", { exact: false }).waitFor();
      await decide(yes);
    };
    await goto(m, "products");
    await click(m, "Create product draft");
    await fill({
      note: "Draft review",
      name: "Synthetic note",
      termReference: "SYNTH-TERMS",
      minAmountMinor: "100",
      annualRateBps: "275",
      tenorDays: "30",
    });
    await select("solutionCode", "FIXED_NOTE");
    await m.locator("input[value=INDIVIDUAL]").check();
    await shot(m, "01-draft");
    await submit();
    const prod = s.db["/products"][0];
    assert.equal(prod.status, "DRAFT");
    await detail("products", prod.productId);
    await click(m, "Edit product draft");
    await fill({ note: "Amended draft", name: "Synthetic fixed note" });
    await submit();
    assert.equal(prod.version, 2);
    console.log("PASS product create and PATCH");
    await detail("products", prod.productId);
    await shot(m, "02-draft-detail");
    for (const failure of ["stale", "conflict"]) {
      s.fault = failure;
      await click(m, "Request approval of terms");
      await fill({ note: "Stale case" });
      await review();
      await click(m, "Verify and submit");
      await verify(m);
      await m.getByText(/The record changed. Reload it/).waitFor();
      assert.equal(s.pending.length, 0);
      await click(m, "Reload records");
      console.log("PASS", failure === "stale" ? 428 : 409, "without a version requires reload");
    }
    await request("Request approval of terms");
    await detail("products", prod.productId);
    await request("Request publication");
    assert.equal(prod.status, "PUBLISHED");
    await detail("products", prod.productId);
    await btn(m, "Request a terms change").waitFor();
    assert.equal(await btn(m, "Unsupported action").isDisabled(), true);
    await shot(m, "03-published");
    const amount = "500.00";
    async function prepareInvestment() {
      await goto(m, "investments");
      await click(m, "Prepare investment");
      await select("accountId", account.accountId);
      assert.equal(await field("accountId").locator("option:disabled").count(), 2);
      await select("productId", prod.productId);
      await select("productTermVersionId", prod.publishedTermVersionId);
      await fill({ requestedAmountMinor: amount, note: "Review eligible account" });
      await shot(m, "06-pinned-instruction");
      await submit();
      const i = s.db["/investments"][0];
      await detail("investments", i.investmentId);
      await request("Request approval");
      return i;
    }
    const inv = await prepareInvestment();
    assert.equal(inv.amountInvestedMinor, null);
    assert.equal(inv.status, "APPROVED");
    await goto(m, "transactions");
    await click(m, "Prepare transaction");
    await select("accountId", account.accountId);
    await select("type", "WITHDRAWAL");
    await fill({ amountMinor: amount, note: "Insufficient balance case" });
    await review();
    await click(m, "Confirm draft");
    await m.getByRole("alert").first().waitFor();
    assert.equal(s.db["/transactions"].length, 0);
    await shot(m, "07-insufficient-balance");
    console.log("PASS suspended and joint accounts, insufficient balance, unknown blocker");
    const transaction = async (inv, fail = false) => {
      await goto(m, "transactions");
      await click(m, "Prepare transaction");
      await select("accountId", account.accountId);
      await select("type", inv ? "INVESTMENT_FUNDING" : "DEPOSIT");
      if (inv) await select("investmentId", inv.investmentId);
      await fill({ amountMinor: amount, note: "Manual transfer review" });
      if (fail) {
        s.fault = "uncertain";
        await review();
        await click(m, "Confirm draft");
        await btn(m, "Retry identical request").waitFor();
        const saved = s.keys.size;
        const refreshList = async (change) => {
          const read = m.waitForResponse(
            (resp) => resp.url().includes("/api/admin-gateway/transactions?") && resp.status() === 200,
          );
          await change();
          await read;
          await btn(m, "Retry identical request").waitFor();
          assert.ok(await btn(m, "Prepare transaction").isDisabled());
          assert.equal(s.count.replay, 0);
          assert.equal(s.keys.size, saved);
          assert.equal(s.db["/transactions"].length, 1);
        };
        await refreshList(() => click(m, "Refresh"));
        await refreshList(() => m.getByPlaceholder("Reference or account").fill("SYNTH"));
        await refreshList(() => m.getByPlaceholder("Reference or account").fill(""));
        console.log(
          "PASS unresolved draft stays locked through Refresh, filter and clear without automatic replay",
        );
        await shot(m, "08-uncertain");
        await click(m, "Retry identical request");
        await m.getByText("Draft saved.", { exact: false }).waitFor();
        assert.equal(s.count.replay, 1);
        assert.equal(s.db["/transactions"].length, 1);
        console.log("PASS identical retry after lost response");
      } else await submit();
      const txn = s.db["/transactions"][0];
      await detail("transactions", txn.transactionId);
      await request("Request approval");
      assert.equal(txn.journalId, null);
      await detail("transactions", txn.transactionId);
      const evidence = async () =>
        fill({
          settledAmountMinor: amount,
          settledAt: "2026-12-12",
          evidenceReference: "SYNTH-CASE-" + s.pending.length,
        });
      if (fail) {
        await click(m, "Record verified settlement");
        await field("note").fill("Evidence check");
        await evidence();
        await field("settledAmountMinor").fill("5");
        await review();
        await m.getByText(/Partial settlement is unavailable/).waitFor();
        await evidence();
        await review();
        s.fault = "failed";
        await click(m, "Verify and submit");
        await verify(m);
        await m.getByRole("alert").first().waitFor();
        assert.equal(txn.status, "APPROVED");
        assert.equal(txn.journalId, null);
        assert.equal(s.db["/finance/ledger"].length, 0);
        console.log("PASS partial and rejected settlement left the ledger unchanged");
        await shot(m, "09-denied-settlement");
        await detail("transactions", txn.transactionId);
      }
      await request("Record verified settlement", evidence);
      assert.equal(txn.status, "POSTED");
      assert.ok(txn.journalId);
      return txn;
    };
    const txn = await transaction(inv, true);
    await detail("transactions", txn.transactionId);
    await btn(m, "Request reversal").waitFor();
    await shot(m, "10-posted-transaction");
    await goto(m, "finance/ledger?journal=" + txn.journalId);
    await m.getByText("CASH", { exact: true }).first().waitFor();
    await shot(m, "11-balanced-ledger");
    const evidence = async () => {
      await select("settlementTransactionId", txn.transactionId);
      await fill({ settledAmountMinor: amount, settledAt: "2026-12-12", evidenceReference: "SYNTH-FUNDING" });
    };
    await detail("investments", inv.investmentId);
    await request("Record verified funding", evidence);
    assert.equal(inv.amountInvestedMinor, null);
    await detail("investments", inv.investmentId);
    await request("Request booking", evidence);
    assert.equal(inv.status, "BOOKED");
    assert.equal(inv.amountInvestedMinor, "50000");
    assert.equal(inv.currentValueMinor, null);
    await detail("investments", inv.investmentId);
    await btn(m, "Request rollover").waitFor();
    await shot(m, "12-booked-investment");
    const ref = async (t) => {
      await m.getByText(t, { exact: false }).filter({ visible: true }).first().waitFor();
    };
    const line = (ref, amt) => ({
      occurredAt: "2026-12-12",
      direction: "CREDIT",
      amountMinor: amt,
      currency: "NGN",
      referenceMasked: ref,
    });
    const lines = [line("***1111", "50000"), line("***2222", "80000"), line("***3333", "70000")];
    const file = (rows) =>
      m.locator('input[type="file"]').setInputFiles({
        name: "masked.json",
        mimeType: "application/json",
        buffer: Buffer.from(JSON.stringify(rows)),
      });
    await goto(m, "finance/statements");
    await click(m, "Stage statement");
    await fill({
      statementReference: "SYNTH-EXPORT",
      sourceLabel: "Synthetic source",
      periodFrom: "2026-12-01",
      periodTo: "2026-12-12",
    });
    await file([lines[0], lines[0]]);
    await ref("Duplicate line detected");
    await shot(m, "13-duplicate");
    await file(lines);
    await ref("3 masked rows loaded");
    await review();
    await click(m, "Verify and submit");
    await verify(m);
    await ref("Statement staged.");
    await click(m, "Reload records");
    await click(m, "Open");
    await ref("***2222");
    await shot(m, "14-masked-lines");
    const [candidate, ambiguous, unmatched] = s.db["/finance/reconciliation"];
    assert.equal(ambiguous.mismatchReasonCode, "RECONCILIATION_AMBIGUOUS");
    assert.equal(unmatched.status, "UNMATCHED");
    await detail("finance/reconciliation", ambiguous.itemId);
    await btn(m, "Resolve this exception").waitFor();
    assert.equal(await btn(m, "Record this match").count(), 0);
    await shot(m, "15-exception");
    await request("Resolve this exception", () => select("resolutionReason", "REFERRED"));
    assert.equal(ambiguous.status, "RESOLVED");
    await detail("finance/reconciliation", candidate.itemId);
    await btn(m, "Record this match").waitFor();
    await shot(m, "16-match");
    await request("Record this match", () => select("candidateTransactionId", txn.transactionId));
    assert.equal(candidate.status, "MATCHED");
    assert.equal(s.db["/finance/ledger"].length, 1);
    await goto(m, "finance/ledger");
    await click(m, "Request adjustment");
    await fill({
      amountMinor: "2.55",
      reason: "Synthetic adjustment review",
      evidenceReference: "SYNTH-REF",
      evidenceDate: "2026-12-12",
    });
    await select("debitAccountCode", "CASH");
    await select("creditAccountCode", "CLEARING");
    await review();
    await click(m, "Verify and submit");
    await verify(m);
    await ref("Request filed for independent review.");
    await decide();
    assert.equal(s.db["/finance/ledger"].length, 2);
    await goto(m, "finance");
    await ref("NGN");
    await shot(m, "17-summary");
    const deposit = await transaction(null);
    await detail("transactions", deposit.transactionId);
    await request("Request reversal", () => fill({ reversalReason: "Duplicate synthetic deposit" }));
    const reverse = s.db["/finance/ledger"][0],
      original = s.db["/finance/ledger"][1];
    assert.equal(reverse.reversalOfJournalId, original.journalId);
    assert.equal(original.reversedByJournalId, reverse.journalId);
    await goto(m, "finance/ledger?journal=" + reverse.journalId);
    await ref("CASH");
    await shot(m, "18-reversal");
    // Two independent, already-booked fixture subjects for mutually exclusive terminal actions.
    const clone = () => {
      const x = {
        ...inv,
        investmentId: require("node:crypto").randomUUID(),
        investmentReference: "SYNTH-CASE-" + s.db["/investments"].length,
      };
      s.db["/investments"].push(x);
      s.extra[x.investmentId] = structuredClone(s.extra[inv.investmentId]);
      return x;
    };
    const rollover = clone(),
      redemption = clone();
    await detail("investments", rollover.investmentId);
    await request("Request rollover", async () => {
      await select("productId", prod.productId);
      await select("rolloverTermVersionId", prod.publishedTermVersionId);
    });
    assert.equal(rollover.status, "ROLLED_OVER");
    await detail("investments", redemption.investmentId);
    await request("Request redemption", () => fill({ requestedDate: "2026-12-13" }));
    assert.equal(redemption.status, "REDEEMED");
    const mid = require("node:crypto").randomUUID();
    const maturity = {
      maturityId: mid,
      investmentId: inv.investmentId,
      accountId: account.accountId,
      currency: "NGN",
      dueDate: "2026-12-13",
      principalMinor: "50000",
      expectedReturnMinor: null,
      payableMinor: "50000",
      status: "DUE",
      settlementTransactionId: null,
      version: 1,
    };
    s.db["/maturities"].push(maturity);
    s.extra[mid] = {
      accountReference: account.accountReference,
      investmentReference: inv.investmentReference,
      settledAt: null,
      settledAmountMinor: null,
    };
    const settlement = {
      ...txn,
      transactionId: require("node:crypto").randomUUID(),
      transactionReference: "SYNTH-PAYOUT",
      type: "REDEMPTION",
      journalId: require("node:crypto").randomUUID(),
    };
    s.db["/transactions"].push(settlement);
    s.extra[settlement.transactionId] = { ...s.extra[txn.transactionId], direction: "DEBIT" };
    s.db["/finance/ledger"].push({
      ...structuredClone(original),
      journalReference: "SYNTH-PAYOUT",
      journalId: settlement.journalId,
      sourceId: settlement.transactionId,
      reversedByJournalId: null,
    });
    await detail("maturities", mid);
    await btn(m, "Record settled maturity").waitFor();
    await m.getByRole("heading", { name: "Maturity due 2026-12-13" }).waitFor();
    await shot(m, "19-maturity");
    const linked = "users?accountId=" + account.accountId;
    await m.getByRole("link", { name: "View account", exact: true }).click();
    await m.getByText(account.accountId, { exact: true }).waitFor();
    assert.ok(m.url().endsWith("/admin/" + linked));
    assert.equal(await m.getByText(account.accountReference, { exact: true }).count(), 1);
    assert.ok(!s.routes.has("GET /accounts/{}/bank-details"));
    await shot(m, "28-linked-account");
    s.fault = "wrongAccount";
    await goto(m, linked);
    await m.getByText("The linked account could not be verified.").waitFor();
    assert.equal(await m.getByText("WRONG-ROW").count(), 0);
    s.fault = "deniedAccount";
    await goto(m, linked);
    await m.getByText("You do not have access to this account.").waitFor();
    for (const bad of ["users?accountId=invalid", linked + "&accountId=" + account.accountId]) {
      await goto(m, bad);
      await m.getByText("Invalid account link.").waitFor();
    }
    console.log("PASS linked A3 account, ISO due date, wrong account, denied, malformed and duplicate ID");
    await detail("maturities", mid);
    await request("Record settled maturity", async () => {
      await select("settlementTransactionId", settlement.transactionId);
      await fill({
        settledAmountMinor: amount,
        settledAt: "2026-12-13",
        evidenceReference: "SYNTH-SETTLEMENT",
      });
    });
    assert.equal(maturity.status, "SETTLED");
    await detail("products", prod.productId);
    await request("Request deactivation", async () => {}, false);
    assert.equal(prod.status, "PUBLISHED");
    await detail("products", prod.productId);
    await request("Request a terms change", async () => {
      await fill({ annualRateBps: "300", effectiveFrom: "2027-01-01" });
    });
    assert.notEqual(s.extra[prod.productId].currentTerms.productTermVersionId, inv.productTermVersionId);
    assert.equal(s.extra[inv.investmentId].terms.annualRateBps, 275);
    await detail("products", prod.productId);
    await m.locator("summary").filter({ hasText: "Previous versions" }).click();
    await ref("Compared with current terms");
    await shot(m, "27-versions");
    const mobile = [
      ["products?record=" + prod.productId, "20-product", "Request approval of terms"],
      ["investments?record=" + inv.investmentId, "21-investment", "Request rollover"],
      ["finance/ledger?journal=" + reverse.journalId, "22-ledger", "CASH"],
      ["finance/reconciliation?record=" + candidate.itemId, "23-reconciliation", "Matched"],
      ["approvals?approval=" + s.pending[0].approval.id, "24-approvals", "View source record"],
      ["maturities?record=" + mid, "25-maturity", "Settled"],
      ["transactions?record=" + txn.transactionId, "26-transaction", "View posted journal"],
    ];
    await m.setViewportSize({ width: 390, height: 844 });
    for (const [route, name, marker] of mobile) {
      await goto(m, route);
      await ref(marker);
      await shot(m, name + "-mobile");
      const width = await m.evaluate(() => document.documentElement.scrollWidth);
      console.log("Mobile width", name, width);
      assert.equal(width, 390, name + " page must fit the viewport");
    }
    await goto(m, "users?accountId=" + account.accountId);
    await m.getByText(account.accountId, { exact: true }).waitFor();
    await shot(m, "29-linked-account-mobile");
    assert.equal(await m.evaluate(() => document.documentElement.scrollWidth), 390);
    const contract = fs.readFileSync("fixtures/contracts/STARFETCH_A4_A5_SHARED_CONTRACT.md", "utf8");
    const pairs = [...contract.matchAll(/^\| (GET|POST|PATCH) (\/\S+) \|/gm)];
    assert.equal(pairs.length, 26);
    for (const [, method, path] of pairs) {
      assert.ok(s.routes.has(method + " " + path.replace(/\{\w+\}/g, "{}")), method + " " + path);
      console.log("PASS signed synthetic round trip", method, path);
    }
    assert.equal(s.count.decided, 18);
    assert.equal(s.count.stale, 2);
    assert.equal(s.count.replay, 1);
    const before = s.db["/transactions"].length;
    const prepare = async (note) => {
      await click(m, "Prepare transaction");
      await select("accountId", account.accountId);
      await select("type", "DEPOSIT");
      await fill({ amountMinor: amount, note });
      await review();
      await click(m, "Confirm draft");
    };
    const draftNote = "Synthetic interrupted deposit";
    await goto(m, "transactions");
    s.fault = "uncertain";
    await prepare(draftNote);
    await btn(m, "Retry identical request").waitFor();
    const savedKeys = s.keys.size;
    assert.equal(s.db["/transactions"].length, before + 1);
    await m.reload({ waitUntil: "domcontentloaded" });
    await m.getByText(/A previous draft may have been saved/).waitFor();
    await prepare("Different payload");
    await m.getByText(/Another draft in this tab/).waitFor();
    assert.equal(s.keys.size, savedKeys);
    await m.reload({ waitUntil: "domcontentloaded" });
    await prepare(draftNote);
    await btn(m, "Retry identical request").waitFor();
    assert.equal(s.count.replay, 1);
    await shot(m, "30-recovered-draft-mobile");
    await click(m, "Retry identical request");
    await m.getByText("Draft saved.", { exact: false }).waitFor();
    assert.equal(s.db["/transactions"].length, before + 1);
    assert.equal(s.count.replay, 2);
    assert.equal(s.keys.size, savedKeys);
    assert.equal(
      await m.evaluate(
        () => Object.keys(sessionStorage).filter((k) => k.startsWith("sf.a45.pending.")).length,
      ),
      0,
    );
    await click(m, "Reload records");
    await click(m, "Prepare transaction");
    await field("amountMinor").waitFor();
    console.log(
      "PASS document reload retained the original key, blocked changed input and created one deposit draft only",
    );
    console.log(
      "PASS independent decisions, exact step-up bytes, versions, linked reversal and no repricing",
      s.count,
    );
  } finally {
    await browser.close();
  }
};
