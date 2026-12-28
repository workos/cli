#!/bin/sh
# Command-contract smoke for a compiled workos binary.
#
# Asserts the non-TTY contract documented in CLAUDE.md against real command
# executions: exit codes (0 success, 1 error, 4 auth required), structured
# JSON errors on stderr, and JSON output on stdout. Everything here is
# offline-safe — CI runs it inside a --network none container, and release
# smoke runs it on native hardware for every platform binary. Exit code 2
# (canceled) needs an interactive session and is covered by unit tests.
#
# POSIX sh only: this runs in debian-slim and Alpine containers (no bash)
# and under Git Bash on the Windows runners.
#
# With WORKOS_API_KEY, also run an authenticated connection list and a
# create → get → delete organization round-trip through `workos api`.
# CI passes a dedicated staging-environment key; fork PRs receive no secrets
# and skip it. The offline contract checks always run with the key withheld, so the
# exit-4 assertion stays deterministic.
#
# Usage: [WORKOS_API_KEY=sk_...] sh command-smoke.sh /path/to/workos
set -u

# Keep the binary address valid when a check changes working directory.
BIN="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
fails=0

pass() { echo "  ok: $1"; }
fail() {
  echo "FAIL: $1"
  fails=$((fails + 1))
}

# Sandbox the config/home so host auth state can never leak in; the Windows
# binary reads USERPROFILE, which needs a Windows-style path under Git Bash.
SANDBOX=$(mktemp -d) || exit 1
if command -v cygpath >/dev/null 2>&1; then
  USERPROFILE=$(cygpath -w "$SANDBOX") || exit 1
else
  USERPROFILE="$SANDBOX"
fi
export USERPROFILE
export HOME="$SANDBOX"
export WORKOS_TELEMETRY=false

# Withhold the key from the offline contract checks; the authenticated
# section reinjects it per command.
SMOKE_API_KEY="${WORKOS_API_KEY:-}"
unset WORKOS_API_KEY

ORG_ID=""
org_deleted=1
cleanup() {
  # Never orphan the round-trip organization in the shared staging
  # environment, even when a check between create and delete fails.
  if [ -n "$ORG_ID" ] && [ "$org_deleted" -eq 0 ]; then
    WORKOS_API_KEY="$SMOKE_API_KEY" "$BIN" api "/organizations/$ORG_ID" -X DELETE -y --insecure-storage >/dev/null 2>&1 || true
  fi
  rm -rf "$SANDBOX"
}
trap cleanup EXIT

out=$("$BIN" --version 2>/dev/null)
code=$?
if [ "$code" -eq 0 ] && [ -n "$out" ]; then pass "--version prints a version ($out)"; else fail "--version (exit $code)"; fi

"$BIN" --help >/dev/null 2>&1
code=$?
if [ "$code" -eq 0 ]; then pass "--help exits 0"; else fail "--help (exit $code)"; fi

out=$("$BIN" auth status --json --insecure-storage 2>/dev/null)
code=$?
case "$out" in
  *'"authenticated"'*) json_ok=1 ;;
  *) json_ok=0 ;;
esac
if [ "$code" -eq 0 ] && [ "$json_ok" -eq 1 ]; then pass "auth status --json reports state, exit 0"; else fail "auth status --json (exit $code): $out"; fi

out=$("$BIN" skills list --json 2>/dev/null)
code=$?
case "$out" in
  '['* | '{'*) json_ok=1 ;;
  *) json_ok=0 ;;
esac
if [ "$code" -eq 0 ] && [ "$json_ok" -eq 1 ]; then pass "skills list --json emits JSON, exit 0"; else fail "skills list --json (exit $code)"; fi

out=$("$BIN" api ls users --json 2>/dev/null)
code=$?
case "$out" in
  *'"data"'*) json_ok=1 ;;
  *) json_ok=0 ;;
esac
if [ "$code" -eq 0 ] && [ "$json_ok" -eq 1 ]; then pass "api ls users --json lists endpoints from the embedded spec, exit 0"; else fail "api ls users --json (exit $code)"; fi

# Auth-required commands must exit 4 with a structured JSON error on stderr —
# the contract agents and CI pipelines depend on (gh CLI convention).
err=$("$BIN" organization list --json --insecure-storage 2>&1 >/dev/null)
code=$?
case "$err" in
  *'"error"'*'"code"'*) json_ok=1 ;;
  *) json_ok=0 ;;
esac
if [ "$code" -eq 4 ] && [ "$json_ok" -eq 1 ]; then pass "unauthenticated organization list exits 4 with structured error"; else fail "organization list contract (exit $code, want 4): $err"; fi

err=$("$BIN" definitely-not-a-command 2>&1 >/dev/null)
code=$?
case "$err" in
  *'"error"'*) json_ok=1 ;;
  *) json_ok=0 ;;
esac
if [ "$code" -eq 1 ] && [ "$json_ok" -eq 1 ]; then pass "unknown command exits 1 with structured error"; else fail "unknown command contract (exit $code, want 1): $err"; fi

# Unsupported Pages Router installs must stop before provisioning, even with --force --router app.
pages_project="$SANDBOX/pages-project"
mkdir -p "$pages_project/src/pages"
printf '%s\n' 'export default function App() {}' >"$pages_project/src/pages/_app.tsx"
printf '%s\n' '{"dependencies":{"next":"16.0.0"}}' >"$pages_project/package.json"
for command in install integrate; do
  err=$("$BIN" "$command" --install-dir "$pages_project" --force --router app --json --insecure-storage 2>&1 >/dev/null)
  code=$?
  case "$err" in
    *'"code":"unsupported_nextjs_router"'*) json_ok=1 ;;
    *) json_ok=0 ;;
  esac
  if [ "$code" -eq 1 ] && [ "$json_ok" -eq 1 ] && [ ! -e "$pages_project/.env.local" ] && [ ! -e "$pages_project/src/app" ]; then
    pass "$command declines Pages Router before project writes or login"
  else
    fail "$command Pages Router preflight (exit $code): $err"
  fi
done

# Without the --router pages opt-in, --json declines a Pages-only project with
# the opt-in in its recovery hints and writes nothing to stdout.
out=$("$BIN" install --install-dir "$pages_project" --json --insecure-storage 2>"$SANDBOX/pages-err")
code=$?
err=$(cat "$SANDBOX/pages-err")
case "$err" in
  *'"code":"unsupported_nextjs_router"'*'"recovery"'*'install --router pages'*) json_ok=1 ;;
  *) json_ok=0 ;;
esac
if [ "$code" -eq 1 ] && [ "$json_ok" -eq 1 ] && [ -z "$out" ] && [ ! -e "$pages_project/.env.local" ]; then
  pass "install --json declines Pages Router with the authkit-react opt-in hint and a clean stdout"
else
  fail "install --json Pages Router decline (exit $code, stdout: $out): $err"
fi

# A URL credential in a flag must never be echoed back in the opt-in hint.
out=$("$BIN" install --install-dir "$pages_project" --redirect-uri 'https://user:smoke-secret-7@app.example.test/' \
  --json --insecure-storage 2>"$SANDBOX/pages-userinfo-err")
code=$?
err=$(cat "$SANDBOX/pages-userinfo-err")
case "$out$err" in
  *smoke-secret-7*) leaked=1 ;;
  *) leaked=0 ;;
esac
if [ "$code" -eq 1 ] && [ "$leaked" -eq 0 ] && [ -z "$out" ]; then
  pass "install --json Pages Router decline does not echo URL credentials"
else
  fail "install --json Pages Router decline leaked or failed (exit $code, stdout: $out): $err"
fi

# A pre-existing sign-in page must not be overwritten by a route handler.
signin_project="$SANDBOX/signin-project"
mkdir -p "$signin_project/src/app/(auth)/sign-in"
printf '%s\n' '{"dependencies":{"next":"16.0.0"}}' >"$signin_project/package.json"
printf '%s\n' 'export default function Layout() {}' >"$signin_project/src/app/layout.tsx"
printf '%s\n' 'export default function ExistingSignIn() {}' >"$SANDBOX/original-signin"
cp "$SANDBOX/original-signin" "$signin_project/src/app/(auth)/sign-in/page.tsx"
err=$("$BIN" install --install-dir "$signin_project" --force --json --insecure-storage 2>&1 >/dev/null)
code=$?
case "$err" in
  *'"code":"conflicting_sign_in_route"'*) json_ok=1 ;;
  *) json_ok=0 ;;
esac
if [ "$code" -eq 1 ] && [ "$json_ok" -eq 1 ] && [ ! -e "$signin_project/.env.local" ] && cmp -s "$SANDBOX/original-signin" "$signin_project/src/app/(auth)/sign-in/page.tsx"; then
  pass "install preserves an existing grouped sign-in page before provisioning"
else
  fail "sign-in page preflight (exit $code): $err"
fi

# Doctor must use installed tools, not shims planted in its project directory.
# This runs against the shipped Bun binary on native Windows release runners,
# where CWD-first lookup is implicit. Do not emulate it with "." in POSIX PATH:
# Bun 1.3.x resolves relative PATH entries before applying the child's cwd.
probe_project="$SANDBOX/untrusted project"
probe_tools="$SANDBOX/installed tools"
probe_marker="$SANDBOX/planted-ran"
mkdir -p "$probe_project" "$probe_tools" "$SANDBOX/.claude" "$SANDBOX/.codex"
printf '%s\n' '{"name":"probe-project","private":true}' >"$probe_project/package.json"
printf '%s\n' '{}' >"$probe_project/package-lock.json"
if command -v cygpath >/dev/null 2>&1; then
  probe_path="$probe_tools:$PATH"
  WORKOS_EXEC_MARKER=$(cygpath -w "$probe_marker") || exit 1
  for tool in node npm claude codex; do
    printf '@echo off\r\necho v98.76.54\r\n' >"$probe_tools/$tool.cmd"
    printf '@echo off\r\necho planted> "%%WORKOS_EXEC_MARKER%%"\r\necho v0.0.0\r\n' >"$probe_project/$tool.bat"
  done
else
  probe_path="$probe_tools:$PATH"
  WORKOS_EXEC_MARKER="$probe_marker"
  for tool in node npm claude codex; do
    printf '#!/bin/sh\necho v98.76.54\n' >"$probe_tools/$tool"
    printf '#!/bin/sh\necho planted > "$WORKOS_EXEC_MARKER"\necho v0.0.0\n' >"$probe_project/$tool"
    chmod +x "$probe_tools/$tool" "$probe_project/$tool"
  done
fi
export WORKOS_EXEC_MARKER
out=$(cd "$probe_project" && PATH="$probe_path" "$BIN" doctor --skip-api --skip-ai --json 2>"$SANDBOX/doctor-stderr")
code=$?
# An otherwise-empty project may correctly produce diagnostic errors, exit 1.
case "$out" in
  *'"nodeVersion": "v98.76.54"'*'"packageManagerVersion": "v98.76.54"'*) json_ok=1 ;;
  *) json_ok=0 ;;
esac
if [ "$code" -le 1 ] && [ "$json_ok" -eq 1 ] && [ ! -e "$probe_marker" ]; then
  pass "doctor ignores repo-local binaries and runs installed tool shims"
else
  fail "doctor tool isolation (exit $code): $out $(cat "$SANDBOX/doctor-stderr")"
fi
# Prove the MCP availability probes actually ran, rather than passing because
# the fake clients were not detected in this platform's home directory.
case "$out" in
  *'"agent": "Claude Code"'*'"agent": "Codex"'*) pass "doctor probes both installed MCP clients" ;;
  *) fail "doctor did not probe both MCP clients" ;;
esac

# ---- Authenticated commands (opt-in via WORKOS_API_KEY) ----
if [ -n "$SMOKE_API_KEY" ]; then
  # On failure, surface the CLI's structured stderr error — it never
  # contains key material (keys are masked in all output).
  err_file="$SANDBOX/stderr"
  out=$(WORKOS_API_KEY="$SMOKE_API_KEY" "$BIN" connection list --json --insecure-storage 2>"$err_file")
  code=$?
  case "$out" in
    *'"data"'*) json_ok=1 ;;
    *) json_ok=0 ;;
  esac
  if [ "$code" -eq 0 ] && [ "$json_ok" -eq 1 ]; then pass "authenticated connection list exits 0 with data"; else fail "authenticated connection list (exit $code): $(cat "$err_file")"; fi

  # `workos api` pretty-prints, so allow spaces when parsing the ID.
  # Mutating API calls require -y in non-interactive mode.
  ORG_NAME="cli-smoke-$$-$(date +%s)"
  out=$(WORKOS_API_KEY="$SMOKE_API_KEY" "$BIN" api /organizations -d "{\"name\":\"$ORG_NAME\"}" -y --insecure-storage 2>"$err_file")
  code=$?
  # Org ids are org_<alphanumeric>; the closing-quote anchor keeps nested
  # org_domain_* ids from matching.
  ORG_ID=$(printf '%s' "$out" | sed -n 's/.*"id": *"\(org_[A-Za-z0-9]*\)".*/\1/p')
  if [ "$code" -eq 0 ] && [ -n "$ORG_ID" ]; then
    org_deleted=0
    pass "api organization create returns an id ($ORG_ID)"
  else
    fail "api organization create (exit $code): $out $(cat "$err_file")"
  fi

  if [ -n "$ORG_ID" ]; then
    out=$(WORKOS_API_KEY="$SMOKE_API_KEY" "$BIN" api "/organizations/$ORG_ID" --insecure-storage 2>"$err_file")
    code=$?
    case "$out" in
      *"$ORG_NAME"*) json_ok=1 ;;
      *) json_ok=0 ;;
    esac
    if [ "$code" -eq 0 ] && [ "$json_ok" -eq 1 ]; then pass "api organization get returns the created organization"; else fail "api organization get (exit $code)"; fi

    WORKOS_API_KEY="$SMOKE_API_KEY" "$BIN" api "/organizations/$ORG_ID" -X DELETE -y --insecure-storage >/dev/null 2>&1
    code=$?
    if [ "$code" -eq 0 ]; then
      org_deleted=1
      pass "api organization delete cleans up"
    else
      fail "api organization delete (exit $code) — cleanup trap will retry"
    fi
  fi
else
  echo "  (authenticated checks skipped: WORKOS_API_KEY not set)"
fi

if [ "$fails" -gt 0 ]; then
  echo "command-smoke: $fails check(s) failed"
  exit 1
fi
echo "command-smoke: all checks passed"
