import assert from "node:assert/strict";

import {
  logout,
  regenerateRecoveryCodes,
  rotateTotp,
  revokeFactor,
  login,
} from "../lib/admin-api/auth-client";

async function main() {
  const originalFetch = globalThis.fetch;
  const requests: RequestInit[] = [];

  globalThis.fetch = async (_input, init) => {
    requests.push(init ?? {});

    return new Response(
      JSON.stringify({ data: {} }),
      {
        status: 200,
        headers: {
          "Content-Type": "application/json"
        }
      }
    );
  };

  try {
    const token = "synthetic-step-up-token";

    await regenerateRecoveryCodes(token);
    await rotateTotp(token);
    await revokeFactor("synthetic-factor-id", token);
    await logout();

    assert.equal(requests.length, 4);

    for (const request of requests) {
      assert.equal(request.method, "POST");
      assert.equal(request.body, undefined);
      assert.equal(request.credentials, "same-origin");
    }

    for (const request of requests.slice(0, 3)) {
      assert.equal(
        new Headers(request.headers).get("x-sf-step-up"),
        token
      );
    }

    assert.equal(
      new Headers(requests[2].headers).get("x-sf-factor-id"),
      "synthetic-factor-id"
    );

    await login(
      "synthetic@example.invalid",
      "synthetic-password"
    );

    assert.deepEqual(
      JSON.parse(String(requests[4].body)),
      {
        email: "synthetic@example.invalid",
        password: "synthetic-password"
      }
    );

    console.log("PASS: All four bodyless operations.");
    console.log("PASS: Step-up and factor headers preserved.");
    console.log("PASS: Login still sends its JSON body.");
  } finally {
    globalThis.fetch = originalFetch;
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
