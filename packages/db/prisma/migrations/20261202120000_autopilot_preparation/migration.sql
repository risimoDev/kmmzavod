ALTER TYPE "autopilot_status" ADD VALUE 'preparing';
ALTER TABLE "autopilots" ADD COLUMN "preparation_report" JSONB;
