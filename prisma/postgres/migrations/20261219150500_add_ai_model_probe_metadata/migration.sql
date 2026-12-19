-- AlterTable
ALTER TABLE "AiModel" ADD COLUMN "tierSource" TEXT;
ALTER TABLE "AiModel" ADD COLUMN "lastCheckedAt" TIMESTAMP(3);
ALTER TABLE "AiModel" ADD COLUMN "lastCheckError" TEXT;

-- Reset wrongly classified helium models so they are re-evaluated cleanly
UPDATE "AiModel"
SET "tier" = 'unknown', "tierSource" = NULL, "lastCheckedAt" = NULL, "lastCheckError" = NULL
WHERE LOWER("id") LIKE '%helium%' AND "tier" = 'paid';
