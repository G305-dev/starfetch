-- A2 provisioning correction — LOCAL TEST DATABASE ONLY: move an existing, already-migrated `starfetch_test` from an
-- old local owner (e.g. `starfetch`, created by an earlier version of ADMIN_A2_WINDOWS_LOCAL_VERIFICATION.md) to the
-- fixture owner the e2e safety guards require (`starfetch_test_role`), WITHOUT dropping or re-migrating the database
-- and without touching the key-custody schema (admin_authz stays owned by the custody role; keys stay installed).
--
-- WHO: the local PostgreSQL superuser (`postgres`) — the platform administrator of the local machine. Changing an
-- object's owner to a role you cannot become needs superuser; neither the old nor the new owner can do it.
--
--   psql -U postgres -h 127.0.0.1 -p 5435 -d starfetch_test -X -v ON_ERROR_STOP=1 \
--        -v from_owner=starfetch -v to_owner=starfetch_test_role -f docs/admin/sql/ADMIN_A2_LOCAL_TEST_OWNER_TRANSFER.sql
--
-- Refuses unless: connected to the database named exactly starfetch_test over loopback (or a local socket); both roles
-- exist; to_owner is NOSUPERUSER NOBYPASSRLS NOCREATEROLE and is not the runtime/CLI/auditor/custody role. One
-- transaction: all or nothing. Deliberately NOT `REASSIGN OWNED`: that would also hand over every other DATABASE the
-- old role owns (e.g. a local starfetch_dev). Grants the old owner made (runtime/CLI/auditor/custody privileges) are
-- carried over by PostgreSQL to the new owner unchanged. Re-run ADMIN_A2_DB_PRIVILEGES.sql and
-- ADMIN_A2_AUTHZ_PRIVILEGES.sql as the new owner afterwards (both idempotent), then their _VERIFY scripts.
\set ON_ERROR_STOP on
SELECT set_config('starfetch.from_owner', :'from_owner', false), set_config('starfetch.to_owner', :'to_owner', false) \gset sf_discard_
BEGIN;
DO $$
DECLARE
  f text := current_setting('starfetch.from_owner');
  t text := current_setting('starfetch.to_owner');
  r record;
  n int := 0;
  addr inet := inet_server_addr();
BEGIN
  IF current_database() <> 'starfetch_test' THEN
    RAISE EXCEPTION 'OWNER_TRANSFER_REFUSED: only the local database starfetch_test (connected to %)', current_database();
  END IF;
  IF addr IS NOT NULL AND NOT (addr << '127.0.0.0/8'::inet OR addr = '::1'::inet) THEN
    RAISE EXCEPTION 'OWNER_TRANSFER_REFUSED: server address % is not loopback', addr;
  END IF;
  IF NOT (SELECT rolsuper FROM pg_roles WHERE rolname = current_user) THEN
    RAISE EXCEPTION 'OWNER_TRANSFER_REFUSED: run as the local superuser (platform administrator)';
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = f) OR NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = t) THEN
    RAISE EXCEPTION 'OWNER_TRANSFER_REFUSED: roles % and % must both exist', f, t;
  END IF;
  IF f = t THEN RAISE EXCEPTION 'OWNER_TRANSFER_REFUSED: from_owner and to_owner are the same role'; END IF;
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = t AND (rolsuper OR rolbypassrls OR rolcreaterole)) THEN
    RAISE EXCEPTION 'OWNER_TRANSFER_REFUSED: % must be NOSUPERUSER NOBYPASSRLS NOCREATEROLE (a production-shaped owner)', t;
  END IF;
  IF t IN ('starfetch_app', 'starfetch_admin_cli', 'starfetch_admin_auditor')
     OR t = (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'admin_authz') THEN
    RAISE EXCEPTION 'OWNER_TRANSFER_REFUSED: % is a runtime, CLI, auditor or custody role', t;
  END IF;

  EXECUTE format('ALTER DATABASE %I OWNER TO %I', current_database(), t);   -- schema public (pg_database_owner) follows
  -- Tables, views, materialized views, standalone sequences (sequences owned by a column move with their table).
  FOR r IN SELECT c.oid::regclass AS rel, c.relkind FROM pg_class c JOIN pg_namespace ns ON ns.oid = c.relnamespace
            WHERE c.relowner = (SELECT oid FROM pg_roles WHERE rolname = f) AND ns.nspname NOT IN ('pg_catalog', 'information_schema')
              AND c.relkind IN ('r', 'p', 'v', 'm', 'f', 'S')
              AND NOT (c.relkind = 'S' AND EXISTS (SELECT 1 FROM pg_depend d WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
                                                    AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i'))) LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I',
      CASE r.relkind WHEN 'v' THEN 'VIEW' WHEN 'm' THEN 'MATERIALIZED VIEW' WHEN 'S' THEN 'SEQUENCE' WHEN 'f' THEN 'FOREIGN TABLE' ELSE 'TABLE' END, r.rel, t);
    n := n + 1;
  END LOOP;
  FOR r IN SELECT p.oid::regprocedure AS sig, p.prokind FROM pg_proc p JOIN pg_namespace ns ON ns.oid = p.pronamespace
            WHERE p.proowner = (SELECT oid FROM pg_roles WHERE rolname = f) AND ns.nspname NOT IN ('pg_catalog', 'information_schema') LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I', CASE r.prokind WHEN 'p' THEN 'PROCEDURE' WHEN 'a' THEN 'AGGREGATE' ELSE 'FUNCTION' END, r.sig, t);
    n := n + 1;
  END LOOP;
  -- Enums, domains, standalone composite and range types (not table row types or array types).
  FOR r IN SELECT ty.oid::regtype AS typ, ty.typtype FROM pg_type ty JOIN pg_namespace ns ON ns.oid = ty.typnamespace
            WHERE ty.typowner = (SELECT oid FROM pg_roles WHERE rolname = f) AND ns.nspname NOT IN ('pg_catalog', 'information_schema')
              AND ty.typtype IN ('e', 'd', 'r', 'm', 'c') AND ty.typelem = 0
              AND (ty.typrelid = 0 OR (SELECT relkind FROM pg_class WHERE oid = ty.typrelid) = 'c') LOOP
    EXECUTE format('ALTER %s %s OWNER TO %I', CASE r.typtype WHEN 'd' THEN 'DOMAIN' ELSE 'TYPE' END, r.typ, t);
    n := n + 1;
  END LOOP;
  FOR r IN SELECT ns.nspname FROM pg_namespace ns WHERE ns.nspowner = (SELECT oid FROM pg_roles WHERE rolname = f) LOOP
    EXECUTE format('ALTER SCHEMA %I OWNER TO %I', r.nspname, t);
    n := n + 1;
  END LOOP;

  -- Nothing in this database may still belong to the old owner (default-privilege entries excepted; see below).
  SELECT count(*) INTO n FROM (
    SELECT 1 FROM pg_class WHERE relowner = (SELECT oid FROM pg_roles WHERE rolname = f)
    UNION ALL SELECT 1 FROM pg_proc WHERE proowner = (SELECT oid FROM pg_roles WHERE rolname = f)
    UNION ALL SELECT 1 FROM pg_type WHERE typowner = (SELECT oid FROM pg_roles WHERE rolname = f)
    UNION ALL SELECT 1 FROM pg_namespace WHERE nspowner = (SELECT oid FROM pg_roles WHERE rolname = f)) x;
  IF n > 0 THEN RAISE EXCEPTION 'OWNER_TRANSFER_INCOMPLETE: % objects still owned by %', n, f; END IF;
  RAISE NOTICE 'OWNER_TRANSFERRED: database % and all of its objects now belong to % (admin_authz untouched: owner %)',
    current_database(), t, (SELECT pg_get_userbyid(nspowner) FROM pg_namespace WHERE nspname = 'admin_authz');
END
$$;
COMMIT;
