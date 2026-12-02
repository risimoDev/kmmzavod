-- Плановый сбор метрик со экранов статистики приложений и ИИ-разбор.
-- Аккаунт сам по себе не меняется: аналитика включается отдельным флагом,
-- потому что экраны Insights/Аналитика есть только у бизнес- и creator-аккаунтов.

ALTER TABLE "social_accounts" ADD COLUMN "analytics_enabled" BOOLEAN NOT NULL DEFAULT false,
ADD COLUMN "analytics_at" TIMESTAMP(3);

ALTER TABLE "post_metrics" ADD COLUMN "avg_watch_ms" INTEGER,
ADD COLUMN "completion_pct" DOUBLE PRECISION,
ADD COLUMN "replays" INTEGER,
ADD COLUMN "shares" INTEGER,
ADD COLUMN "saves" INTEGER,
ADD COLUMN "reach" INTEGER,
ADD COLUMN "impressions" INTEGER,
ADD COLUMN "profile_visits" INTEGER,
ADD COLUMN "follows" INTEGER;

CREATE TABLE "account_metrics" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "social_account_id" UUID NOT NULL,
    "collected_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "day" DATE NOT NULL,
    "followers" INTEGER,
    "profile_visits" INTEGER,
    "follows" INTEGER,
    "views" INTEGER,
    "reach" INTEGER,
    "impressions" INTEGER,
    "avg_watch_ms" INTEGER,
    "completion_pct" DOUBLE PRECISION,
    "replays" INTEGER,
    "shares" INTEGER,
    "saves" INTEGER,
    "likes" INTEGER,
    "comments" INTEGER,
    "source" TEXT NOT NULL DEFAULT 'device',
    "raw" JSONB NOT NULL DEFAULT '{}',

    CONSTRAINT "account_metrics_pkey" PRIMARY KEY ("id")
);

CREATE TABLE "ai_insights" (
    "id" UUID NOT NULL,
    "tenant_id" UUID NOT NULL,
    "social_account_id" UUID,
    "scope" TEXT NOT NULL,
    "period_days" INTEGER NOT NULL DEFAULT 14,
    "status" TEXT NOT NULL DEFAULT 'ready',
    "provider" TEXT,
    "model" TEXT,
    "summary" TEXT NOT NULL,
    "findings" JSONB NOT NULL DEFAULT '[]',
    "actions" JSONB NOT NULL DEFAULT '[]',
    "metrics" JSONB NOT NULL DEFAULT '{}',
    "error" TEXT,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "ai_insights_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "account_metrics_social_account_id_day_key" ON "account_metrics"("social_account_id", "day");
CREATE INDEX "account_metrics_tenant_id_day_idx" ON "account_metrics"("tenant_id", "day");
CREATE INDEX "account_metrics_social_account_id_collected_at_idx" ON "account_metrics"("social_account_id", "collected_at");
CREATE INDEX "ai_insights_tenant_id_created_at_idx" ON "ai_insights"("tenant_id", "created_at");
CREATE INDEX "ai_insights_social_account_id_created_at_idx" ON "ai_insights"("social_account_id", "created_at");

ALTER TABLE "account_metrics" ADD CONSTRAINT "account_metrics_social_account_id_fkey"
  FOREIGN KEY ("social_account_id") REFERENCES "social_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "ai_insights" ADD CONSTRAINT "ai_insights_social_account_id_fkey"
  FOREIGN KEY ("social_account_id") REFERENCES "social_accounts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
