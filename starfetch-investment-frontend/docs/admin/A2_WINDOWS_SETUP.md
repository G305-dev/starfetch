# A2 — Windows Setup Guide (PowerShell)

For Emmanuel, applying and running the A2 admin integration on Windows.

Written for **Windows PowerShell 5.1** (the one built into Windows 10/11) and
**PowerShell 7+**. Where the two differ, it is called out. Nothing here needs
WSL, Git Bash, or a Linux box.

If you are on a Mac or Linux machine, the equivalent commands are in
`A2_APPLY_CHECKLIST.md`; this document is the Windows path.

---

## 0. What you need first

| Requirement | Check with | Notes |
|---|---|---|
| Windows 10 / 11 | `[System.Environment]::OSVersion.Version` | Any current build is fine |
| Node.js 20 or 22 LTS | `node --version` | 18 is **not** sufficient for Next 15 |
| npm 10+ | `npm --version` | Ships with Node |
| Git for Windows | `git --version` | Provides `git apply` and a CA bundle |
| The repository | `Test-Path .\starfetch-investment-frontend` | Baseline commit `6f35256` |

```powershell
node --version    # expect v20.x or v22.x
npm --version
git --version
```

If `node` is not recognised, install Node 20 LTS from nodejs.org, then **open a
new window** — the installer updates `PATH` only for new sessions. An old window
will keep saying "not recognised" and look like a broken install.

---

## 1. Apply the patch

You should be on the baseline commit before applying.

```powershell
cd C:\Projects\starfetch-investment-frontend      # adjust to where your clone is

git status --short          # must be empty; commit or stash anything you have
git rev-parse HEAD          # must start with 6f35256
```

Check the patch applies **before** touching your working tree:

```powershell
git apply --check --verbose ..\STARFETCH_ADMIN_PHASE_A2_FRONTEND_INTEGRATION_ACCEPTANCE.patch
```

Nothing printed means it will apply. Any output means it will **not** — stop,
and do not use `--force`. Send the output back; a failed context means the
baseline is not what the patch expects, and forcing it produces a broken tree
that still compiles in places.

Apply:

```powershell
git apply --verbose ..\STARFETCH_ADMIN_PHASE_A2_FRONTEND_INTEGRATION_ACCEPTANCE.patch
```

Then confirm you got what was intended. The cumulative patch touches **62 files**:

```powershell
(git status --short | Measure-Object -Line).Lines   # expect 62
git diff --stat | Select-Object -Last 1             # expect 62 files changed
```

Count them rather than eyeballing the list. A short count means the patch applied
partially, which `git apply` should refuse but which a hand-merged tree can still
produce.

---

## 2. Restore dependencies and verify

```powershell
npm ci
```

`npm ci` (not `npm install`) installs exactly the lockfile. If it fails on
`package-lock.json` being out of sync, stop and report it — that would mean the
patch changed a dependency without the lockfile, which it is not supposed to do.

Run the gates in this order. Each one is cheap and catches a different class of
problem; running the build first hides TypeScript errors behind a slower failure.

```powershell
npx tsc --noEmit
```
Expect **no output** and exit code 0.

```powershell
node tests\a2\run-all.mjs
```
Expect `ALL SUITES PASSED` and **443/443 assertions across 13 suites**. The suite
count and the assertion total are both printed; check both. A suite that reports
`0/0` has FAILED to run, and the runner marks it as a failed suite rather than a
pass.

```powershell
$env:NEXT_TELEMETRY_DISABLED="1"; npx next build
```
Expect `Compiled successfully`. A first build on Windows takes 2–5 minutes; it is
not hung at "Creating an optimized production build" unless it stays there past
ten.

### If PowerShell refuses to run a script

You may see:

> `npx.ps1 cannot be loaded because running scripts is disabled on this system`

That is the default execution policy. It is a per-session setting; changing it
for the current window only is the safe form:

```powershell
Set-ExecutionPolicy -Scope Process -ExecutionPolicy Bypass
```

Do **not** run `Set-ExecutionPolicy Unrestricted -Scope LocalMachine`. It lowers a
machine-wide protection to work around a per-session inconvenience.

---

## 3. Environment file

```powershell
Copy-Item .env.example .env.local
notepad .env.local
```

`REPLACE_ME` markers must all be gone before the app will sign a single request.

### 3.1 The variables that actually exist

**Every name below is read by the code in this package.** Nothing else is honoured,
and there is no alias table: a name that is not listed here has no effect, so a typo
fails loudly rather than silently.

Apps and harness read the same two signing variables, which is what lets a locally
generated test key work end to end.

| Variable | Read by | Required | What it does |
|---|---|---|---|
| `PUBLIC_HOSTNAMES` | `lib/admin/host-policy.ts` | **yes** — unset is fatal | Comma-separated public site hosts, e.g. `starfetchinvestltd.com.ng` |
| `ADMIN_HOSTNAMES` | `lib/admin/host-policy.ts` | no, but the portal is unreachable without it | Comma-separated admin hosts, e.g. `admin.starfetchinvestltd.com.ng` |
| `ADMIN_LOCAL_DEV_HOST` | `lib/admin/host-policy.ts` | no (default `localhost`) | The dev-only host, honoured only when `NODE_ENV !== production` |
| `ADMIN_ALLOW_LOCALHOST` | `lib/admin/host-policy.ts` | no | `"true"` permits the local dev host — dev builds only |
| `ADMIN_BACKEND_URL` | the admin BFF | yes for integration | The real backend origin. A production build accepts **https only** |
| `ADMIN_BFF_HMAC_KEY_ID` | the admin BFF **and** the synthetic stub | yes | Key id sent as `x-sf-key-id`; the stub checks it matches its own copy |
| `ADMIN_BFF_HMAC_SECRET` | the admin BFF **and** the synthetic stub | yes | base64url secret. The BFF signs with the decoded bytes; the backend verifies with the same bytes |
| `ADMIN_STAFF_SESSION_COOKIE` | the admin BFF | yes | Session cookie name, e.g. `__Host-sf_admin_session` |
| `ADMIN_STAFF_INTEGRATION_ENABLED` | the admin BFF | **local runs only** | Set to `approved-v1` to open the release gate. Leave unset in production |
| `ADMIN_RELEASE_APPROVED` | the admin BFF | **local runs only** | `"true"` opens the second gate. Leave unset in production |

The two release gates are deliberately separate, and **both stay closed in
production** until release approval is recorded. For a local Windows run where you
want the portal to work, set both; if you are checking the disabled state, unset both
and the protected pages correctly answer 503.

### 3.2 Path separators

An unquoted `C:\certs\admin.key` is read with escape sequences — `\c`, `\a` — and
silently becomes a different path. Quote it and use forward slashes:

```
LOCAL_TLS_CERT="C:/certs/admin-dev.crt"
LOCAL_TLS_KEY="C:/certs/admin-dev.key"
```

(Those two names are consumed by the harness and by your own `next dev` HTTPS
wrapper, not by the BFF.)

### 3.3 Generate the signing material on the machine

Do not copy a secret from anywhere, including from this package — no secret and no
private key is shipped in it.

```powershell
$bytes = New-Object byte[] 32
[System.Security.Cryptography.RandomNumberGenerator]::Fill($bytes)
$secret = [Convert]::ToBase64String($bytes).Replace('+','-').Replace('/','_').TrimEnd('=')
$secret
```

`RandomNumberGenerator::Fill` exists on .NET Core and PowerShell 7. On Windows
PowerShell 5.1 use the older call:

```powershell
$rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
$bytes = New-Object byte[] 32
$rng.GetBytes($bytes)
[Convert]::ToBase64String($bytes).Replace('+','-').Replace('/','_').TrimEnd('=')
$rng.Dispose()
```

**The same two values must reach both sides.** Give the secret and the key id to
David's side to provision against the backend, or take the pair he issues for this
environment. The two copies must be **byte-identical**: the BFF signs with the
decoded bytes, the backend verifies with its own copy, and a mismatch fails as
`SIGNATURE_INVALID` with no useful detail — deliberately, so the error cannot help
an attacker narrow it.

For the LOCAL synthetic backend there is nothing to provision: `a2-stub.cjs` reads
`ADMIN_BFF_HMAC_SECRET` and `ADMIN_BFF_HMAC_KEY_ID` from the same environment, so a
single throwaway pair set once is shared consistently by the frontend and the stub.

```powershell
# One pair, used by BOTH the portal and the stub. Throwaway; never reused.
$env:ADMIN_BFF_HMAC_KEY_ID = "local-windows-key-1"
$env:ADMIN_BFF_HMAC_SECRET = "<the value generated above>"
```

### 3.4 The harness variables

These belong to the evidence rig, not to the application. `a2-stub.cjs`,
`proxy.cjs` and the browser suites read them.

| Variable | Used by | Meaning |
|---|---|---|
| `A2_APP_DIR` | harness / evidence runner | Where the portal checkout is. **Point it at the isolated patched checkout**, not at any other copy of the repo |
| `A2_HARNESS_DIR` | the test shell scripts | Where this harness lives |
| `A2_CERT_DIR` | stub and proxy | Directory holding `stub-cert.pem` / `stub-key.pem`. The stub validates TLS against it, so regenerating the certs means restarting **both** |
| `A2_STUB_PORT` | stub | Port the synthetic backend listens on (default `4020`) |
| `A2_PROXY_PORT` / `PROXY_PORT` | proxy | TLS proxy port (default `3443`) |
| `PROXY_BIND` | proxy | **Loopback only.** Anything else exits 2 before it even looks for a certificate |
| `A2_EVIDENCE_DIR` | test shell scripts | Where logs, evidence and captures are written |
| `A2_PROXY_NO_AUTOSTART` | proxy | `1` makes `proxy.cjs` load without binding or reading a certificate |
| `UPSTREAM_LOG` / `CAPTURE_OUT` | proxy / capture | Where the request record is written |
| `STUB_PORT` | `scripts/admin-host-http-check.cjs` | Port its own recording stub listens on (default `4311`) |
| `STUB_TRACE` | stub | `1` prints step-up binding refusals with the bound vs requested target |
| `A2_ONLY` | evidence runner | Restrict an evidence run to named scenarios. Those scenes are then NOT independently runnable |

A harness that cannot find `A2_APP_DIR` will drive the WRONG checkout — or none —
and the run will look like a product failure. Set it explicitly:

```powershell
$env:A2_APP_DIR = "C:\work\starfetch-a2-patched"   # the isolated patched checkout
```

---

## 4. Local HTTPS for `__Host-` cookies

The admin session cookie is `__Host-sf_admin_session`, which requires `Secure`,
`Path=/`, and **no `Domain`** attribute. A plain-HTTP origin cannot set it, so
`http://localhost` will not hold an admin session.

Two ways forward, and the first is usually right:

1. **Let the platform terminate TLS.** If you are testing against staging or any
   deployed environment, you never do this locally.

2. **Generate a local development certificate.** With `mkcert`, which installs
   its own local CA so Windows trusts it:

   ```powershell
   choco install mkcert -y       # or: scoop install mkcert
   mkcert -install
   New-Item -ItemType Directory -Force C:\certs | Out-Null
   mkcert -cert-file C:\certs\admin-dev.crt -key-file C:\certs\admin-dev.key `
          admin.starfetchinvestltd.com.ng localhost 127.0.0.1
   ```

   `-install` adds the CA to the Windows trust store, which is why the browser
   accepts the certificate without a warning. Do not add per-certificate
   exceptions in Chrome by hand; they silently expire and produce confusing
   `NET::ERR_CERT_AUTHORITY_INVALID` errors later.

The certificate must cover the **exact** admin hostname. A certificate for
`localhost` alone will be rejected for `admin.starfetchinvestltd.com.ng` — the
subject alternative names (SANs) are what browsers actually check, and a CN alone
has been ignored by every browser for years.

Verify what a certificate actually contains, rather than trusting the filename:

```powershell
$cert = New-Object System.Security.Cryptography.X509Certificates.X509Certificate2("C:\certs\admin-dev.crt")
$cert.Subject
$cert.Extensions | Where-Object { $_.Oid.FriendlyName -eq "Subject Alternative Name" } |
  ForEach-Object { $_.Format($false) }
```

Both hostnames must appear in that SAN output.

To map the admin hostname to your machine locally (needs an Administrator window
once):

```powershell
Add-Content C:\Windows\System32\drivers\etc\hosts "127.0.0.1 admin.starfetchinvestltd.com.ng"
```

---

## 5. Run it

```powershell
$env:NEXT_TELEMETRY_DISABLED="1"
npm run dev
```

The app comes up on `https://admin.starfetchinvestltd.com.ng:3000` if you wired
the dev server to the certificate, or `http://localhost:3000` otherwise — in
which case the admin session cookie will not persist, and sign-in will appear to
"succeed then immediately forget you". That is the `__Host-` rule, not a bug.

Background processes on Windows are best run in their own window rather than with
`&` — the `&` form backgrounds a job that dies with the window, and its output
goes somewhere you cannot see.

---

## 5a. Run the A2 evidence suite (optional, but this is what proves it works)

The behaviour suites in `tests\a2\` are plain Node and run anywhere. The BROWSER
suite drives the real portal in Chromium against the synthetic backend through the
TLS proxy, so it needs the whole rig standing up.

```powershell
$env:A2_APP_DIR     = "C:\work\starfetch-a2-patched"   # the isolated patched checkout
$env:A2_HARNESS_DIR = "C:\work\a2-harness"
$env:A2_EVIDENCE_DIR = "C:\work\a2-evidence"
$env:ADMIN_BFF_HMAC_KEY_ID = "local-windows-key-1"
$env:ADMIN_BFF_HMAC_SECRET = "<the value you generated in §3.3>"

# Playwright, once per machine
npx playwright install chromium
npx playwright install-deps chromium    # not available on Windows; see below

# The Round 7 mutation-safety scenarios
bash tests/a2/round7-hotfix.sh
```

**`install-deps` does not exist on Windows** — it is the Linux package installer.
On Windows the Chromium build needs no separate system libraries, so run only
`npx playwright install chromium`. If the browser fails to launch, the message
names the missing library; do not guess.

**`bash`** comes from Git for Windows and is the shell the harness scripts are
written in. If you would rather not use it, start the three processes yourself in
three windows, in this order, and run the suite in a fourth:

```powershell
# window 1 — synthetic backend
node $env:A2_HARNESS_DIR\a2-stub.cjs

# window 2 — portal (production build)
$env:NODE_EXTRA_CA_CERTS = "$env:A2_HARNESS_DIR\stub-cert.pem"
npx next start -p 3130

# window 3 — TLS proxy (loopback only; anything else exits 2)
$env:PROXY_BIND = "127.0.0.1"
node $env:A2_HARNESS_DIR\proxy.cjs

# window 4 — the scenarios
$env:R7_BASE = "https://admin.starfetchinvestltd.com.ng:3443"
$env:A2_STUB_PORT = "4020"
node tests\a2\round7-mutation-safety.browser.cjs
```

Expect `6/6 scenarios passed`. The suite prints `SKIPPED` and exits 3 if `R7_BASE`
is unset — that is not a pass.

The harness suites need no browser at all:

```powershell
cd $env:A2_HARNESS_DIR
node tests\proxy-bind.test.cjs         # 22/22, and runs with NO certificates present
node tests\portability.test.cjs        # 12/12
node tests\step-up-binding.test.cjs    # 39/39
node tests\lost-response.test.cjs      # 23/23
```

### What has and has not been executed on Windows

**None of this guide has been executed on Windows.** It was written on Linux
against the same commands, and every variable name, port and file path in it has
been checked against the code that reads it — but "the names are right" is not
"the run succeeded". Treat §1–§5a as unproven on Windows until someone runs them
and reports back.

Specifically unproven on Windows: `git apply` of this patch, `npm ci`, `next build`,
the Playwright install, `bash tests/a2/round7-hotfix.sh`, and the PowerShell syntax
of every snippet above. Everything listed in §2 and §5a HAS been executed on Linux
and its result is in the package logs.

---

## 6. Known Windows-specific things

**Line endings.** If `git status` shows files as modified immediately after
applying the patch, with no content change, your `core.autocrlf` is rewriting
them. Set it per-repo rather than machine-wide:

```powershell
git config core.autocrlf false
git checkout -- .
git apply --verbose ..\STARFETCH_ADMIN_PHASE_A2_FRONTEND_INTEGRATION.patch
```

**Path length.** Windows still defaults to a 260-character path limit in some
configurations. Deep `node_modules` trees can exceed it under a nested project
directory. If you see `ENAMETOOLONG` or a file simply cannot be created:

```powershell
git config --system core.longpaths true
```

That needs an Administrator window, and a reboot is not required but a new shell
is. Alternatively clone to `C:\a2`, which is short enough to make the problem
disappear.

**Antivirus and `next build`.** Real-time scanning can make a Windows build two to
four times slower, and occasionally locks a file mid-write so the build fails with
`EPERM` or `EBUSY` in `.next`. Retry once; if it repeats, exclude the project
directory from real-time scanning rather than disabling it globally.

**`curl` is not `curl`.** In PowerShell 5.1, `curl` is an alias for
`Invoke-WebRequest`, which has different flags and no `-X`. Use `curl.exe`
(the real one, shipped with Windows 10+) or `Invoke-RestMethod`. This matters when
copying any verification command from a Unix-oriented document.

**Environment variables set in PowerShell do not persist.** `$env:FOO="bar"` lasts
for that window. A new window will not have it, and a build that worked a minute
ago will fail for no visible reason. `.env.local` is the durable place for app
config.

---

## 7. What is deliberately absent

- **No private key, secret, or certificate** is in this package. Every one is
  generated on the machine that uses it.
- **No `env.sh`.** It was a Linux shell script holding the evidence-run secrets.
  `.env.example` replaces it with placeholders, as it must be.
- **No `node_modules`, no `.next`, no build output, no `.zip` of binaries.**
- **No hardcoded `/etc/ssl/...` or `/certs/...` paths.** Certificate locations are
  environment values, quoted, with forward slashes.
