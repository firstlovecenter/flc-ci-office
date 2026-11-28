-- AlterTable: Add snapshot fields to Transaction table
ALTER TABLE "Transaction"
ADD COLUMN IF NOT EXISTS "departmentName" TEXT NOT NULL DEFAULT '',
ADD COLUMN IF NOT EXISTS "userName" TEXT NOT NULL DEFAULT '',
ADD COLUMN IF NOT EXISTS "currencyCode" TEXT,
ADD COLUMN IF NOT EXISTS "currencySymbol" TEXT,
ADD COLUMN IF NOT EXISTS "approvedByName" TEXT,
ADD COLUMN IF NOT EXISTS "rejectedByName" TEXT;

-- Backfill department and user names
-- Wrapped in DO blocks so the shadow DB does not fail if tables/columns
-- do not exist yet at this point in the migration replay sequence.
DO $$
BEGIN
  UPDATE "Transaction" AS t
  SET
    "departmentName" = d.name,
    "userName" = u.name
  FROM "Department" d, "User" u
  WHERE t."departmentId" = d.id AND t."userId" = u.id;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN undefined_column THEN NULL;
END;
$$;

-- Backfill currency code and symbol
DO $$
BEGIN
  UPDATE "Transaction" AS t
  SET
    "currencyCode" = c.code,
    "currencySymbol" = c.symbol
  FROM "Currency" c
  WHERE t."currencyId" = c.id;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN undefined_column THEN NULL;
END;
$$;

-- Backfill approvedByName
DO $$
BEGIN
  UPDATE "Transaction" AS t
  SET "approvedByName" = u.name
  FROM "User" u
  WHERE t."approvedBy" = u.id AND t."approvedBy" IS NOT NULL;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN undefined_column THEN NULL;
END;
$$;

-- Backfill rejectedByName
DO $$
BEGIN
  UPDATE "Transaction" AS t
  SET "rejectedByName" = u.name
  FROM "User" u
  WHERE t."rejectedBy" = u.id AND t."rejectedBy" IS NOT NULL;
EXCEPTION
  WHEN undefined_table THEN NULL;
  WHEN undefined_column THEN NULL;
END;
$$;
