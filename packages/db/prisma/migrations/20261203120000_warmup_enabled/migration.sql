-- Fully automatic device warmup toggle + profile autofill bookkeeping.
ALTER TABLE "social_accounts" ADD COLUMN "warmup_enabled" BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE "social_accounts" ADD COLUMN "profile_filled_at" TIMESTAMP(3);
