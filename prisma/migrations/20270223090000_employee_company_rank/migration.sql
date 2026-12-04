-- Where an employee's company sits in lists: 0 = Main company, then 1, 2... for sister companies in the order they were
-- created. Kept by the database whenever the employee's company changes, so lists can sort and page by it.
ALTER TABLE "users" ADD COLUMN "companyRank" INTEGER NOT NULL DEFAULT 0;

CREATE OR REPLACE FUNCTION users_set_company_rank() RETURNS trigger AS $$
BEGIN
  NEW."companyRank" := COALESCE((
    SELECT COUNT(*) FROM "company_brands" b
    JOIN "company_brands" mine ON mine."id" = NEW."brandId" AND b."organizationId" = mine."organizationId"
    WHERE (b."createdAt", b."id") <= (mine."createdAt", mine."id")
  ), 0);
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER users_company_rank BEFORE INSERT OR UPDATE OF "brandId" ON "users"
FOR EACH ROW EXECUTE FUNCTION users_set_company_rank();

-- Existing employees of sister companies.
UPDATE "users" SET "brandId" = "brandId" WHERE "brandId" IS NOT NULL;
