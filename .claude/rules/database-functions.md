---
paths:
  - "supabase/migrations/**"
---

# app_private, SECURITY DEFINER functions and grants

### `app_private`: state the browser must never reach

PostgREST serves only `public` and `storage`. Tables that hold security state live in `app_private` (since `20260915100000`): `otp_challenges`, `otp_send_events`, `pending_signups`, `platform_login_verifications`, and `pending_oauth_signups` (since `20260916100000`). Nobody the API authenticates as has USAGE on the schema — not `anon`, not `authenticated`, not `service_role` — so the only way in is a `SECURITY DEFINER` function in `public` whose EXECUTE is granted to the role that calls it. (`postgres` does have USAGE, through `pg_read_all_data`, and reads the tables; it can call none of the functions.) The platform tables of phase 3 live here too. Four rules for anything added there:

- **Revoke from `PUBLIC, anon, authenticated`**, not just `authenticated`. Supabase's default privileges grant EXECUTE on every new `public` function to `anon` too; do not copy `20260911120000`'s grant block.
- **A new `app_private` object needs its own REVOKE.** EXECUTE-to-PUBLIC on new functions is a built-in global default and cannot be revoked per schema. Missing USAGE is what keeps callers out; the REVOKE is the second wall.
- **`LANGUAGE plpgsql`, `SET search_path = pg_catalog, public`, `app_private.*` and `auth.*` schema-qualified.** plpgsql resolves `auth.sessions` at call time; the RLS test database only gets GoTrue's tables when a test stubs them.
- **Outcomes are return values, never exceptions.** `otp_verify` counts the attempt before comparing the hash; raising on a wrong code would roll that count back and make the five-attempt lock worthless. A broken argument contract raises `22023` with a fixed message, and no function returns `SQLERRM`. The exception is a refusal that must write nothing: `oauth_signup_create_company` raises one SQLSTATE per reason in class `OA`, and its caller maps the code, never the message.

Each OTP migration ends with a `DO` block that fails the release: the schema file if `anon`, `authenticated` or `service_role` can reach `app_private` or any table in it, the RPC files if any function they created is executable by `anon`/`authenticated` or lacks a pinned `search_path`. `app_private.platform_login_verified(user_id, session_id)` has no grant for anyone, and nothing calls it. The same ownership rule holds for every `app_private` helper: a caller must be a `SECURITY DEFINER` function owned by a role that already holds USAGE on `app_private` and EXECUTE on it — in practice `supabase_admin`, which runs the migrations. The limits (10 min validity, 5 attempts, 60 s cooldown, 5 codes per address and 20 requests per IP per hour, 12 h platform verification) are `CONSTANT`s in the one function that enforces each.

- **The first migration is a baseline taken from the live catalogue** (`00000000000000_baseline_schema.sql`): it creates `companies`, `drivers`, `receipts` and `saved_stundennachweise`, which every later migration only alters. That the whole chain comes up on an empty project is not proven: the RLS kit builds its database from production's `--schema-only` dump plus the migrations from `20260908` on.

- **Every new function is executable by anon until a migration says otherwise.** Supabase grants EXECUTE on each new function to PUBLIC, anon, authenticated and service_role.
  - **"service_role only" means revoking all three** (not just authenticated), or the function's own guard is the only barrier.
  - **That guard must not compare a value that can be NULL.** `IF auth.email() != '…'` let an anon caller read every account. Write `IS DISTINCT FROM`, or check `auth.uid() IS NULL` first.
  - **Nor may a CHECK constraint** — a CHECK passes when NULL. Write `IS NOT DISTINCT FROM`, and give the migration a self-check that inserts the row it must refuse.
  - **A SQL helper selecting a single row returns NULL when no row matches.** `SELECT COALESCE(is_super_admin,false) FROM user_profiles WHERE user_id=auth.uid()` is NULL for anon/service/profile-less callers, so `is_user_super_admin()` answered NULL and `IF NOT is_user_super_admin() THEN RAISE` let the anon key in. Wrap the whole subquery: `SELECT COALESCE((SELECT … LIMIT 1), false)`. A policy denies on NULL as on false, so `NOT`/`CASE`/`COALESCE`/`IS` tell them apart.
  - **Check it in the migration's self-check** with `has_function_privilege('anon', …)`.
