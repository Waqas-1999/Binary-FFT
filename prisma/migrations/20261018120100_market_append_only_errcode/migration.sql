-- Raise append-only refusals as plain exceptions (SQLSTATE P0001) so the message reaches the client.
-- With restrict_violation, Prisma reported them as "Foreign key constraint violated", which misleads.
CREATE OR REPLACE FUNCTION "market_reject_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION '% is append-only', TG_TABLE_NAME;
END;
$$;
