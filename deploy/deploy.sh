#!/usr/bin/env bash
# Deploy one environment from files CI has already placed on this host.
#
#   deploy/deploy.sh production|staging [--release-dir DIR]
#   deploy/deploy.sh <env> --activate --release-dir DIR   # rollback: no migrations
#   deploy/deploy.sh <env> --baseline                     # one-time: record existing migrations as applied
#
# CI builds the frontend and ships deploy/, supabase/functions, supabase/migrations
# and the built bundle. deploy/ci-release.sh keeps each shipment as a release
# under releases/<utc>-<sha7>/, copies it into this checkout (the bundle as
# deploy/dist.new) and runs this script, which turns it into a running release.
# It never builds, and it never reads or writes .env beyond sourcing it.
#
# --activate is the rollback path. It brings back an earlier release's code
# against the schema as it is now, so it skips migrations — safe only because
# migrations stay backward compatible. A change that is not bumps
# deploy/SCHEMA_EPOCH, and ci-release.sh refuses to roll back across it.
#
# The guards come first and they are deliberately blunt. Two stacks share this
# host and one of them holds real payroll data, so every way of pointing the
# wrong release at the wrong database is refused before anything changes.
set -euo pipefail

usage() { echo "usage: deploy.sh production|staging [--baseline | --activate] [--release-dir DIR]" >&2; exit 2; }

ENVIRONMENT="${1:-}"
shift || true
MODE=""
RELEASE_DIR=""
while [ $# -gt 0 ]; do
  case "$1" in
    --baseline|--activate) MODE="$1" ;;
    --release-dir) [ $# -ge 2 ] || usage; RELEASE_DIR="$2"; shift ;;
    *) usage ;;
  esac
  shift
done

case "$ENVIRONMENT" in
  production) EXPECT_PROJECT="ya-mobility";         EXPECT_DIR="/srv/PRO" ;;
  staging)    EXPECT_PROJECT="ya-mobility-staging"; EXPECT_DIR="/srv/PRO-staging" ;;
  *) usage ;;
esac

HERE="$(cd "$(dirname "$0")" && pwd)"
ROOT="$(dirname "$HERE")"
cd "$HERE"

step() { printf '\n== %s\n' "$*"; }

# ── Release record ───────────────────────────────────────────────────────────

MANIFEST=""
if [ -n "$RELEASE_DIR" ]; then
  case "$RELEASE_DIR" in
    "$EXPECT_DIR"/releases/*) ;;
    *) echo "release dir $RELEASE_DIR is not under $EXPECT_DIR/releases" >&2; exit 2 ;;
  esac
  MANIFEST="$RELEASE_DIR/manifest.env"
  [ -f "$MANIFEST" ] || { echo "no manifest.env in $RELEASE_DIR" >&2; exit 2; }
fi
[ "$MODE" != --activate ] || [ -n "$MANIFEST" ] || { echo "--activate needs --release-dir" >&2; exit 2; }

manifest_set() {
  [ -n "$MANIFEST" ] || return 0
  { grep -vE "^$1=" "$MANIFEST" || true; printf '%s=%s\n' "$1" "$2"; } > "$MANIFEST.tmp"
  mv "$MANIFEST.tmp" "$MANIFEST"
}

fail() {
  printf '\nDEPLOY REFUSED: %s\n' "$*" >&2
  # A failed release is marked so rollback never picks it. A failed rollback
  # leaves the earlier release's record as it was.
  if [ "$MODE" != --activate ]; then manifest_set STATUS failed || true; fi
  exit 1
}

# ── Sign-in checks ───────────────────────────────────────────────────────────
# Everything between the two marker lines is also sourced on its own by
# tests/deploy/google-signin-guards.test.ts and run against fake .env files, so
# it may use only its arguments, fail, grep, awk, sha256sum and python3.
# >>> google-signin checks

# One value from an env file: the last line for the key, CR removed. Empty when
# the key, the line's value or the whole file is missing.
env_value() {
  { grep -E "^$2=" "$1" 2>/dev/null || true; } | tail -n 1 | cut -d= -f2- | tr -d '\r'
}

# GOOGLE_SIGNIN_ENABLED is empty, true or false and nothing else. Compose hands
# it to GoTrue, which would read "TRUE" or "1" as on with signup still closed
# and autoconfirm still on; the auth entrypoint therefore stops the container
# for anything but an empty value, true or false, and this refuses the release
# before it gets that far. Switched on, it needs a Google web client id and a
# secret.
#
# Staging and production may share one Google OAuth client (owner decision G3,
# taken 17.09.2026). The risk the owner accepted with it: staging runs a copy of
# production's accounts, so one client is one consent screen and one token
# audience across both environments — a token Google minted for staging carries
# the same audience production trusts, and a change to the client's redirect
# URIs, its branding or its verification state reaches both stacks at once.
#
# So sharing is allowed but never inferred. GOOGLE_CLIENT_SHARED=true has to
# stand in *both* .env files, which makes a shared client a written decision
# rather than an accident of editing. What that still catches is the partial
# mistake: the other environment's client id pasted into GOOGLE_CLIENT_ID while
# no opt-in was written. Only one side carrying the opt-in is a
# misconfiguration too — half a decision — and the refusal names the side that
# is missing it, or holds something other than true. Empty or false means "not
# shared", and any other value is refused like the switch, so a typo never
# reads as "not shared".
#
# Be exact about the limit, because the next person will trust this comment:
# once both files carry the opt-in, this check can no longer tell a deliberate
# share from a wholesale copy of the other environment's .env, since such a
# copy brings the opt-in with it. A copied .env is caught by the PROJECT_NAME
# guard, which runs before this one, and again by the JWT_SECRET, SMTP_HOST,
# COMPOSE_PROFILES and OTP_PEPPER guards. This check does not repeat their work
# — the release path is the wrong place to carry a fourth way of refusing what
# three earlier guards already refuse.
#
# The opt-in is read on the same terms as the comparison it governs: whenever
# GOOGLE_CLIENT_ID is non-empty, whatever the switch says and from whichever
# side deploys, because the id is written into .env before the switch is
# flipped. Its spelling is checked unconditionally, next to the switch's, and
# the peer's the same way once the ids turn out to match. The ids are still
# compared by hash, like OTP_PEPPER; no value read here is ever printed.

# Why one side fails the shared-client rule: the key is absent, or it is there
# and is not the opt-in. Any other value is refused before this is reached, so
# "not true" can only mean false.
shared_optin_problem() {
  case "$1" in
    '') printf 'missing from %s' "$2" ;;
    *)  printf 'not true in %s' "$2" ;;
  esac
}

google_signin_guard() {
  local env_file="$1" peer_env_file="$2" peer_name="${3:-the other environment}"
  local flag shared client_id peer_client_id peer_shared problems
  flag="$(env_value "$env_file" GOOGLE_SIGNIN_ENABLED)"
  case "$flag" in
    ''|true|false) ;;
    *) fail "GOOGLE_SIGNIN_ENABLED must be empty, true or false; .env holds something else" ;;
  esac
  shared="$(env_value "$env_file" GOOGLE_CLIENT_SHARED)"
  case "$shared" in
    ''|true|false) ;;
    *) fail "GOOGLE_CLIENT_SHARED must be empty, true or false; .env holds something else" ;;
  esac
  client_id="$(env_value "$env_file" GOOGLE_CLIENT_ID)"
  if [ "$flag" = true ]; then
    [[ "$client_id" =~ ^[0-9]+-[0-9a-z]+\.apps\.googleusercontent\.com$ ]] \
      || fail "GOOGLE_SIGNIN_ENABLED=true needs GOOGLE_CLIENT_ID, one Google web client id (<number>-<id>.apps.googleusercontent.com)"
    [ -n "$(env_value "$env_file" GOOGLE_CLIENT_SECRET)" ] \
      || fail "GOOGLE_SIGNIN_ENABLED=true needs GOOGLE_CLIENT_SECRET"
  fi
  if [ -n "$client_id" ] && [ -f "$peer_env_file" ]; then
    peer_client_id="$(env_value "$peer_env_file" GOOGLE_CLIENT_ID)"
    if [ "$(printf '%s' "$client_id" | sha256sum | cut -c1-16)" = "$(printf '%s' "$peer_client_id" | sha256sum | cut -c1-16)" ]; then
      peer_shared="$(env_value "$peer_env_file" GOOGLE_CLIENT_SHARED)"
      case "$peer_shared" in
        ''|true|false) ;;
        *) fail "GOOGLE_CLIENT_SHARED in $peer_name's .env must be empty, true or false; it holds something else" ;;
      esac
      problems=""
      [ "$shared" = true ] || problems="$(shared_optin_problem "$shared" "this environment's .env")"
      [ "$peer_shared" = true ] \
        || problems="${problems:+$problems and }$(shared_optin_problem "$peer_shared" "$peer_name's .env")"
      [ -z "$problems" ] \
        || fail "staging and production share a GOOGLE_CLIENT_ID; sharing one Google OAuth client is declared with GOOGLE_CLIENT_SHARED=true in both .env files, and it is $problems"
    fi
  fi
}

# kong.yml must carry the auth-v1-closed service with the three paths and the
# request-termination plugin answering 403. Its entries are read as trimmed
# lines of that one service, comments left out, as ci-release.sh reads them:
# only a line starting with something other than blank space or # ends it.
kong_closed_block_guard() {
  local kong_file="$1" block want
  block="$(awk '
    { sub(/\r$/, "") }
    /^[^ \t#]/ { inside = 0 }
    /^  - name:/ { inside = ($3 == "auth-v1-closed") }
    inside { entry = $0; sub(/^[ \t]+/, "", entry); sub(/[ \t]+$/, "", entry); if (entry != "" && entry !~ /^#/) print entry }
  ' "$kong_file" 2>/dev/null)" || true
  for want in 'paths:' '- /auth/v1/signup' '- /auth/v1/otp' '- /auth/v1/magiclink' '- name: request-termination' 'status_code: 403'; do
    grep -qxF -- "$want" <<<"$block" \
      || fail "deploy/kong.yml has no complete auth-v1-closed block (missing '$want'); GoTrue's signup routes would stay reachable"
  done
}

# What is wrong with GoTrue's /settings answer on stdin for this switch, as one
# line; empty, and status 0, when nothing is. Google on means signup open and
# autoconfirm off, which only the auth entrypoint sets. Every other provider,
# phone, anonymous users and SAML must be off.
auth_settings_problems() {
  python3 -c '
import json, sys
on = sys.argv[1] == "true"
passkey_on = len(sys.argv) > 2 and sys.argv[2] == "true"
try:
    settings = json.load(sys.stdin)
    external = settings["external"]
    actual = {name: external[name] for name in external}
    for name in ("disable_signup", "mailer_autoconfirm", "saml_enabled"):
        actual[name] = settings[name]
except (ValueError, KeyError, TypeError):
    print("no settings answer")
    sys.exit(1)
# Read with a default, never as a required key: GoTrue only began reporting
# passkeys_enabled in v2.188.0, and on the version this stack pins the key is
# absent. Requiring it would refuse every release; defaulting it to False means
# an absent key reads as "passkeys off", which is exactly what it is -- and when
# the switch is on, that same default is what catches an image too old to know
# the variable, a second wall behind the version refusal in passkey_guard.
actual["passkeys_enabled"] = settings.get("passkeys_enabled", False) if isinstance(settings, dict) else False
expected = {name: False for name in external if name not in ("email", "google")}
expected.update({"google": on, "disable_signup": not on, "mailer_autoconfirm": not on, "saml_enabled": False})
expected["passkeys_enabled"] = passkey_on
wrong = ["%s=%s" % (name, str(actual.get(name)).lower()) for name in sorted(expected) if actual.get(name) is not expected[name]]
print(" ".join(wrong))
sys.exit(1 if wrong else 0)
' "$1" "${2:-false}"
}

# The kong service as compose renders it (JSON on stdin), for the throwaway Kong
# that parses kong.yml before the live one is touched: its environment goes to
# the env file $1, created with mode 600, and only its image is printed. Fails
# for an answer without a kong image or environment, or with a value docker's
# env-file format cannot carry.
kong_parse_inputs() {
  python3 -c '
import json, os, sys
try:
    kong = json.load(sys.stdin)["services"]["kong"]
    image, env = kong["image"], kong["environment"]
except (ValueError, KeyError, TypeError):
    sys.exit(1)
if not isinstance(image, str) or not image or not isinstance(env, dict) or not env:
    sys.exit(1)
lines = []
for name in sorted(env):
    value = "" if env[name] is None else str(env[name])
    if "\n" in value or "\r" in value or "=" in name:
        sys.exit(1)
    lines.append("%s=%s\n" % (name, value))
with os.fdopen(os.open(sys.argv[1], os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600), "w") as out:
    out.writelines(lines)
print(image)
' "$1"
}

# stdin to stdout with the value of every key, secret, password or token in the
# env file $1 replaced by its name, so Kong's own error can be shown in a
# release log without the API keys it was rendered with.
redact_env_values() {
  python3 -c '
import re, sys
secret_name = re.compile(r"KEY|SECRET|PASS|TOKEN")
pairs = []
with open(sys.argv[1], encoding="utf-8") as env_file:
    for line in env_file:
        name, _, value = line.rstrip("\n").partition("=")
        if secret_name.search(name) and len(value) >= 4:
            pairs.append((value, "[%s]" % name))
text = sys.stdin.read()
for value, label in sorted(pairs, key=lambda pair: len(pair[0]), reverse=True):
    text = text.replace(value, label)
sys.stdout.write(text)
' "$1"
}

# <<< google-signin checks

# -- Passkey (WebAuthn) sign-in checks ----------------------------------------
# Everything between the two marker lines is also sourced on its own by
# tests/deploy/passkey-config.test.ts and run against fake .env, compose and
# migration fixtures, so it may use only its arguments, fail, env_value (from
# the google-signin block above), grep, awk and python3.
# >>> passkey checks

# The lowest supabase/gotrue this switch may run on, and why this number rather
# than the first one that carries the feature at all:
#
#   v2.188.0  adds passkeys (GOTRUE_PASSKEY_ENABLED and the WEBAUTHN_RP_*
#             block) -- but its release workflow failed and no image was ever
#             published under that tag, so it cannot be pulled.
#   v2.188.1  the first pullable passkey build, code-identical to 2.188.0.
#   v2.189.0  changes the passkey request and response shapes, so browser code
#             written against 2.188.x breaks here.
#   v2.190.0  makes GOTRUE_WEBAUTHN_RP_* authoritative on the MFA WebAuthn path
#             too (before it, that path took rpId/rpOrigins from the request
#             body), and downgrades an incomplete WebAuthn config from a startup
#             error to a warning -- so a half-written .env degrades to
#             "passkeys off" instead of a container that will not boot.
#
# 2.190.0 is the first version where this switch means exactly one thing and
# cannot take the auth service down by being half-configured.
PASSKEY_MIN_GOTRUE=2.190.0

# The GoTrue version the compose file pins, as bare X.Y.Z; empty when the auth
# service names no recognisable supabase/gotrue or supabase/auth tag. Both
# namespaces are published in lockstep and the upstream self-hosting compose
# still says supabase/gotrue, so either is read here.
gotrue_image_version() {
  awk '
    { sub(/\r$/, "") }
    /^[^ \t#]/ { inside = 0 }
    /^  auth:/ { inside = 1 }
    inside && /^[ \t]*image:[ \t]*supabase\/(gotrue|auth):v[0-9]/ {
      line = $0
      sub(/^.*:v/, "", line)
      sub(/[ \t].*$/, "", line)
      print line
      exit
    }
  ' "$1" 2>/dev/null
}

# Is version $1 at least $2? Both bare X.Y.Z. A version carrying a suffix (an
# -rc) compares on its numbers alone, deliberately: running a release candidate
# high enough to know passkeys is the owner's decision, not a release blocker.
version_at_least() {
  python3 -c '
import re, sys
def parts(text):
    found = re.match(r"^(\d+)\.(\d+)\.(\d+)", text or "")
    return tuple(int(g) for g in found.groups()) if found else None
have, want = parts(sys.argv[1]), parts(sys.argv[2])
sys.exit(0 if have is not None and want is not None and have >= want else 1)
' "$1" "$2"
}

# What is wrong with one WebAuthn origin for this relying-party ID, as one line;
# empty when nothing is. The RP ID must be a registrable domain suffix of every
# origin's effective domain, which is why the host has to equal the RP ID or sit
# under it -- otherwise the browser refuses the credential at use time, not at
# configuration time, and the refusal reaches the user and not the release.
# HTTPS only, because a passkey is a credential; and no path, query, fragment or
# credentials, because an origin is scheme, host and port and nothing else.
passkey_origin_problem() {
  local origin="$1" rp_id="$2" host
  case "$origin" in
    https://*) ;;
    http://*) printf 'origin %s is not https' "$origin"; return 0 ;;
    *) printf 'origin %s has no https:// scheme' "$origin"; return 0 ;;
  esac
  host="${origin#https://}"
  case "$host" in
    */*) printf 'origin %s carries a path; an origin is scheme, host and port only' "$origin"; return 0 ;;
    *\?*|*\#*) printf 'origin %s carries a query or fragment' "$origin"; return 0 ;;
    *@*) printf 'origin %s carries credentials' "$origin"; return 0 ;;
  esac
  host="${host%%:*}"
  [ -n "$host" ] || { printf 'origin %s has no host' "$origin"; return 0; }
  [ "$host" != "$rp_id" ] || return 0
  [ "${host%".$rp_id"}" = "$host" ] || return 0
  printf 'origin %s is not %s or a subdomain of it' "$origin" "$rp_id"
}

# PASSKEY_SIGNIN_ENABLED is empty, true or false and nothing else, like the
# Google switch: GoTrue parses GOTRUE_PASSKEY_ENABLED as a Go bool, so "TRUE"
# or "1" would turn passkeys on while every guard here read the value as off.
#
# Switched on it needs the whole relying-party block, because GoTrue's own
# WebAuthnConfiguration.Validate() requires all three of RP ID, display name and
# origins whenever passkeys are enabled.
#
# Two of the refusals are not about shape, and they are why this is a guard
# rather than a paragraph in .env.example:
#
#   1. The image must actually know the variable. On a GoTrue older than
#      PASSKEY_MIN_GOTRUE the passkey values are simply unread:
#      /auth/v1/settings keeps answering without passkeys_enabled, every
#      /auth/v1/passkeys/* route stays 404, and the switch is on in .env and off
#      in the product with nothing anywhere saying so.
#
#   2. The database must admit `passkey` in the platform amr allow-list.
#      app_private.session_amr_permits_platform() requires the session's amr to
#      name `password`. A passkey sign-in records exactly one method, `passkey`,
#      on a brand-new session -- GoTrue issues it through IssueRefreshToken,
#      which creates the session and adds that single claim, and does not append
#      to an existing password session the way MFA verification does. So with
#      this switch on and that function unchanged, a platform operator who signs
#      in with a passkey holds no platform capability at all: platform_can,
#      platform_whoami, is_user_super_admin, the read models and every write RPC
#      refuse together, and the admin panel comes up empty with no error
#      anywhere. Whether a passkey session *should* carry platform rights is a
#      decision about authority and not a shape to validate, so this guard does
#      not take it -- it refuses the switch until a migration has, and names
#      what is missing.
passkey_guard() {
  local env_file="$1" compose_file="$2" migrations_dir="$3"
  local flag rp_id display_name origins image_version problem origin candidate found
  flag="$(env_value "$env_file" PASSKEY_SIGNIN_ENABLED)"
  case "$flag" in
    ''|true|false) ;;
    *) fail "PASSKEY_SIGNIN_ENABLED must be empty, true or false; .env holds something else" ;;
  esac

  rp_id="$(env_value "$env_file" PASSKEY_RP_ID)"
  origins="$(env_value "$env_file" PASSKEY_RP_ORIGINS)"
  display_name="$(env_value "$env_file" PASSKEY_RP_DISPLAY_NAME)"

  # The RP ID's shape is checked whenever it is written and not only when the
  # switch is on, because it is written before the switch is flipped -- and
  # because it is the one value here that cannot be corrected afterwards:
  # changing it invalidates every passkey already registered against it.
  if [ -n "$rp_id" ]; then
    [[ "$rp_id" =~ ^[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$ ]] \
      || fail "PASSKEY_RP_ID must be one bare lowercase domain with no scheme, port, path or trailing dot; .env holds something else"
  fi

  [ "$flag" = true ] || return 0

  [ -n "$rp_id" ] \
    || fail "PASSKEY_SIGNIN_ENABLED=true needs PASSKEY_RP_ID, one bare domain. It cannot be changed later without invalidating every registered passkey"
  [ -n "$display_name" ] \
    || fail "PASSKEY_SIGNIN_ENABLED=true needs PASSKEY_RP_DISPLAY_NAME, the name a browser shows when a passkey is created"
  [ -n "$origins" ] \
    || fail "PASSKEY_SIGNIN_ENABLED=true needs PASSKEY_RP_ORIGINS, a comma-separated list of https origins under PASSKEY_RP_ID"

  while IFS= read -r origin; do
    [ -n "$origin" ] || continue
    problem="$(passkey_origin_problem "$origin" "$rp_id")"
    [ -z "$problem" ] || fail "PASSKEY_RP_ORIGINS: $problem"
  done < <(printf '%s' "$origins" | awk 'BEGIN { RS = "," } { gsub(/^[ \t]+|[ \t]+$/, ""); if ($0 != "") print }')

  image_version="$(gotrue_image_version "$compose_file")"
  [ -n "$image_version" ] \
    || fail "PASSKEY_SIGNIN_ENABLED=true, but the auth service in ${compose_file##*/} pins no readable supabase/gotrue version, so nothing here can tell whether it knows passkeys"
  version_at_least "$image_version" "$PASSKEY_MIN_GOTRUE" \
    || fail "PASSKEY_SIGNIN_ENABLED=true needs supabase/gotrue v$PASSKEY_MIN_GOTRUE or newer; the auth service pins v$image_version, which does not read GOTRUE_PASSKEY_ENABLED. Every /auth/v1/passkeys/* route would stay 404 and the switch would be on in .env and off in the product. A GoTrue upgrade is its own release, not part of turning this on"

  # MEASURED LIMIT, so nobody mistakes this for the boundary: the test is
  # "some migration defines that function AND mentions 'passkey'". It is
  # deliberately coarse, because the question a release gate can answer is
  # "has this decision been taken", not "is the rule correct" -- deploy.sh
  # cannot read the post-migration catalogue before the migrations run, and a
  # text match on the array's exact spelling would refuse a legitimate
  # restatement that merely formatted it differently.
  #
  # So a migration that narrowed the permitted list while still naming
  # 'passkey' in a comment or a self-check would satisfy THIS check. Proved by
  # mutation. Three gates are precise where this one is not:
  #   * 20261027140000's own self-check, which refuses to APPLY a body that has
  #     lost either permitted name or any of the three refusals. Measured
  #     through the kit with the list narrowed to password alone:
  #       migration failed: 20261027140000_platform_amr_admits_passkey.sql
  #       ERROR: self-check 2: ... no longer names 'passkey'
  #     so the release stops at the migration, not at this grep. (Check 2 fires
  #     before 2b, which pins the array's exact spelling.)
  #   * tests/rls/platform-amr.sql section 9, which probes the real seam;
  #   * tests/deploy/passkey-config.test.ts, which pins both the permitted list
  #     and the three refusals as text.
  found=""
  while IFS= read -r candidate; do
    [ -n "$candidate" ] || continue
    if grep -qF "'passkey'" "$candidate" 2>/dev/null; then found="$candidate"; break; fi
  done < <({ grep -rlF 'session_amr_permits_platform' "$migrations_dir" 2>/dev/null || true; } | sort)
  [ -n "$found" ] \
    || fail "PASSKEY_SIGNIN_ENABLED=true, but no migration admits 'passkey' in app_private.session_amr_permits_platform(). That function requires the session's amr to name 'password', and a passkey sign-in records only 'passkey', so every platform operator signing in with a passkey would hold no platform capability and the admin panel would come up empty. Decide that in a migration first"
}

# <<< passkey checks

# -- GoTrue upgrade checks (v2.170.0 -> v2.190.0) ------------------------------
# Two settings the upgrade brought that must not be switched on from .env.
# Everything between the two marker lines is also sourced on its own by
# tests/deploy/gotrue-upgrade.test.ts and run against fake .env files, so it may
# use only its arguments, fail, env_value (from the google-signin block above)
# and grep.
# >>> gotrue upgrade checks

# The seven "something about your account changed" mails GoTrue gained between
# v2.170.0 and v2.190.0, as the .env keys docker-compose.yml interpolates, each
# paired with the GOTRUE_ variable it feeds. Defined once here so the guard, the
# test and the error message cannot drift from each other.
GOTRUE_NOTIFICATION_SWITCHES='
NOTIFY_PASSWORD_CHANGED GOTRUE_MAILER_NOTIFICATIONS_PASSWORD_CHANGED_ENABLED
NOTIFY_EMAIL_CHANGED GOTRUE_MAILER_NOTIFICATIONS_EMAIL_CHANGED_ENABLED
NOTIFY_PHONE_CHANGED GOTRUE_MAILER_NOTIFICATIONS_PHONE_CHANGED_ENABLED
NOTIFY_IDENTITY_LINKED GOTRUE_MAILER_NOTIFICATIONS_IDENTITY_LINKED_ENABLED
NOTIFY_IDENTITY_UNLINKED GOTRUE_MAILER_NOTIFICATIONS_IDENTITY_UNLINKED_ENABLED
NOTIFY_MFA_FACTOR_ENROLLED GOTRUE_MAILER_NOTIFICATIONS_MFA_FACTOR_ENROLLED_ENABLED
NOTIFY_MFA_FACTOR_UNENROLLED GOTRUE_MAILER_NOTIFICATIONS_MFA_FACTOR_UNENROLLED_ENABLED
'

# Every notification mail stays off, and the release says so rather than
# trusting GoTrue's default.
#
# Measured in v2.190.0's source: all seven fields of NotificationsConfiguration
# are default:"false", no production code assigns to them (only _test.go does),
# and there is no master switch -- so the upgrade itself mails nothing new. That
# is a fact about one version, and an upstream default flip is not a change this
# project's changelog would mark. docker-compose.yml therefore passes an
# explicit false, and this refuses the other direction: a .env that asks for one.
#
# The refusal is not about mail volume. These mails have no template of ours, so
# turning one on sends GoTrue's stock ENGLISH wording to a German fleet
# operator, in a product whose five existing templates are pinned byte for byte.
# Turning one on means writing a German template and pointing
# GOTRUE_MAILER_TEMPLATES_*_NOTIFICATION at it, and editing this guard is
# deliberately part of that -- the same shape as GOOGLE_CLIENT_SHARED, where the
# decision has to be written down somewhere a reviewer sees it.
mailer_notifications_guard() {
  local env_file="$1" key gotrue_key value
  while read -r key gotrue_key; do
    [ -n "$key" ] || continue
    value="$(env_value "$env_file" "$key")"
    case "$value" in
      ''|false) ;;
      *) fail "$key=$value in ${env_file##*/}, but it must be empty or false. It feeds $gotrue_key, and GoTrue has no German template for that mail -- it would send its own English wording to a German fleet operator, beside five templates this repository pins byte for byte. Write the German template first and change this guard in the same commit" ;;
    esac
  done <<EOF
$GOTRUE_NOTIFICATION_SWITCHES
EOF

  # A GOTRUE_MAILER_NOTIFICATIONS_* key written straight into .env reaches
  # nothing: compose passes only the variables named in its own environment
  # block, and those read the NOTIFY_ keys above. Refused anyway, because the
  # failure is silent in the worst direction -- someone writes `true`, sees a
  # successful release, and believes the mail is on.
  local stray
  stray="$(grep -oE '^GOTRUE_MAILER_NOTIFICATIONS_[A-Z_]+' "$env_file" 2>/dev/null | head -n 1)" || true
  [ -z "$stray" ] \
    || fail "${env_file##*/} sets $stray directly. That has no effect: compose hands GoTrue only the variables it names itself, and those read the NOTIFY_* keys. Use the NOTIFY_* key, or the setting is silently ignored"
}

# Sb-Forwarded-For (GoTrue v2.185.0) stays off, and this is the guard that keeps
# a one-line .env edit from removing every rate limit in the stack.
#
# Measured in sbff.go at v2.190.0: with the flag on, GoTrue takes the leftmost
# comma-separated value of the `sb-forwarded-for` request header and accepts it
# if net.ParseIP succeeds. That is the entire check -- no proxy allow-list, no
# shared secret, no trusted-CIDR test. Caddy overwrites X-Client-IP on every API
# host and nothing else, so this header arrives from the client untouched, and a
# caller that rotated it per request would get a fresh budget each time:
# /token's password-guessing limit, /verify, /otp, all of them. It would also
# put a client-chosen address in GoTrue's own audit rows.
#
# And it does not merely add a key -- middleware.go limits by the sbff address
# and returns, so GOTRUE_RATE_LIMIT_HEADER is never consulted once this is on.
# The measured limit of X-Client-IP (one budget per source IP, shared between
# password sign-in and token refresh) is the thing being protected here; this
# would replace it with no limit at all.
#
# There is no topology in which this stack wants it: Caddy already knows the
# connecting address. If one ever arises, the proxy must strip the header first,
# and that is the change to make rather than this value.
sb_forwarded_for_guard() {
  local env_file="$1" value
  value="$(env_value "$env_file" GOTRUE_SECURITY_SB_FORWARDED_FOR_ENABLED)"
  case "$value" in
    ''|false) ;;
    *) fail "GOTRUE_SECURITY_SB_FORWARDED_FOR_ENABLED=$value in ${env_file##*/}. It must be empty or false. GoTrue would key every rate limit on the sb-forwarded-for header, which it validates only as an IP -- no proxy allow-list and no shared secret -- so any client could rotate it and defeat /token's password-guessing limit along with every other limit here. Caddy overwrites X-Client-IP, not this header" ;;
  esac
}

# <<< gotrue upgrade checks

# ── Compose profile and routing-data checks ──────────────────────────────────
# Everything between the markers is also sourced on its own by
# tests/deploy/osrm.test.ts, so it may use only its arguments and docker.
# >>> compose profile checks

# What COMPOSE_PROFILES may name. `staging` is the mail catcher and belongs to
# staging alone: on production it would swallow real mail, and staging without
# it has nowhere to send. `osrm` is a routing container of our own
# (deploy/osrm-build-data.sh builds what it serves), `osrm-shared` the gateway
# to the OSRM ridy runs (deploy/osrm-gateway.conf) and `geocoder` the gateway to
# ridy's Nominatim (deploy/geocoder-gateway.conf); either stack may opt in to
# any of them. Anything else is a typo or a profile this release has never heard
# of, and a typo that reads as "none" is how a service silently does not start.
#
# `osrm` and `osrm-shared` are MUTUALLY EXCLUSIVE, and this is the one check
# that cannot be left to a later step. Both answer to the name `osrm` on this
# stack's network - the first as its service name, the second as a network alias
# so that OSRM_ORIGIN keeps resolving - so with both on, that one name means two
# containers and travel-route reaches our own map or ridy's at random, per
# request, with nothing anywhere saying which answered.
# $1 = production|staging, $2 = the list as .env writes it. Prints nothing when
# it is acceptable, otherwise one sentence.
compose_profiles_problem() {
  local environment="$1" list="$2" name has_staging=no has_own_osrm=no has_shared_osrm=no has_sim_osrm=no
  local -a names=()
  case "$list" in ,*|*,|*,,*) echo "COMPOSE_PROFILES '$list' has an empty name in it"; return ;; esac
  IFS=, read -ra names <<<"$list"
  for name in ${names[@]+"${names[@]}"}; do
    case "$name" in
      staging) has_staging=yes ;;
      osrm) has_own_osrm=yes ;;
      osrm-shared) has_shared_osrm=yes ;;
      osrm-sim) has_sim_osrm=yes ;;
      geocoder) ;;
      *) echo "COMPOSE_PROFILES names '$name', which this release does not know (it knows staging, osrm, osrm-shared, osrm-sim and geocoder)"; return ;;
    esac
  done
  if [ "$has_own_osrm" = yes ] && [ "$has_shared_osrm" = yes ]; then
    echo "COMPOSE_PROFILES names both osrm and osrm-shared (found '$list'); both answer to the name osrm on this stack's network, so travel-route would reach our own map or ridy's at random. Name one."
  elif [ "$environment" = staging ] && [ "$has_staging" != yes ]; then
    echo "staging needs COMPOSE_PROFILES to name staging, or the mailpit service it sends to never starts (found '$list')"
  elif [ "$environment" != staging ] && [ "$has_staging" = yes ]; then
    echo "production must not enable the staging profile (found COMPOSE_PROFILES=$list)"
  fi
}

# OSRM_SIM_ORIGIN and the osrm-sim profile must travel together, both ways. If
# the origin names an engine the profile does not start, every sim-lane pair
# dials a dead name, waits the request timeout and then falls back to the
# gateway - slower than naming no origin at all. If the profile starts the
# engine but no origin points at it, the container runs for nothing.
# $1 = the COMPOSE_PROFILES list, $2 = OSRM_SIM_ORIGIN as .env writes it.
osrm_sim_env_problem() {
  local list="$1" origin="$2" name has_sim=no
  local -a names=()
  IFS=, read -ra names <<<"$list"
  for name in ${names[@]+"${names[@]}"}; do
    case "$name" in osrm-sim) has_sim=yes ;; esac
  done
  if [ -n "$origin" ] && [ "$has_sim" != yes ]; then
    echo "OSRM_SIM_ORIGIN is set ('$origin') but COMPOSE_PROFILES does not name osrm-sim, so the sim engine never starts and every simulator route would wait the timeout and fall back to the gateway. Name the profile or clear the origin."
  elif [ -z "$origin" ] && [ "$has_sim" = yes ]; then
    echo "COMPOSE_PROFILES names osrm-sim but OSRM_SIM_ORIGIN is empty, so the engine would start and nothing would use it. Set OSRM_SIM_ORIGIN=http://osrm-sim:5000 or drop the profile."
  fi
}


# The profile check above refuses a release that NAMES both osrm profiles, but
# it cannot see a container that is already running. Dropping `osrm` from
# COMPOSE_PROFILES and adding `osrm-shared` is exactly the release where our own
# routing container is still up, and until it is gone the name `osrm` on this
# network means two containers - our own map and ridy's, one or the other per
# request, with nothing anywhere saying which answered. `up -d --remove-orphans`
# further down is expected to take it away, but "expected" is not a guard and by
# then the stack is already up, so this refuses before anything changes and says
# what to type. It asks docker for the container by its compose labels, never by
# a guessed name.
#
# A docker that cannot answer reads as "nothing of ours is running", deliberately:
# `docker compose config -q` runs a little further down and fails the release
# hard, so a broken docker cannot slip past this and a hiccup here must not
# block a release on its own.
# $1 = the profile list, $2 = the project name. Prints nothing when it is right.
osrm_shared_conflict() {
  case ",$1," in *,osrm-shared,*) ;; *) return ;; esac
  local running
  running="$(docker ps --format '{{.Names}}' \
    --filter "label=com.docker.compose.project=$2" \
    --filter "label=com.docker.compose.service=osrm")" || true
  running="${running//$'\n'/ }"
  running="${running%"${running##*[![:space:]]}"}"
  [ -z "$running" ] || echo "COMPOSE_PROFILES names osrm-shared while this stack's own routing container is still running ($running); both answer to the name osrm on this network, so remove it first with: docker rm -f $running"
}

# <<< compose profile checks

# >>> osrm data checks

# Whether the routing container has a finished build to serve, made by the
# image this release runs. $1 = the osrm image, $2 = the volume. A release cannot
# make this build (a long job and a great deal of memory on a host that
# carries another live product), so when the profile is on and the volume holds
# none, the release is refused before it changes anything. ready.json is the
# last thing the build script writes, read through the link the service reads,
# and it names the image that wrote the build: the data format belongs to the
# OSRM version, so moving the image's pin without building again would start a
# container that cannot read its map. Prints nothing when all of it is right.
osrm_data_problem() {
  docker volume inspect "$2" > /dev/null 2>&1 \
    || { echo "the volume $2 does not exist"; return; }
  docker run --rm --network none -v "$2":/data:ro --entrypoint test "$1" -f /data/current/ready.json < /dev/null > /dev/null 2>&1 \
    || { echo "the volume $2 holds no finished build (no /data/current/ready.json)"; return; }
  docker run --rm --network none -v "$2":/data:ro --entrypoint grep "$1" -qF "\"image\":\"$1\"" /data/current/ready.json < /dev/null > /dev/null 2>&1 \
    || echo "the build in $2 was made by another OSRM image than the one this release runs ($1)"
}

# <<< osrm data checks

# ── Guards ───────────────────────────────────────────────────────────────────

step "guard: $ENVIRONMENT"
[ "$ROOT" = "$EXPECT_DIR" ] || fail "this checkout is $ROOT, but $ENVIRONMENT lives in $EXPECT_DIR"
[ -f .env ] || fail ".env is missing in $HERE — it is provisioned once by hand, never by CI"

PROJECT_NAME="$(grep -E '^PROJECT_NAME=' .env | cut -d= -f2- | tr -d '\r')" || true
[ "$PROJECT_NAME" = "$EXPECT_PROJECT" ] \
  || fail ".env says PROJECT_NAME=$PROJECT_NAME, $ENVIRONMENT requires $EXPECT_PROJECT"

# The two stacks must never share signing keys: a staging token accepted by
# production would let anyone with a staging login act on real data.
if [ "$ENVIRONMENT" = staging ] && [ -f /srv/PRO/deploy/.env ]; then
  own="$(grep -E '^JWT_SECRET=' .env | cut -d= -f2- | sha256sum | cut -c1-16)" || true
  prod="$(grep -E '^JWT_SECRET=' /srv/PRO/deploy/.env | cut -d= -f2- | sha256sum | cut -c1-16)" || true
  [ "$own" != "$prod" ] || fail "staging and production share a JWT_SECRET"
fi

# Staging holds a copy of production data, real addresses included. Its mail
# always goes through Mailpit, which keeps a copy of every message and decides
# what leaves the host: since 14.09.2026 it relays everything but @example.com
# to Resend, so staging mail reaches real inboxes the way production's does
# (the owner's decision; deploy/set-staging-mail-relay.sh). Production must
# never send to the catcher.
SMTP_HOST="$(grep -E '^SMTP_HOST=' .env | cut -d= -f2- | tr -d '\r')" || true
PROFILES="$(grep -E '^COMPOSE_PROFILES=' .env | cut -d= -f2- | tr -d '\r')" || true
SIM_ORIGIN="$(grep -E '^OSRM_SIM_ORIGIN=' .env | cut -d= -f2- | tr -d '\r')" || true
if [ "$ENVIRONMENT" = staging ]; then
  [ "$SMTP_HOST" = mailpit ] || fail "staging SMTP_HOST is '$SMTP_HOST'; it must be mailpit, which keeps a copy of every message and blocks the test addresses"
  # Mailpit reads its relay settings at start. A missing file turns into an empty
  # directory at the bind-mount path and Mailpit does not start at all. With
  # relaying on, the example.com block must be there: test accounts would
  # otherwise bounce and spend the Resend quota staging shares with production.
  [ -f mailpit-relay.yml ] || fail "deploy/mailpit-relay.yml is missing; write it with deploy/set-staging-mail-relay.sh (add --off to keep mail on the host)"
  RELAY_ALL="$(grep -E '^MAILPIT_RELAY_ALL=' .env | cut -d= -f2- | tr -d '\r')" || true
  if [ "$RELAY_ALL" = true ]; then
    grep -qE "^blocked-recipients: '@example" mailpit-relay.yml \
      || fail "staging relays all mail but deploy/mailpit-relay.yml does not block example.com; rerun deploy/set-staging-mail-relay.sh"
  fi
  # Fail closed on the mailbox login. If this file is missing, Docker creates an
  # empty *directory* at the bind-mount path and Mailpit may start with no UI
  # authentication — publishing live reset links for real accounts. Every line
  # must be user:bcrypt.
  [ -f mailpit-ui-auth ] && [ -s mailpit-ui-auth ] \
    && ! grep -qvE '^[A-Za-z0-9._-]+:\$2[aby]\$[0-9]{2}\$[./A-Za-z0-9]{53}$' mailpit-ui-auth \
    || fail "deploy/mailpit-ui-auth is missing or malformed; set a login with deploy/set-mailpit-password.sh"
else
  [ "$SMTP_HOST" != mailpit ] || fail "production SMTP_HOST is mailpit; production mail would be silently swallowed"
fi

profiles_problem="$(compose_profiles_problem "$ENVIRONMENT" "$PROFILES")"
[ -z "$profiles_problem" ] || fail "$profiles_problem"
osrm_conflict="$(osrm_shared_conflict "$PROFILES" "$PROJECT_NAME")"
[ -z "$osrm_conflict" ] || fail "$osrm_conflict. Nothing has been changed."
osrm_sim_problem="$(osrm_sim_env_problem "$PROFILES" "$SIM_ORIGIN")"
[ -z "$osrm_sim_problem" ] || fail "$osrm_sim_problem"

# One-time codes are stored as HMAC-SHA256(OTP_PEPPER, "<challenge>:<code>").
# Without the pepper the functions cannot issue a code, and nobody could sign
# up, reset a password or accept an invitation. Staging runs on a copy of
# production data, so a shared pepper would make a code hash taken from one
# database checkable against the other. Neither value is ever printed.
OTP_PEPPER="$(grep -E '^OTP_PEPPER=' .env | cut -d= -f2- | tr -d '\r')" || true
[ "${#OTP_PEPPER}" -ge 32 ] || fail "OTP_PEPPER is missing or shorter than 32 characters; generate one with: openssl rand -base64 48"
if [ "$ENVIRONMENT" = staging ] && [ -f /srv/PRO/deploy/.env ]; then
  prod_pepper="$(grep -E '^OTP_PEPPER=' /srv/PRO/deploy/.env | cut -d= -f2- | tr -d '\r')" || true
  [ "$(printf '%s' "$OTP_PEPPER" | sha256sum | cut -c1-16)" != "$(printf '%s' "$prod_pepper" | sha256sum | cut -c1-16)" ] \
    || fail "staging and production share an OTP_PEPPER"
  unset prod_pepper
fi
unset OTP_PEPPER

# The partner token seal (M1.2). OPTIONAL: a connection without it verifies an
# inbound push and makes no outbound pull, so an empty value is a working
# deployment with one feature dormant — which is why this does not `fail` on a
# missing key the way the pepper does. What IS enforced, once a value exists:
# the 32-character floor AES-256 needs, and that staging does not share it with
# production, because staging runs on a copy of production's data and a shared
# key would make one database's sealed tokens openable with the other's. Neither
# value is ever printed.
PARTNER_SEAL_KEY="$(grep -E '^PARTNER_SEAL_KEY=' .env | cut -d= -f2- | tr -d '\r')" || true
if [ -n "$PARTNER_SEAL_KEY" ]; then
  [ "${#PARTNER_SEAL_KEY}" -ge 32 ] || fail "PARTNER_SEAL_KEY is set but shorter than 32 characters; generate one with: openssl rand -base64 48"
  if [ "$ENVIRONMENT" = staging ] && [ -f /srv/PRO/deploy/.env ]; then
    prod_seal="$(grep -E '^PARTNER_SEAL_KEY=' /srv/PRO/deploy/.env | cut -d= -f2- | tr -d '\r')" || true
    if [ -n "$prod_seal" ]; then
      [ "$(printf '%s' "$PARTNER_SEAL_KEY" | sha256sum | cut -c1-16)" != "$(printf '%s' "$prod_seal" | sha256sum | cut -c1-16)" ] \
        || fail "staging and production share a PARTNER_SEAL_KEY"
    fi
    unset prod_seal
  fi
fi
unset PARTNER_SEAL_KEY

# Google sign-in (plan step 1.6). With GOOGLE_SIGNIN_ENABLED=true GoTrue opens
# its own signup, and Kong's auth-v1-closed block is then all that keeps
# /signup, /otp and /magiclink from creating accounts, so a release without the
# block is refused whatever the switch says.
if [ "$ENVIRONMENT" = staging ]; then
  PEER_ENV=/srv/PRO/deploy/.env; PEER_NAME=production
else
  PEER_ENV=/srv/PRO-staging/deploy/.env; PEER_NAME=staging
fi
google_signin_guard .env "$PEER_ENV" "$PEER_NAME"
kong_closed_block_guard kong.yml
GOOGLE_SIGNIN="$(env_value .env GOOGLE_SIGNIN_ENABLED)"

# Passkey (WebAuthn) sign-in. Ships off, and cannot be switched on by editing
# .env alone: passkey_guard refuses the switch on a GoTrue that does not know
# the variable, and refuses it while no migration admits `passkey` in the
# platform amr allow-list -- which is what would otherwise take the admin panel
# away from every platform operator who used one. The migrations are read from
# $ROOT, the same directory the migration runner below reads.
passkey_guard .env docker-compose.yml "$ROOT/supabase/migrations"
PASSKEY_SIGNIN="$(env_value .env PASSKEY_SIGNIN_ENABLED)"

# The GoTrue upgrade of 27.10.2026 (v2.170.0 -> v2.190.0). Both of these are
# settings the upgrade made available and nothing in the product wants: seven
# notification mails that have no German template, and a rate-limit key taken
# from a header the client controls. compose passes an explicit false for each;
# these refuse the .env that would ask for them.
mailer_notifications_guard .env
sb_forwarded_for_guard .env

# Both stacks share the CPU with each other and with ridy, and nothing is capped.
# Staging is where load tests run, so it must yield under contention; production
# must never be the one yielding. See cpu_shares in docker-compose.yml.
CPU_SHARES="$(grep -E '^CPU_SHARES=' .env | cut -d= -f2- | tr -d '\r')" || true
if [ "$ENVIRONMENT" = staging ]; then
  [[ "$CPU_SHARES" =~ ^[0-9]+$ ]] && [ "$CPU_SHARES" -lt 1024 ] \
    || fail "staging needs CPU_SHARES below 1024 (found '${CPU_SHARES:-unset}'), or a load test there can starve production"
else
  [ -z "$CPU_SHARES" ] || { [[ "$CPU_SHARES" =~ ^[0-9]+$ ]] && [ "$CPU_SHARES" -ge 1024 ]; } \
    || fail "production CPU_SHARES is '$CPU_SHARES'; it must be unset or at least 1024"
fi

docker compose config -q || fail "docker compose config is invalid"

# The routing container serves a build that nobody can make during a release, so
# when the osrm profile is on the release does not start without one. The service
# only exists in the rendered config while COMPOSE_PROFILES names it - which is
# also why this says nothing about `osrm-shared`: that profile renders
# `osrm-gateway`, which has no volume and no build to wait for, and the key read
# here is "osrm" exactly. Both halves are pinned in
# tests/deploy/osrm-gateway.test.ts, because a guard that fired in shared mode
# would refuse every release and one that stopped firing in the old mode would
# start a container with no map.
osrm_image="$(docker compose config --format json < /dev/null | python3 -c '
import json, sys
print(((json.load(sys.stdin).get("services") or {}).get("osrm") or {}).get("image", ""))
')" || fail "could not render docker-compose.yml to look for the osrm service"
if [ -n "$osrm_image" ]; then
  osrm_problem="$(osrm_data_problem "$osrm_image" "${PROJECT_NAME}_osrm-data")"
  [ -z "$osrm_problem" ] \
    || fail "the osrm profile is on but $osrm_problem. Build it first with deploy/osrm-build-data.sh (a long job for Germany, and not something a release should wait for; again after any change of the image). Nothing has been changed."
  echo "  osrm data present in ${PROJECT_NAME}_osrm-data"
fi

# The sign-in settings as compose renders them, before anything starts: Google
# follows the switch, signup and autoconfirm are the literals the auth
# entrypoint starts from, every other way to create or attach an account is
# off, and Kong loads request-termination (without it Kong rejects kong.yml and
# crash-loops). Only names are printed.
render_problems="$(docker compose config --format json < /dev/null | python3 -c '
import json, sys
on = sys.argv[1] == "true"
passkey_on = sys.argv[2] == "true"
services = json.load(sys.stdin).get("services", {})
env = (services.get("auth", {}) or {}).get("environment", {}) or {}
expected = {
    "GOTRUE_EXTERNAL_GOOGLE_ENABLED": "true" if on else "false",
    "GOTRUE_DISABLE_SIGNUP": "true",
    "GOTRUE_MAILER_AUTOCONFIRM": "true",
    "GOTRUE_EXTERNAL_PHONE_ENABLED": "false",
    "GOTRUE_EXTERNAL_ANONYMOUS_USERS_ENABLED": "false",
    "GOTRUE_SAML_ENABLED": "false",
    "GOTRUE_SECURITY_MANUAL_LINKING_ENABLED": "false",
    "GOTRUE_PASSKEY_ENABLED": "true" if passkey_on else "false",
}
problems = [name for name in sorted(expected) if str(env.get(name)).lower() != expected[name]]
problems += [name for name in sorted(env) if name.startswith("GOTRUE_EXTERNAL_") and name.endswith("_ENABLED")
             and name not in expected and str(env[name]).lower() != "false"]
plugins = str(((services.get("kong", {}) or {}).get("environment", {}) or {}).get("KONG_PLUGINS", ""))
if "request-termination" not in plugins.split(","):
    problems.append("KONG_PLUGINS")
print(" ".join(problems))
' "$GOOGLE_SIGNIN" "$PASSKEY_SIGNIN")" || fail "could not render docker-compose.yml to check the sign-in settings"
[ -z "$render_problems" ] || fail "docker-compose.yml does not render the sign-in settings this release relies on: $render_problems"

# kong.yml as the new Kong will load it, parsed first by a throwaway copy of the
# compose kong service: its image, its environment (KONG_PLUGINS included) and
# its rendering of the file, with no network and nothing mounted but kong.yml.
# A file Kong rejects would otherwise show only after the live gateway had been
# recreated with it, with Kong crash-looping and the whole API down, the way
# deploy/caddy/guard.sh validates a Caddyfile before it writes one. Kong's own
# message is printed with the API keys replaced by their names.
kong_check="$(mktemp -d)"
kong_image="$(docker compose config --format json < /dev/null | kong_parse_inputs "$kong_check/kong.env")" \
  || { rm -rf "$kong_check"; fail "could not read the kong service from docker-compose.yml to parse kong.yml; nothing has been changed"; }
kong_parse_status=0
docker run --rm --network none --cpus 1 --memory 512m --env-file "$kong_check/kong.env" \
    -v "$HERE/kong.yml":/home/kong/kong.template.yml:ro --entrypoint bash "$kong_image" \
    -c 'eval "echo \"$(cat /home/kong/kong.template.yml)\"" > /home/kong/kong.yml && kong config parse /home/kong/kong.yml' \
    < /dev/null > "$kong_check/parse.log" 2>&1 || kong_parse_status=$?
if [ "$kong_parse_status" -ne 0 ]; then
  kong_parse_error="$(redact_env_values "$kong_check/kong.env" < "$kong_check/parse.log" | grep -vE '^[[:space:]]*$|Run with --v' | tail -n 8)" || true
  rm -rf "$kong_check"
  fail "$kong_image refuses deploy/kong.yml with this release's KONG_PLUGINS (exit $kong_parse_status). Nothing has been changed; the running Kong keeps its current config.
$kong_parse_error"
fi
rm -rf "$kong_check"
echo "  deploy/kong.yml parses in $kong_image with this release's KONG_PLUGINS"

echo "  project $PROJECT_NAME in $ROOT${MANIFEST:+, release $(basename "$RELEASE_DIR")}"

dc() { docker compose "$@"; }

# ── The export service image ─────────────────────────────────────────────────
# Every other service pulls an upstream image; this one is built here, from the
# release archive, and a release whose image cannot be built is refused before
# the database or the gateway is touched. Skipped only when this release's
# compose file does not declare the service at all: --activate can bring back
# an earlier release that predates it, and compose then removes the orphan.
EXPORT_DECLARED=no
declared_services="$(dc config --services < /dev/null)" || fail "docker compose could not list its services"
if grep -qx export-service <<<"$declared_services"; then EXPORT_DECLARED=yes; fi
if [ "$EXPORT_DECLARED" = yes ]; then
  step "export service image"
  [ -f "$HERE/export-service/Dockerfile" ] \
    || fail "deploy/export-service is missing on this host. The release wrapper (deploy/ci-release.sh, installed by hand as /usr/local/sbin/el-professor-release) predates the export service and has to be reinstalled before this release can be built. Nothing has been changed."
  dc build export-service < /dev/null \
    || fail "the export service image could not be built (see the build output above). It needs the host to reach Docker Hub and PyPI. Nothing has been changed; the running stack is as it was."
  echo "  export-service image built"
fi

psql_db(){ dc exec -T db psql -U supabase_admin -d postgres -X -v ON_ERROR_STOP=1 -q "$@"; }

# ── Migrations ───────────────────────────────────────────────────────────────

APPLIED_NOW=()
if [ "$MODE" = --activate ]; then
  step "migrations: skipped"
  echo "  activating an earlier release against the schema as it is now"
else
  step "migrations"
  psql_db <<'SQL'
CREATE SCHEMA IF NOT EXISTS app_meta;
REVOKE ALL ON SCHEMA app_meta FROM PUBLIC;
CREATE TABLE IF NOT EXISTS app_meta.schema_migrations (
  version    text        PRIMARY KEY,
  applied_at timestamptz NOT NULL DEFAULT now()
);
SQL

  applied="$(psql_db -tA -c 'SELECT version FROM app_meta.schema_migrations' < /dev/null)"
  populated="$(psql_db -tA -c "SELECT to_regclass('public.companies') IS NOT NULL" < /dev/null)"

  mapfile -t files < <(ls "$ROOT"/supabase/migrations/*.sql 2>/dev/null | sort)
  [ "${#files[@]}" -gt 0 ] || fail "no migration files were shipped"

  if [ "$MODE" = "--baseline" ]; then
    # Recording every shipped migration as applied is only true for a database
    # that already has them — which is why this is a flag a person types, never
    # something the pipeline decides.
    [ -z "$applied" ] || fail "--baseline refused: the ledger already has entries"
    for f in "${files[@]}"; do
      v="$(basename "$f" .sql)"
      printf "INSERT INTO app_meta.schema_migrations(version) VALUES ('%s') ON CONFLICT DO NOTHING;\n" "$v"
    done | psql_db
    echo "  baseline: recorded ${#files[@]} migrations as already applied"
    exit 0
  fi

  if [ -z "$applied" ] && [ "$populated" = "t" ]; then
    fail "the migration ledger is empty but the database already has tables. Applying \
every migration onto live data would re-run the whole chain. Run once, by hand: deploy.sh $ENVIRONMENT --baseline"
  fi

  pending=()
  for f in "${files[@]}"; do
    v="$(basename "$f" .sql)"
    grep -qxF "$v" <<<"$applied" || pending+=("$f")
  done

  if [ "${#pending[@]}" -eq 0 ]; then
    echo "  nothing pending"
  else
    if [ "$ENVIRONMENT" = production ]; then
      mkdir -p /var/backups/ya-mobility
      snap="/var/backups/ya-mobility/pre-deploy-$(date +%Y%m%d-%H%M%S).sql.gz"
      dc exec -T db pg_dump -U supabase_admin -d postgres < /dev/null | gzip > "$snap"
      chmod 600 "$snap"
      echo "  snapshot before migrating: $snap ($(du -h "$snap" | cut -f1))"
      # Ten are plenty to undo a bad release; older ones only fill the disk.
      ls -1t /var/backups/ya-mobility/pre-deploy-*.sql.gz 2>/dev/null | tail -n +11 | xargs -r rm -f || true
    fi
    for f in "${pending[@]}"; do
      v="$(basename "$f" .sql)"
      echo "  applying $v"
      # The migration and its ledger row commit together or not at all, so a
      # failure can never leave a migration applied but unrecorded. None of the
      # shipped files contain their own COMMIT or CONCURRENTLY, which is what
      # makes wrapping them safe.
      { cat "$f"; printf "\nINSERT INTO app_meta.schema_migrations(version) VALUES ('%s');\n" "$v"; } \
        | psql_db --single-transaction \
        || fail "migration $v failed and was rolled back; nothing after it was applied"
      APPLIED_NOW+=("$v")
    done
  fi
fi

# ── Release ──────────────────────────────────────────────────────────────────

step "release"

# kong.yml and nginx-spa.conf are single-file bind mounts that each service reads
# once at start, so an edited file never reached a running container. Their
# hashes are service labels in docker-compose.yml: a new hash is a changed
# service definition, and compose recreates exactly the containers affected.
KONG_CONFIG_SHA="$(sha256sum kong.yml | cut -c1-16)"
NGINX_CONFIG_SHA="$(sha256sum nginx-spa.conf | cut -c1-16)"
# >>> geocoder config hash
# The geocoder gateway's config reached the host only from the release that
# introduced it, so a rollback onto an older one leaves none - and a rollback
# keeps THIS deploy.sh, which would then die on a missing file with the
# gateway switched off and nothing depending on it. It is therefore hashed
# when present and refused only when the profile actually names it. That
# refusal is the real guard: a gateway started against a config this release
# never shipped is a proxy whose rules nobody has read.
if [ -f geocoder-gateway.conf ]; then
  GEOCODER_CONFIG_SHA="$(sha256sum geocoder-gateway.conf | cut -c1-16)"
else
  case ",$PROFILES," in
    *,geocoder,*) fail "COMPOSE_PROFILES names geocoder but deploy/geocoder-gateway.conf is not in this release" ;;
  esac
  GEOCODER_CONFIG_SHA=absent
fi
# <<< geocoder config hash

# >>> osrm gateway config hash
# The OSRM gateway's config travels and is judged exactly like the geocoder's
# above, and for the same two reasons: a rollback onto a release from before it
# leaves none while keeping THIS deploy.sh, so "absent" is a state the newest
# code must tolerate; and a gateway started against a config this release never
# shipped is a proxy whose rules nobody has read - and it proxies to another
# live product's service.
if [ -f osrm-gateway.conf ]; then
  OSRM_GATEWAY_CONFIG_SHA="$(sha256sum osrm-gateway.conf | cut -c1-16)"
else
  case ",$PROFILES," in
    *,osrm-shared,*) fail "COMPOSE_PROFILES names osrm-shared but deploy/osrm-gateway.conf is not in this release" ;;
  esac
  OSRM_GATEWAY_CONFIG_SHA=absent
fi
# <<< osrm gateway config hash
export KONG_CONFIG_SHA NGINX_CONFIG_SHA GEOCODER_CONFIG_SHA OSRM_GATEWAY_CONFIG_SHA

# The routes GoTrue would create an account on once its signup is open. Only
# Kong's request-termination plugin answers them with this message: the
# auth-v1-closed service points at a dead port, so a lost plugin answers 502
# and a lost route reaches GoTrue, and neither says this.
CLOSED_ROUTES="/auth/v1/signup /auth/v1/otp /auth/v1/magiclink"
CLOSED_MESSAGE="This route is closed by the gateway"

# Asked inside the kong container, of its own port: proves the gateway alone,
# without GoTrue and without Caddy in front of it. kong:2.8.1 ships no curl, so
# the request goes over bash's /dev/tcp, as HTTP/1.0 so that Kong closes the
# connection after answering. Kong needs a few seconds after a recreate before
# it answers at all.
probe_closed_routes() {
  local path answer status i
  for path in $CLOSED_ROUTES; do
    answer=""
    status=""
    for i in $(seq 1 30); do
      answer="$(dc exec -T kong bash -c '
        exec 3<>/dev/tcp/127.0.0.1/8000 || exit 1
        printf "POST %s HTTP/1.0\r\nHost: localhost\r\nContent-Type: application/json\r\nContent-Length: 2\r\n\r\n{}" "$1" >&3
        while IFS= read -r -t 5 line || [ -n "$line" ]; do printf "%s\n" "$line"; line=""; done <&3
      ' probe "$path" < /dev/null 2>/dev/null)" || true
      status="$(printf '%s\n' "$answer" | head -n 1 | cut -d' ' -f2)"
      [ "$status" = 403 ] && grep -qF "$CLOSED_MESSAGE" <<<"$answer" && break
      sleep 2
    done
    echo "  kong $path -> ${status:-no answer}"
    { [ "$status" = 403 ] && grep -qF "$CLOSED_MESSAGE" <<<"$answer"; } || return 1
  done
}

# Kong first, and seen answering 403 on all three routes before GoTrue can be
# recreated with its signup open. The guards have already parsed kong.yml in a
# throwaway Kong, so what can still fail here is the gateway itself. A failure
# stops the release with Kong recreated on this release's kong.yml, and with the
# bundle, GoTrue and every other service as they were.
dc up -d --no-deps kong < /dev/null \
  || fail "docker compose could not recreate Kong with this release's kong.yml. The bundle, GoTrue and every other service are unchanged; Kong may be stopped or still on its previous container (see the compose output above). Restore it by deploying a working release: a fix forward, or a revert of this change"
probe_closed_routes \
  || fail "Kong now runs this release's kong.yml but does not answer 403 on GoTrue's signup routes, and may not answer at all, so the API may be down. The bundle, GoTrue and every other service are unchanged. Restore Kong by deploying a working release: a fix forward, or a revert of this change"

if [ -d dist.new ]; then
  [ -f dist.new/index.html ] || fail "dist.new has no index.html — refusing to publish an empty bundle"
  rm -rf dist.old
  [ -d dist ] && mv dist dist.old
  mv dist.new dist
  echo "  bundle swapped"
fi

# Then GoTrue and everything else. web and functions bind-mount directories that
# were just replaced; a running container keeps the old inode, so both are
# recreated rather than restarted.
dc up -d --remove-orphans < /dev/null
dc up -d --force-recreate --no-deps web functions < /dev/null

# ── Health ───────────────────────────────────────────────────────────────────

step "health"
APP_URL="$(grep -E '^APP_URL=' .env | cut -d= -f2- | tr -d '\r')" || true
PUBLIC_URL="$(grep -E '^PUBLIC_URL=' .env | cut -d= -f2- | tr -d '\r')" || true

for i in $(seq 1 30); do
  down="$(dc ps --format '{{.Service}} {{.State}}' < /dev/null | awk '$2 != "running"' | wc -l)"
  [ "$down" -eq 0 ] && break
  sleep 2
done
dc ps --format '  {{.Service}} {{.State}}' < /dev/null
[ "$down" -eq 0 ] || fail "$down service(s) not running after deploy"

code() { curl -s -o /dev/null -w '%{http_code}' --max-time 15 "$1"; }

# ── The edge-function probe's verdict ────────────────────────────────────────
# Everything between the two marker lines is also sourced on its own by
# tests/deploy/functions-health.test.ts, so it may use only its arguments.
# >>> functions health checks

# What one answer to POST /functions/v1/otp-request with the body `{}` proves.
# Prints nothing when the edge runtime served it, otherwise one line naming what
# answered instead.
#
# The body decides, not the status. Only `"reason":"invalid_request"` is the
# *function's* own answer: parseOtpRequest produces it inside the user worker,
# which means Kong reached the runtime, main/index.ts accepted the key, found the
# directory and booted the worker. A status alone cannot say that — 400 is also
# what a gateway says to a request it dislikes.
#
# 502 is read as the gateway's here because otp-request never returns one. Do not
# point this at otp-verify without revisiting that: sessionFailed() answers 502
# from inside the function.
#
# Whether an answer means Kong answered but could not reach the runtime behind
# it. Exactly the statuses functions_probe_problem blames on the gateway, and the
# only ones a `kong reload` can do anything about — the test pins the two lists
# to each other. "No answer at all" is deliberately not one of them: nothing
# answered, so the gateway may itself be down and a reload would be aimed at the
# wrong thing.
functions_probe_is_stale_upstream() {
  case "$1" in 502|503|504) return 0 ;; *) return 1 ;; esac
}

functions_probe_problem() {
  local status="$1" body="$2"
  case "$status" in
    400)
      case "$body" in
        *'"reason":"invalid_request"'*) ;;
        *) echo "HTTP 400, but not the function's own invalid_request answer" ;;
      esac ;;
    502|503|504) echo "HTTP $status from the gateway — Kong did not reach the edge runtime" ;;
    401) echo "HTTP 401 — the router refused the key, so ANON_KEY in .env is not this stack's" ;;
    404) echo "HTTP 404 — the router knows no such function, or it has no FUNCTION_ENV entry" ;;
    000|'') echo "no answer at all" ;;
    *) echo "HTTP $status, not the function's own answer" ;;
  esac
}
# <<< functions health checks

# CI writes the commit into dist/version.txt. Reading it back through the public
# URL proves this exact bundle is what visitors get — a 200 on / only proved
# that something answered. The path stays reachable when the site itself sits
# behind a login.
if [ -f dist/version.txt ]; then
  bundled="$(tr -d '\r\n ' < dist/version.txt)"
  served=""
  for i in $(seq 1 10); do
    served="$(curl -s --max-time 10 "$APP_URL/version.txt" | tr -d '\r\n ')" || true
    [ "$served" = "$bundled" ] && break
    sleep 2
  done
  echo "  $APP_URL/version.txt -> ${served:0:40} (released ${bundled:0:40})"
  [ "$served" = "$bundled" ] || fail "the app does not serve the bundle that was just released"
else
  app="$(code "$APP_URL/")"
  echo "  $APP_URL/ -> $app"
  [ "$app" = 200 ] || fail "the app did not answer 200"
fi

# GoTrue's own account of its sign-in settings, through Caddy and Kong as the app
# reads it. It is the only place the entrypoint's signup and autoconfirm show,
# so it is what proves GoTrue took the switch; a GoTrue that does not answer
# fails here too.
auth_problems="no settings answer"
for i in $(seq 1 15); do
  auth_problems="$(curl -s --max-time 10 "$PUBLIC_URL/auth/v1/settings" | auth_settings_problems "$GOOGLE_SIGNIN" "$PASSKEY_SIGNIN")" && break
  sleep 2
done
echo "  $PUBLIC_URL/auth/v1/settings -> ${auth_problems:-as .env says (Google sign-in ${GOOGLE_SIGNIN:-false})}"
[ -z "$auth_problems" ] || fail "GoTrue's settings do not match GOOGLE_SIGNIN_ENABLED / PASSKEY_SIGNIN_ENABLED: $auth_problems"

# And the closed routes from outside: nothing in front of Kong may route
# around the block.
for path in $CLOSED_ROUTES; do
  closed="$(curl -s -o /dev/null -w '%{http_code}' --max-time 15 -X POST "$PUBLIC_URL$path")" || true
  echo "  $PUBLIC_URL$path -> $closed"
  [ "$closed" = 403 ] || fail "$PUBLIC_URL$path answered '$closed' instead of 403"
done

# And the edge functions, end to end: Caddy, Kong, the runtime, a user worker.
# Nothing checked them until now, so a broken router, an unreachable runtime or
# an otp-request with no FUNCTION_ENV entry shipped silently and a customer found
# it. Read it for exactly what it is: one route and one function. Another
# function whose FUNCTION_ENV entry is missing still answers 404 from
# main/index.ts, and this probe says nothing at all about it.
#
# It is also the one check this release needs most, because this release is what
# breaks the route. `web` and `functions` are force-recreated together above, so
# Docker frees both addresses and hands them back in either order — the two
# regularly swap. Kong is not recreated unless kong.yml changed, so it keeps the
# address it resolved for `functions` until that record expires (Docker's
# embedded DNS serves a 600 s TTL). While the cache is stale Kong dials the
# address `web` now holds, nginx refuses port 9000, and every POST to
# /functions/v1/* is answered 502 in ~130 ms. Measured on staging 16.09.2026:
# three such episodes in 21 h, each 19-78 s after a release finished, and none at
# any other time — but nothing called the route in between, so those numbers
# bound when a 502 was *seen*, not how long the window lasts. Its tail is
# unmeasured, and the TTL above is the only thing that bounds it. For a customer
# that window is "Passwort vergessen" showing "Ein unerwarteter Fehler ist
# aufgetreten"; for the e2e suite it was four red merges in a row.
#
# So the release does not finish while that route is dead. `{}` is refused by
# parseOtpRequest before any database, mail or rate-limit work, so each probe
# costs one worker boot and nothing else — no code is sent and no budget spent.
# The anon key goes on the command line and so into the host's process table.
# That is the deliberate exception to this file's habit, not an oversight: it is
# the publishable key, the same bytes nginx serves inside the bundle two steps
# above, and the alternatives are a temp file holding it or a heredoc inside a
# command substitution in the one script whose parse errors take a site down.
#
# Waiting the window out is explicitly not the plan, and the budget below does
# not cover the TTL. A record refreshed seconds before the release still has
# ~590 s on it — longer than a release may sit here — and grading a self-healing
# window as a failed release is expensive in its own right: fail marks the
# manifest failed, so a later rollback will not pick this release; it leaves
# releases/current on the previous sha, so the host reports the wrong thing as
# live; and it blocks the next production promotion, which requires status=ok.
# All for a stack that is by then already live and correct. So the first answer
# that says Kong could not reach the runtime buys one `kong reload` instead, and
# the budget then only has to cover that reload and a worker boot.
#
# The pauses grow, 3 s to 15 s, the shape e2e/lib/warmup.ts settled on: a probe
# that does reach the runtime makes main/index.ts create another 256 MB worker,
# and a fixed short cadence is the one thing that file measured going badly. The
# bound is wall-clock rather than a count of tries, because a single try can
# itself take --max-time; the true worst case is this budget plus one of those,
# so about 270 s inside a 25-minute job. 30 s is warmup.ts's timeout, and the
# Caddy site in front of this allows 300 s.
FN_PROBE_BUDGET=240

# The probe names one function, and --activate brings back an older tree against
# today's deploy.sh: otp-request only arrived on 15.09.2026, so a rollback far
# enough back would probe a function the release does not ship, meet 404 until
# the budget ran out, and fail the rollback for a reason that has nothing to do
# with the gateway. Only the five newest clean releases are kept and all of them
# have it, so this is a guard against a shape, not against a case seen.
if [ ! -f "$ROOT/supabase/functions/otp-request/index.ts" ]; then
  echo "  $PUBLIC_URL/functions/v1/otp-request -> not probed: this release ships no otp-request"
else
  fn_anon_key="$(env_value .env ANON_KEY)"
  [ -n "$fn_anon_key" ] || fail "ANON_KEY is missing from .env, so the edge functions cannot be probed"

  # curl writes the body, then a newline, then the status, so the last line is the
  # status and everything before it is the body. The separator is held in a
  # variable because $'\n' inside a "${...}" expansion opens a quote bash never
  # closes, and the whole script stops parsing.
  fn_nl=$'\n'
  fn_problem="no answer at all"
  fn_reload=""
  fn_pause=0
  fn_deadline=$(( SECONDS + FN_PROBE_BUDGET ))
  while :; do
    fn_answer="$(curl -s --max-time 30 -X POST "$PUBLIC_URL/functions/v1/otp-request" \
      -H "apikey: $fn_anon_key" -H 'Content-Type: application/json' \
      -d '{}' -w '\n%{http_code}')" || true
    fn_status="${fn_answer##*"$fn_nl"}"
    fn_problem="$(functions_probe_problem "$fn_status" "${fn_answer%"$fn_nl"*}")"
    if [ -z "$fn_problem" ]; then break; fi
    if [ "$SECONDS" -ge "$fn_deadline" ]; then break; fi
    # Once, and only after an answer that says Kong could not reach the runtime,
    # so this is not in the gateway's path on a release that is fine. A reload
    # re-reads /home/kong/kong.yml — the file the entrypoint rendered before Kong
    # started, so the same bytes this Kong already accepted, that a throwaway
    # Kong parsed further up, and that answered 403 on the closed routes a minute
    # ago. Its new nginx workers start with an empty DNS cache, which is the
    # whole point; no connection is dropped and no container is recreated. It is
    # the one-liner the failure message below has always told an operator to run.
    #
    # It is also the only thing in a release that changes the live gateway's
    # state, and it stays unexercised until a release actually lands in the
    # window. Hence three guards: never on a healthy release, never twice, and
    # never fatal — if it fails, the loop goes back to waiting, which is exactly
    # where this check stood without it.
    if [ -z "$fn_reload" ] && functions_probe_is_stale_upstream "$fn_status"; then
      if dc exec -T kong kong reload < /dev/null > /dev/null 2>&1; then fn_reload=reloaded; else fn_reload=refused; fi
      echo "  kong reload after $fn_problem: $fn_reload"
    fi
    fn_pause=$(( fn_pause < 15 ? fn_pause + 3 : 15 ))
    sleep "$fn_pause"
  done
  unset fn_anon_key

  # Not spelled inline: an apostrophe inside ${x:-...} opens a quote bash never
  # closes, and the whole script stops parsing.
  fn_served="served by the function itself"
  echo "  $PUBLIC_URL/functions/v1/otp-request -> ${fn_problem:-$fn_served}${fn_reload:+ (kong reload: $fn_reload)}"

  # A rollback reaches this line with the site already broken, so the message
  # must not read like a successful release that lost one route.
  fn_context="The bundle is live and every other service answered, so this is the functions service alone."
  [ "$MODE" != --activate ] || fn_context="This is a rollback: the files of $(basename "$RELEASE_DIR") are in place, Kong, the bundle and every other service were recreated from them and answered, and only this route did not. That release's own record is untouched, so it can be activated again."
  case "$fn_reload" in
    reloaded) fn_next="Kong was reloaded once and the route still did not come up, so a stale DNS cache is not what is left." ;;
    refused)  fn_next="The reload this step tried was refused, so run 'docker compose exec kong kong reload' from this directory by hand. If the answer is a 502, Kong is still dialling the address 'functions' held before this release, and that record expires on its own within 600 s." ;;
    *)        fn_next="Kong was not reloaded: no answer here was a 502, 503 or 504, so the gateway's DNS cache is not what is wrong. If nothing answered at all, look at Caddy and Kong before the functions service." ;;
  esac
  [ -z "$fn_problem" ] || fail "the edge functions do not answer through $PUBLIC_URL: $fn_problem. $fn_context $fn_next"
fi

# ── The export service, end to end ───────────────────────────────────────────
# Same trap as the edge functions above, same remedy: Kong resolves
# `export-service` once and keeps that address until the record expires, and a
# release that recreates the container can hand its address to another one, so
# the first export after every release would be a 502.
#
# The probe sends the ANON key as a bearer token to POST /export/v1/workbook.
# That proves three things in one request: Kong reaches the container, the
# service reached GoTrue to ask who the caller is, and it REFUSED a token that
# is valid for the stack but belongs to no user. Only its own 401 answer, with
# the code `unauthorized` in the body, counts; a status alone cannot tell the
# service from a gateway that dislikes the request.
# >>> export service health checks

export_probe_is_stale_upstream() {
  case "$1" in 502|503|504) return 0 ;; *) return 1 ;; esac
}

export_probe_problem() {
  local status="$1" body="$2"
  case "$status" in
    401)
      case "$body" in
        *'"code":"unauthorized"'*) ;;
        *) echo "HTTP 401, but not the export service's own unauthorized answer" ;;
      esac ;;
    502|503|504) echo "HTTP $status from the gateway or the service, Kong did not reach a working export service" ;;
    404) echo "HTTP 404, Kong has no /export/v1/ route" ;;
    000|'') echo "no answer at all" ;;
    *) echo "HTTP $status, not the export service's own refusal of the anon key" ;;
  esac
}
# <<< export service health checks

if [ "$EXPORT_DECLARED" = yes ]; then
  export_anon_key="$(env_value .env ANON_KEY)"
  [ -n "$export_anon_key" ] || fail "ANON_KEY is missing from .env, so the export service cannot be probed"
  export_nl=$'\n'
  export_problem="no answer at all"
  export_reload=""
  export_pause=0
  export_deadline=$(( SECONDS + 120 ))
  while :; do
    export_answer="$(curl -s --max-time 20 -X POST "$PUBLIC_URL/export/v1/workbook" \
      -H "Authorization: Bearer $export_anon_key" -H 'Content-Type: application/json' \
      -d '{}' -w '\n%{http_code}')" || true
    export_status="${export_answer##*"$export_nl"}"
    export_problem="$(export_probe_problem "$export_status" "${export_answer%"$export_nl"*}")"
    if [ -z "$export_problem" ]; then break; fi
    if [ "$SECONDS" -ge "$export_deadline" ]; then break; fi
    if [ -z "$export_reload" ] && export_probe_is_stale_upstream "$export_status"; then
      if dc exec -T kong kong reload < /dev/null > /dev/null 2>&1; then export_reload=reloaded; else export_reload=refused; fi
      echo "  kong reload after $export_problem: $export_reload"
    fi
    export_pause=$(( export_pause < 10 ? export_pause + 2 : 10 ))
    sleep "$export_pause"
  done
  unset export_anon_key

  export_served="refused the anon key itself"
  echo "  $PUBLIC_URL/export/v1/workbook -> ${export_problem:-$export_served}${export_reload:+ (kong reload: $export_reload)}"
  [ -z "$export_problem" ] \
    || fail "the export service does not answer through $PUBLIC_URL: $export_problem. The bundle is live and every other service answered, so this is the export service alone: 'docker compose logs export-service' says whether it started, and 'docker compose exec kong kong reload' clears a stale address."
fi

if [ -n "$MANIFEST" ]; then
  if [ "$MODE" != --activate ]; then
    manifest_set STATUS ok
    manifest_set MIGRATIONS_APPLIED "${APPLIED_NOW[*]:-}"
  fi
  manifest_set ACTIVATED_AT "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  ln -sfn "$(basename "$RELEASE_DIR")" "$EXPECT_DIR/releases/current"
fi

rm -rf dist.old
printf '\nDEPLOYED %s%s\n' "$ENVIRONMENT" "${MANIFEST:+ ($(basename "$RELEASE_DIR"))}"
