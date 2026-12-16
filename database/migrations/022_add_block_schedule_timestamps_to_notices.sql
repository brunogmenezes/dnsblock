-- Migration 022: Converte datas de bloqueio/desbloqueio dos ofícios para TIMESTAMPTZ (data e hora)
-- e adiciona marcadores de execução automática do agendador.
-- Execute conectado ao banco dnsblock:
-- psql -U postgres -d dnsblock -f database/migrations/022_add_block_schedule_timestamps_to_notices.sql

ALTER TABLE "public"."notices"
  DROP CONSTRAINT IF EXISTS notices_block_range_check;

DO $$
BEGIN
  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'notices'
      AND column_name = 'block_start_date'
      AND data_type = 'date'
  ) THEN
    ALTER TABLE "public"."notices"
      ALTER COLUMN "block_start_date" TYPE TIMESTAMPTZ
      USING (
        CASE
          WHEN "block_start_date" IS NOT NULL
          THEN ("block_start_date"::timestamp AT TIME ZONE 'America/Sao_Paulo')
          ELSE NULL
        END
      );
  END IF;

  IF EXISTS (
    SELECT 1
    FROM information_schema.columns
    WHERE table_schema = 'public'
      AND table_name = 'notices'
      AND column_name = 'block_end_date'
      AND data_type = 'date'
  ) THEN
    ALTER TABLE "public"."notices"
      ALTER COLUMN "block_end_date" TYPE TIMESTAMPTZ
      USING (
        CASE
          WHEN "block_end_date" IS NOT NULL
          THEN ("block_end_date"::timestamp AT TIME ZONE 'America/Sao_Paulo')
          ELSE NULL
        END
      );
  END IF;
END $$;

ALTER TABLE "public"."notices"
  ADD COLUMN IF NOT EXISTS "auto_blocked_at" TIMESTAMPTZ NULL,
  ADD COLUMN IF NOT EXISTS "auto_unblocked_at" TIMESTAMPTZ NULL;

ALTER TABLE "public"."notices"
  ADD CONSTRAINT notices_block_range_check CHECK (
    block_start_date IS NULL
    OR block_end_date IS NULL
    OR block_end_date >= block_start_date
  );

CREATE INDEX IF NOT EXISTS idx_notices_schedule_pending
  ON "public"."notices" (block_start_date, block_end_date)
  WHERE block_start_date IS NOT NULL OR block_end_date IS NOT NULL;
