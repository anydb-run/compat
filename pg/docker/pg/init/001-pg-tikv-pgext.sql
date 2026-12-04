-- anydb_pgext is compiled and installed by install-pgext during the
-- image build. With ANYDB_PGEXT_BUILD=0 the image stays a stock PostgreSQL 19
-- reference, so this script reports the missing extension and does nothing.
DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_available_extensions WHERE name = 'anydb_pgext') THEN
    RAISE NOTICE 'anydb_pgext is not available in this image; skipping';
    RETURN;
  END IF;

  EXECUTE 'CREATE EXTENSION IF NOT EXISTS anydb_pgext';

  -- Verify that the mixed u64 arithmetic path reports SQLSTATE 22003 instead
  -- of wrapping. The block keeps initialization green when the check is right.
  BEGIN
    PERFORM '18446744073709551615'::u64 + '1'::u64;
    RAISE EXCEPTION 'anydb_pgext overflow check unexpectedly succeeded';
  EXCEPTION
    WHEN numeric_value_out_of_range THEN
      RAISE NOTICE 'anydb_pgext overflow check ok (SQLSTATE 22003)';
  END;
END
$$;

-- Record the server version in the init log for differential test reports.
SELECT current_setting('server_version') AS server_version;
