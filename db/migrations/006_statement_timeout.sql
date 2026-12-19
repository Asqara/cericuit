-- Set on the database because PgBouncer rejects statement_timeout as a startup parameter.
DO $$
BEGIN
  EXECUTE format('ALTER DATABASE %I SET statement_timeout = %L', current_database(), '10s');
END
$$;
