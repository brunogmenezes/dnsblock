const { createNextBlocklistVersion } = require('./blocklistVersion');
const { logAudit } = require('./auditLogger');

const DEFAULT_TIMEZONE_OFFSET = process.env.APP_TIMEZONE_OFFSET || '-03:00';
const DEFAULT_INTERVAL_MS = Number(process.env.NOTICE_SCHEDULER_INTERVAL_MS || 30000);

let isProcessing = false;
let schedulerTimer = null;

function formatTimezoneOffset(tzOffsetMinutes) {
  if (tzOffsetMinutes === undefined || tzOffsetMinutes === null || tzOffsetMinutes === '') {
    return DEFAULT_TIMEZONE_OFFSET;
  }

  const parsed = Number(tzOffsetMinutes);
  if (!Number.isFinite(parsed) || parsed < -840 || parsed > 840) {
    return DEFAULT_TIMEZONE_OFFSET;
  }

  // Em JS, Date.prototype.getTimezoneOffset() retorna (UTC - local) em minutos.
  // Ex.: Brasil (-03:00) retorna +180.
  const sign = parsed > 0 ? '-' : '+';
  const absMinutes = Math.abs(Math.trunc(parsed));
  const hours = String(Math.floor(absMinutes / 60)).padStart(2, '0');
  const mins = String(absMinutes % 60).padStart(2, '0');
  return `${sign}${hours}:${mins}`;
}

/**
 * Converte valores vindos de inputs <input type="datetime-local"> ou <input type="date">
 * para ISO 8601 (UTC) respeitando o fuso horário do navegador/aplicação.
 */
function parseScheduleDateTime(rawValue, tzOffsetMinutes = null) {
  if (rawValue === undefined || rawValue === null) {
    return null;
  }

  const trimmed = String(rawValue).trim();
  if (!trimmed) {
    return null;
  }

  // Já possui offset explícito ou Z
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(trimmed)) {
    const parsed = new Date(trimmed);
    return Number.isNaN(parsed.getTime()) ? null : parsed.toISOString();
  }

  let normalized = trimmed.replace(' ', 'T');
  if (/^\d{4}-\d{2}-\d{2}$/.test(normalized)) {
    normalized = `${normalized}T00:00:00`;
  } else if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/.test(normalized)) {
    normalized = `${normalized}:00`;
  }

  const offset = formatTimezoneOffset(tzOffsetMinutes);
  const parsed = new Date(`${normalized}${offset}`);
  if (Number.isNaN(parsed.getTime())) {
    return null;
  }

  return parsed.toISOString();
}

/**
 * Garante idempotentemente que a tabela notices suporte data+hora (TIMESTAMPTZ)
 * e as colunas de controle de execução automática.
 */
async function ensureNoticeScheduleSchema(pool) {
  try {
    const colInfo = await pool.query(
      `SELECT column_name, data_type
       FROM information_schema.columns
       WHERE table_schema = 'public'
         AND table_name = 'notices'
         AND column_name IN ('block_start_date', 'block_end_date', 'auto_blocked_at', 'auto_unblocked_at')`
    );

    const byName = new Map(colInfo.rows.map((r) => [r.column_name, r.data_type]));
    const needsStartAlter = byName.get('block_start_date') === 'date';
    const needsEndAlter = byName.get('block_end_date') === 'date';
    const needsAutoCols = !byName.has('auto_blocked_at') || !byName.has('auto_unblocked_at');

    if (!needsStartAlter && !needsEndAlter && !needsAutoCols) {
      return;
    }

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      if (needsStartAlter || needsEndAlter) {
        await client.query('ALTER TABLE "public"."notices" DROP CONSTRAINT IF EXISTS notices_block_range_check');
      }

      if (needsStartAlter) {
        await client.query(`
          ALTER TABLE "public"."notices"
          ALTER COLUMN "block_start_date" TYPE TIMESTAMPTZ
          USING (
            CASE
              WHEN "block_start_date" IS NOT NULL
              THEN ("block_start_date"::timestamp AT TIME ZONE 'America/Sao_Paulo')
              ELSE NULL
            END
          )
        `);
      }

      if (needsEndAlter) {
        await client.query(`
          ALTER TABLE "public"."notices"
          ALTER COLUMN "block_end_date" TYPE TIMESTAMPTZ
          USING (
            CASE
              WHEN "block_end_date" IS NOT NULL
              THEN ("block_end_date"::timestamp AT TIME ZONE 'America/Sao_Paulo')
              ELSE NULL
            END
          )
        `);
      }

      if (needsAutoCols) {
        await client.query(`
          ALTER TABLE "public"."notices"
          ADD COLUMN IF NOT EXISTS "auto_blocked_at" TIMESTAMPTZ NULL,
          ADD COLUMN IF NOT EXISTS "auto_unblocked_at" TIMESTAMPTZ NULL
        `);
      }

      if (needsStartAlter || needsEndAlter) {
        await client.query(`
          ALTER TABLE "public"."notices"
          ADD CONSTRAINT notices_block_range_check CHECK (
            block_start_date IS NULL
            OR block_end_date IS NULL
            OR block_end_date >= block_start_date
          )
        `);
      }

      await client.query(`
        CREATE INDEX IF NOT EXISTS idx_notices_schedule_pending
        ON "public"."notices" (block_start_date, block_end_date)
        WHERE block_start_date IS NOT NULL OR block_end_date IS NOT NULL
      `);

      await client.query('COMMIT');
      console.log('[NoticeScheduler] Schema de agendamento (TIMESTAMPTZ) atualizado automaticamente.');
    } catch (err) {
      await client.query('ROLLBACK');
      console.error('[NoticeScheduler] Erro ao ajustar schema de agendamento:', err.message);
    } finally {
      client.release();
    }
  } catch (err) {
    console.error('[NoticeScheduler] Erro ao verificar schema de agendamento:', err.message);
  }
}

async function executeScheduledBlock(pool, noticeId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const lockRes = await client.query(
      `SELECT id, notice_code, status, notice_type, block_start_date, block_end_date, auto_blocked_at
       FROM notices
       WHERE id = $1
       FOR UPDATE SKIP LOCKED`,
      [noticeId]
    );

    if (lockRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return false;
    }

    const notice = lockRes.rows[0];
    const now = new Date();
    const startAt = notice.block_start_date ? new Date(notice.block_start_date) : null;
    const endAt = notice.block_end_date ? new Date(notice.block_end_date) : null;

    if (
      (notice.notice_type || 'block') !== 'block' ||
      notice.auto_blocked_at ||
      !startAt ||
      startAt > now ||
      (endAt && endAt <= now)
    ) {
      await client.query('ROLLBACK');
      return false;
    }

    const domainUpdate = await client.query(
      `UPDATE domains
       SET is_active = true, status = 'blocked', blocked_at = NOW(), updated_at = NOW()
       WHERE notice_id = $1 AND is_active = false`,
      [noticeId]
    );

    const ipUpdate = await client.query(
      `UPDATE ips
       SET is_active = true, status = 'blocked', updated_at = NOW()
       WHERE notice_id = $1 AND is_active = false`,
      [noticeId]
    );

    await client.query(
      `UPDATE notices
       SET auto_blocked_at = NOW(),
           status = CASE WHEN status = 'informed' THEN 'informed' ELSE 'blocked' END
       WHERE id = $1`,
      [noticeId]
    );

    let newVersion = null;
    if (domainUpdate.rowCount > 0) {
      newVersion = await createNextBlocklistVersion(client, null, 'auto-block-schedule');
    }

    await client.query('COMMIT');

    console.log(
      `[NoticeScheduler] Bloqueio automático executado para ofício #${noticeId} (${notice.notice_code}): ${domainUpdate.rowCount} domínio(s), ${ipUpdate.rowCount} IP(s).`
    );

    await logAudit(pool, {
      req: null,
      action: 'notices.auto_block',
      usernameSnapshot: 'Automação',
      details: {
        noticeId: notice.id,
        noticeCode: notice.notice_code,
        domainsActivated: domainUpdate.rowCount,
        ipsActivated: ipUpdate.rowCount,
        scheduledAt: notice.block_start_date,
        blocklistVersion: newVersion,
      },
    });

    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(`[NoticeScheduler] Erro ao executar bloqueio automático do ofício #${noticeId}:`, err);
    return false;
  } finally {
    client.release();
  }
}

async function executeScheduledUnblock(pool, noticeId) {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');

    const lockRes = await client.query(
      `SELECT id, notice_code, status, notice_type, block_start_date, block_end_date, auto_unblocked_at
       FROM notices
       WHERE id = $1
       FOR UPDATE SKIP LOCKED`,
      [noticeId]
    );

    if (lockRes.rows.length === 0) {
      await client.query('ROLLBACK');
      return false;
    }

    const notice = lockRes.rows[0];
    const now = new Date();
    const isUnblockType = notice.notice_type === 'unblock';
    const scheduledUnblockRaw = isUnblockType
      ? (notice.block_end_date || notice.block_start_date)
      : notice.block_end_date;
    const scheduledUnblockAt = scheduledUnblockRaw ? new Date(scheduledUnblockRaw) : null;

    if (notice.auto_unblocked_at || !scheduledUnblockAt || scheduledUnblockAt > now) {
      await client.query('ROLLBACK');
      return false;
    }

    const domainUpdate = await client.query(
      `UPDATE domains
       SET is_active = false, updated_at = NOW()
       WHERE notice_id = $1 AND is_active = true`,
      [noticeId]
    );

    const ipUpdate = await client.query(
      `UPDATE ips
       SET is_active = false, updated_at = NOW()
       WHERE notice_id = $1 AND is_active = true`,
      [noticeId]
    );

    await client.query(
      `UPDATE notices
       SET auto_unblocked_at = NOW(),
           status = CASE WHEN status = 'informed' THEN 'informed' ELSE 'unblocked' END
       WHERE id = $1`,
      [noticeId]
    );

    let newVersion = null;
    if (domainUpdate.rowCount > 0) {
      newVersion = await createNextBlocklistVersion(client, null, 'auto-unblock-schedule');
    }

    await client.query('COMMIT');

    console.log(
      `[NoticeScheduler] Desbloqueio automático executado para ofício #${noticeId} (${notice.notice_code}): ${domainUpdate.rowCount} domínio(s), ${ipUpdate.rowCount} IP(s).`
    );

    await logAudit(pool, {
      req: null,
      action: 'notices.auto_unblock',
      usernameSnapshot: 'Automação',
      details: {
        noticeId: notice.id,
        noticeCode: notice.notice_code,
        domainsDeactivated: domainUpdate.rowCount,
        ipsDeactivated: ipUpdate.rowCount,
        scheduledAt: scheduledUnblockRaw,
        blocklistVersion: newVersion,
      },
    });

    return true;
  } catch (err) {
    await client.query('ROLLBACK');
    console.error(`[NoticeScheduler] Erro ao executar desbloqueio automático do ofício #${noticeId}:`, err);
    return false;
  } finally {
    client.release();
  }
}

/**
 * Executa uma varredura de ofícios com data/hora de bloqueio ou desbloqueio vencida.
 */
async function processScheduledNotices(pool) {
  if (isProcessing) {
    return { blocked: 0, unblocked: 0 };
  }

  isProcessing = true;
  let blocked = 0;
  let unblocked = 0;

  try {
    // 1. Ofícios de bloqueio cuja hora de início já chegou (e ainda não expiraram)
    const toBlockRes = await pool.query(`
      SELECT n.id
      FROM notices n
      WHERE COALESCE(n.notice_type, 'block') = 'block'
        AND n.block_start_date IS NOT NULL
        AND n.block_start_date <= NOW()
        AND n.auto_blocked_at IS NULL
        AND (n.block_end_date IS NULL OR n.block_end_date > NOW())
        AND (
          EXISTS (SELECT 1 FROM domains d WHERE d.notice_id = n.id)
          OR EXISTS (SELECT 1 FROM ips i WHERE i.notice_id = n.id)
        )
      ORDER BY n.block_start_date ASC, n.id ASC
    `);

    for (const row of toBlockRes.rows) {
      const ok = await executeScheduledBlock(pool, row.id);
      if (ok) blocked += 1;
    }

    // 2. Ofícios cuja hora de término/desbloqueio já chegou
    const toUnblockRes = await pool.query(`
      SELECT n.id
      FROM notices n
      WHERE n.auto_unblocked_at IS NULL
        AND (
          (COALESCE(n.notice_type, 'block') = 'block' AND n.block_end_date IS NOT NULL AND n.block_end_date <= NOW())
          OR
          (n.notice_type = 'unblock' AND COALESCE(n.block_end_date, n.block_start_date) IS NOT NULL AND COALESCE(n.block_end_date, n.block_start_date) <= NOW())
        )
        AND (
          EXISTS (SELECT 1 FROM domains d WHERE d.notice_id = n.id)
          OR EXISTS (SELECT 1 FROM ips i WHERE i.notice_id = n.id)
        )
      ORDER BY COALESCE(n.block_end_date, n.block_start_date) ASC, n.id ASC
    `);

    for (const row of toUnblockRes.rows) {
      const ok = await executeScheduledUnblock(pool, row.id);
      if (ok) unblocked += 1;
    }
  } catch (err) {
    console.error('[NoticeScheduler] Erro ao processar agendamentos de ofícios:', err.message);
  } finally {
    isProcessing = false;
  }

  return { blocked, unblocked };
}

function startNoticeScheduler(pool, intervalMs = DEFAULT_INTERVAL_MS) {
  if (schedulerTimer) {
    return schedulerTimer;
  }

  const safeInterval = Math.max(10000, Number(intervalMs) || 30000);

  ensureNoticeScheduleSchema(pool)
    .then(() => processScheduledNotices(pool))
    .catch((err) => {
      console.error('[NoticeScheduler] Erro na inicialização:', err.message);
    });

  schedulerTimer = setInterval(() => {
    processScheduledNotices(pool).catch((err) => {
      console.error('[NoticeScheduler] Erro no ciclo periódico:', err.message);
    });
  }, safeInterval);

  if (typeof schedulerTimer.unref === 'function') {
    schedulerTimer.unref();
  }

  console.log(`[NoticeScheduler] Agendador automático de bloqueio/desbloqueio ativo (intervalo: ${safeInterval / 1000}s).`);
  return schedulerTimer;
}

module.exports = {
  parseScheduleDateTime,
  ensureNoticeScheduleSchema,
  processScheduledNotices,
  startNoticeScheduler,
};
