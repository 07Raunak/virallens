DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'virallens_auth_lookup') THEN
    CREATE ROLE virallens_auth_lookup
      NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  ELSE
    ALTER ROLE virallens_auth_lookup
      NOLOGIN NOSUPERUSER BYPASSRLS NOCREATEDB NOCREATEROLE NOREPLICATION;
  END IF;
END
$$;

REVOKE ALL ON FUNCTION public.lookup_user_for_login(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION public.lookup_session_by_token_hash(text) FROM PUBLIC;
REVOKE ALL ON ALL TABLES IN SCHEMA public FROM virallens_auth_lookup;
GRANT SELECT ON TABLE public.users, public.sessions TO virallens_auth_lookup;
GRANT USAGE, CREATE ON SCHEMA public TO virallens_auth_lookup;
ALTER FUNCTION public.lookup_user_for_login(text) OWNER TO virallens_auth_lookup;
ALTER FUNCTION public.lookup_session_by_token_hash(text) OWNER TO virallens_auth_lookup;
REVOKE CREATE ON SCHEMA public FROM virallens_auth_lookup;