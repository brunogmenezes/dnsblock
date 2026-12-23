
const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const multer = require('multer');
const XLSX = require('xlsx');
const { ensureAuthenticated, ensurePermission } = require('../middlewares/auth');
const pool = require('../config/db');
const { isValidDomain, normalizeDomain, isValidIP, isValidIPv4, isValidIPv6 } = require('../services/domainValidator');
const { createNslookupJob, getJob, getPublicJobData } = require('../services/reportJobs');
const { logAudit } = require('../services/auditLogger');
const { PDFParse } = require('pdf-parse');
const { extractDomainsWithAI } = require('../services/aiExtractor');
const {
  createNextBlocklistVersion,
  getOrCreateCurrentBlocklistVersion: getCurrentBlocklistVersionFromPool,
} = require('../services/blocklistVersion');
const {
  parseScheduleDateTime,
  processScheduledNotices,
} = require('../services/noticeScheduler');

const router = express.Router();

/**
 * Corrige a codificação de strings vindas do multer (multipart/form-data).
 * O multer interpreta os cabeçalhos como Latin-1, mas os navegadores enviam como UTF-8.
 */
const fixEncoding = (str) => {
  if (typeof str !== 'string') return str;
  // Se a string contiver caracteres que não parecem ser UTF-8 mal interpretado, 
  // o Buffer.from(..., 'latin1').toString('utf8') pode falhar ou retornar lixo.
  // No entanto, para o caso clássico de UTF-8 lido como Latin-1, isso funciona perfeitamente.
  try {
    const fixed = Buffer.from(str, 'latin1').toString('utf8');
    // Se a conversão resultar em caracteres de substituição (\uFFFD), 
    // provavelmente a string original já estava em UTF-8 ou não é conversível.
    if (fixed.includes('\uFFFD')) {
      return str;
    }
    return fixed;
  } catch (e) {
    return str;
  }
};


// Adiciona domínios a um ofício e retorna JSON com o resultado
router.post('/notices/add-domains', ensurePermission('notices.add_domains'), async (req, res) => {
  const noticeId = Number(req.body.noticeId);
  const domainsRaw = req.body.domains || '';
  const userId = req.session.user.id;
  
  if (!noticeId || !domainsRaw.trim()) {
    return res.status(400).json({ error: 'Informe os domínios para bloquear.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    const noticeCheck = await client.query(
      "SELECT status, notice_type, block_start_date, block_end_date, auto_blocked_at, auto_unblocked_at FROM notices WHERE id = $1",
      [noticeId]
    );
    if (noticeCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Ofício não encontrado.' });
    }
    const notice = noticeCheck.rows[0];
    
    if (notice.status === 'informed') {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Não é permitido adicionar domínios a um ofício já respondido.' });
    }

    const now = new Date();
    const startAt = notice.block_start_date ? new Date(notice.block_start_date) : null;
    const endAt = notice.block_end_date ? new Date(notice.block_end_date) : null;
    const isUnblockNotice = notice.notice_type === 'unblock';
    const scheduledUnblockAt = isUnblockNotice ? (endAt || startAt) : endAt;
    const isFutureUnblock = isUnblockNotice && Boolean(scheduledUnblockAt && scheduledUnblockAt > now);
    const isFutureBlock = !isUnblockNotice && Boolean(startAt && startAt > now);
    const isAlreadyExpired = !isUnblockNotice && Boolean(endAt && endAt <= now);
    const isScheduled = isFutureBlock || isFutureUnblock;
    const scheduledFor = isFutureBlock
      ? notice.block_start_date
      : (isFutureUnblock ? (notice.block_end_date || notice.block_start_date) : null);

    const lines = domainsRaw.split(/\r?\n/).map(d => d.trim()).filter(Boolean);
    if (lines.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Nenhum domínio válido informado.' });
    }

    let validCount = 0;
    let invalidCount = 0;
    let registeredCount = 0;
    let changedAny = false;

    for (const line of lines) {
      if (!isValidDomain(line)) {
        invalidCount++;
        await client.query(
          `INSERT INTO domain_import_invalids (original_value, normalized_value, reason, created_by)
           VALUES ($1, $2, $3, $4)`,
          [line, normalizeDomain(line), 'Formato de domínio inválido', userId]
        );
        continue;
      }

      const domain = normalizeDomain(line);
      
      if (isUnblockNotice) {
        if (isFutureUnblock) {
          // Desbloqueio agendado: vincula ao ofício mantendo o estado atual até o horário agendado
          await client.query(
            `INSERT INTO domains (domain_name, status, blocked_at, notice_id, is_active, created_by)
             VALUES ($1, 'blocked', now(), $2, false, $3)
             ON CONFLICT (domain_name) DO UPDATE
             SET notice_id = $2, updated_at = now()`,
            [domain, noticeId, userId]
          );
          validCount++;
        } else {
          // Desbloqueio imediato
          await client.query(
            `INSERT INTO domains (domain_name, status, blocked_at, notice_id, is_active, created_by)
             VALUES ($1, 'blocked', now(), $2, false, $3)
             ON CONFLICT (domain_name) DO UPDATE 
             SET is_active = false, notice_id = $2, updated_at = now()
             RETURNING id, is_active`,
            [domain, noticeId, userId]
          );
          validCount++;
          changedAny = true;
        }
      } else if (isFutureBlock || isAlreadyExpired) {
        // Bloqueio agendado para o futuro ou período já encerrado: cadastra inativo sem alterar domínios já bloqueados por outro ofício
        const insertResult = await client.query(
          `INSERT INTO domains (domain_name, status, blocked_at, notice_id, is_active, created_by)
           VALUES ($1, 'blocked', now(), $2, false, $3)
           ON CONFLICT (domain_name) DO UPDATE
           SET notice_id = $2, updated_at = now()
           WHERE domains.is_active = false
           RETURNING id`,
          [domain, noticeId, userId]
        );

        if (insertResult.rowCount > 0) {
          validCount++;
        } else {
          registeredCount++;
        }
      } else {
        // Bloqueio imediato
        const insertResult = await client.query(
          `INSERT INTO domains (domain_name, status, blocked_at, notice_id, is_active, created_by)
           VALUES ($1, 'blocked', now(), $2, true, $3)
           ON CONFLICT (domain_name) DO UPDATE 
           SET is_active = true, notice_id = $2, updated_at = now()
           WHERE domains.is_active = false
           RETURNING id, (xmax = 0) AS inserted`,
          [domain, noticeId, userId]
        );
        
        if (insertResult.rowCount > 0) {
           validCount++;
           changedAny = true;
        } else {
           registeredCount++;
        }
      }
    }

    if (validCount > 0) {
      if (isScheduled) {
        await client.query(
          "UPDATE notices SET status = 'scheduled' WHERE id = $1 AND status IN ('registered', 'scheduled')",
          [noticeId]
        );
      } else if (isAlreadyExpired) {
        await client.query(
          "UPDATE notices SET status = 'unblocked', auto_unblocked_at = COALESCE(auto_unblocked_at, NOW()) WHERE id = $1 AND status IN ('registered', 'scheduled')",
          [noticeId]
        );
      } else if (isUnblockNotice) {
        await client.query(
          `UPDATE notices
           SET status = 'unblocked',
               auto_unblocked_at = CASE WHEN COALESCE(block_end_date, block_start_date) IS NOT NULL THEN COALESCE(auto_unblocked_at, NOW()) ELSE auto_unblocked_at END
           WHERE id = $1 AND status IN ('registered', 'scheduled')`,
          [noticeId]
        );
      } else {
        await client.query(
          `UPDATE notices
           SET status = 'blocked',
               auto_blocked_at = CASE WHEN block_start_date IS NOT NULL THEN COALESCE(auto_blocked_at, NOW()) ELSE auto_blocked_at END
           WHERE id = $1 AND status IN ('registered', 'scheduled')`,
          [noticeId]
        );
      }
    }

    if (changedAny) {
      await createNextBlocklistVersion(client, userId, isUnblockNotice ? 'unblock-by-notice' : 'block-by-notice');
    }

    await client.query('COMMIT');

    await logAudit(pool, {
      req,
      action: isScheduled
        ? 'notices.schedule_domains'
        : (isUnblockNotice ? 'notices.unblock_domains' : 'notices.add_domains'),
      details: {
        noticeId,
        validCount,
        invalidCount,
        registeredCount,
        noticeType: notice.notice_type,
        scheduled: isScheduled,
        scheduledFor,
      },
    });

    return res.json({
      success: true,
      validCount,
      invalidCount,
      registeredCount,
      noticeType: notice.notice_type,
      scheduled: isScheduled,
      scheduledFor,
      expired: isAlreadyExpired,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao processar domínios do ofício:', error);
    return res.status(500).json({ error: 'Erro interno ao processar domínios.' });
  } finally {
    client.release();
  }
});

// Adiciona IPs a um ofício
router.post('/notices/add-ips', ensurePermission('notices.add_domains'), async (req, res) => {
  const noticeId = Number(req.body.noticeId);
  const ipsRaw = req.body.ips || '';
  const userId = req.session.user.id;
  
  if (!noticeId || !ipsRaw.trim()) {
    return res.status(400).json({ error: 'Informe os IPs para bloquear/desbloquear.' });
  }

  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    
    const noticeCheck = await client.query(
      "SELECT status, notice_type, block_start_date, block_end_date, auto_blocked_at, auto_unblocked_at FROM notices WHERE id = $1",
      [noticeId]
    );
    if (noticeCheck.rows.length === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Ofício não encontrado.' });
    }
    const notice = noticeCheck.rows[0];
    
    if (notice.status === 'informed') {
      await client.query('ROLLBACK');
      return res.status(403).json({ error: 'Não é permitido adicionar IPs a um ofício já respondido.' });
    }

    const now = new Date();
    const startAt = notice.block_start_date ? new Date(notice.block_start_date) : null;
    const endAt = notice.block_end_date ? new Date(notice.block_end_date) : null;
    const isUnblockNotice = notice.notice_type === 'unblock';
    const scheduledUnblockAt = isUnblockNotice ? (endAt || startAt) : endAt;
    const isFutureUnblock = isUnblockNotice && Boolean(scheduledUnblockAt && scheduledUnblockAt > now);
    const isFutureBlock = !isUnblockNotice && Boolean(startAt && startAt > now);
    const isAlreadyExpired = !isUnblockNotice && Boolean(endAt && endAt <= now);
    const isScheduled = isFutureBlock || isFutureUnblock;
    const scheduledFor = isFutureBlock
      ? notice.block_start_date
      : (isFutureUnblock ? (notice.block_end_date || notice.block_start_date) : null);

    const lines = ipsRaw.split(/\r?\n/).map(d => d.trim()).filter(Boolean);
    if (lines.length === 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Nenhum IP válido informado.' });
    }

    let validCount = 0;
    let invalidCount = 0;
    let registeredCount = 0;

    for (const line of lines) {
      if (!isValidIP(line)) {
        invalidCount++;
        await client.query(
          `INSERT INTO ip_import_invalids (original_value, normalized_value, reason, created_by)
           VALUES ($1, $2, $3, $4)`,
          [line, line, 'Formato de IP inválido', userId]
        );
        continue;
      }

      const ip = line;
      const ipType = isValidIPv4(ip) ? 'v4' : 'v6';
      
      if (isUnblockNotice) {
        if (isFutureUnblock) {
          await client.query(
            `INSERT INTO ips (ip_address, ip_type, status, notice_id, is_active, created_by)
             VALUES ($1, $2, 'blocked', $3, false, $4)
             ON CONFLICT (ip_address) DO UPDATE
             SET notice_id = $3, updated_at = now()`,
            [ip, ipType, noticeId, userId]
          );
          validCount++;
        } else {
          await client.query(
            `INSERT INTO ips (ip_address, ip_type, status, notice_id, is_active, created_by)
             VALUES ($1, $2, 'blocked', $3, false, $4)
             ON CONFLICT (ip_address) DO UPDATE 
             SET is_active = false, notice_id = $3, updated_at = now()`,
            [ip, ipType, noticeId, userId]
          );
          validCount++;
        }
      } else if (isFutureBlock || isAlreadyExpired) {
        const insertResult = await client.query(
          `INSERT INTO ips (ip_address, ip_type, status, notice_id, is_active, created_by)
           VALUES ($1, $2, 'blocked', $3, false, $4)
           ON CONFLICT (ip_address) DO UPDATE
           SET notice_id = $3, updated_at = now()
           WHERE ips.is_active = false
           RETURNING id`,
          [ip, ipType, noticeId, userId]
        );
        if (insertResult.rowCount > 0) {
          validCount++;
        } else {
          registeredCount++;
        }
      } else {
        const insertResult = await client.query(
          `INSERT INTO ips (ip_address, ip_type, status, notice_id, is_active, created_by)
           VALUES ($1, $2, 'blocked', $3, true, $4)
           ON CONFLICT (ip_address) DO UPDATE 
           SET is_active = true, notice_id = $3, updated_at = now()
           WHERE ips.is_active = false
           RETURNING id`,
          [ip, ipType, noticeId, userId]
        );
        
        if (insertResult.rowCount > 0) {
           validCount++;
        } else {
           registeredCount++;
        }
      }
    }

    if (validCount > 0) {
      if (isScheduled) {
        await client.query(
          "UPDATE notices SET status = 'scheduled' WHERE id = $1 AND status IN ('registered', 'scheduled')",
          [noticeId]
        );
      } else if (isAlreadyExpired) {
        await client.query(
          "UPDATE notices SET status = 'unblocked', auto_unblocked_at = COALESCE(auto_unblocked_at, NOW()) WHERE id = $1 AND status IN ('registered', 'scheduled')",
          [noticeId]
        );
      } else if (isUnblockNotice) {
        await client.query(
          `UPDATE notices
           SET status = 'unblocked',
               auto_unblocked_at = CASE WHEN COALESCE(block_end_date, block_start_date) IS NOT NULL THEN COALESCE(auto_unblocked_at, NOW()) ELSE auto_unblocked_at END
           WHERE id = $1 AND status IN ('registered', 'scheduled')`,
          [noticeId]
        );
      } else {
        await client.query(
          `UPDATE notices
           SET status = 'blocked',
               auto_blocked_at = CASE WHEN block_start_date IS NOT NULL THEN COALESCE(auto_blocked_at, NOW()) ELSE auto_blocked_at END
           WHERE id = $1 AND status IN ('registered', 'scheduled')`,
          [noticeId]
        );
      }
    }

    await client.query('COMMIT');
    
    await logAudit(pool, {
      req,
      action: isScheduled
        ? 'notices.schedule_ips'
        : (isUnblockNotice ? 'notices.unblock_ips' : 'notices.add_ips'),
      details: {
        noticeId,
        validCount,
        invalidCount,
        registeredCount,
        noticeType: notice.notice_type,
        scheduled: isScheduled,
        scheduledFor,
      },
    });

    return res.json({
      success: true,
      validCount,
      invalidCount,
      registeredCount,
      noticeType: notice.notice_type,
      scheduled: isScheduled,
      scheduledFor,
      expired: isAlreadyExpired,
    });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao adicionar IPs:', error);
    return res.status(500).json({ error: 'Erro interno ao processar os IPs.' });
  } finally {
    client.release();
  }
});

// Verifica se IPs já existem no banco
router.post('/ips/check-exists', ensureAuthenticated, async (req, res) => {
  try {
    const { ips } = req.body;
    if (!Array.isArray(ips) || ips.length === 0) {
      return res.json({ registered: [] });
    }
    const uniqueIps = [...new Set(ips)].slice(0, 500);
    const result = await pool.query(
      'SELECT ip_address FROM ips WHERE ip_address = ANY($1)',
      [uniqueIps]
    );
    const registered = result.rows.map(r => r.ip_address);
    return res.json({ registered });
  } catch (error) {
    console.error('Erro ao verificar IPs:', error);
    return res.status(500).json({ error: 'Erro interno' });
  }
});

const uploadsDir = path.join(__dirname, '..', 'uploads');
const reportsDir = path.join(__dirname, '..', 'reports');

const storage = multer.diskStorage({
  destination(req, file, cb) {
    cb(null, uploadsDir);
  },
  filename(req, file, cb) {
    const originalExt = path.extname(file.originalname || '').toLowerCase();
    const safeExt = originalExt.slice(0, 10);
    const randomPart = crypto.randomBytes(8).toString('hex');
    cb(null, `${Date.now()}-${randomPart}${safeExt}`);
  },
});

const MAX_UPLOAD_SIZE_MB = Math.max(1, Number(process.env.MAX_UPLOAD_SIZE_MB || 100));
const MAX_MEMORY_UPLOAD_SIZE_MB = Math.max(1, Number(process.env.MAX_MEMORY_UPLOAD_SIZE_MB || 50));

const upload = multer({
  storage,
  limits: {
    fileSize: MAX_UPLOAD_SIZE_MB * 1024 * 1024,
  },
});

function getUploadedOfficialFiles(req) {
  const files = [];

  if (req.file) {
    files.push(req.file);
  }

  if (req.files && typeof req.files === 'object') {
    if (Array.isArray(req.files.officialFile)) {
      files.push(...req.files.officialFile);
    }

    if (Array.isArray(req.files.officialFiles)) {
      files.push(...req.files.officialFiles);
    }
  }

  return files.filter(Boolean);
}

function removeUploadedFiles(files) {
  for (const file of files) {
    if (file && file.path && fs.existsSync(file.path)) {
      fs.unlinkSync(file.path);
    }
  }
}

function setFlash(req, type, text) {
  req.session.flash = { type, text };
}

function redirectWithFlash(req, res, type, text, targetPath) {
  setFlash(req, type, text);

  req.session.save(() => {
    res.redirect(targetPath);
  });
}

function getPublicBaseUrl(req) {
  const fallbackUrl = `${req.protocol}://${req.get('host')}`;
  return String(process.env.PUBLIC_BASE_URL || fallbackUrl).replace(/\/+$/, '');
}

function generateDnsApiTokenValue() {
  return `dnsblk_${crypto.randomBytes(24).toString('hex')}`;
}

function hashDnsApiToken(token) {
  return crypto.createHash('sha256').update(String(token || '')).digest('hex');
}

function extractDnsApiToken(req) {
  const authorization = req.get('authorization') || '';
  if (/^Bearer\s+/i.test(authorization)) {
    return authorization.replace(/^Bearer\s+/i, '').trim();
  }

  return (req.get('x-api-token') || '').trim();
}

async function ensureDnsApiToken(req, res, next) {
  const token = extractDnsApiToken(req);

  if (!token) {
    res.setHeader('WWW-Authenticate', 'Bearer realm="DNSBlock DNS"');
    return res.status(401).send('Token de acesso ausente.\n');
  }

  try {
    const tokenHash = hashDnsApiToken(token);
    const result = await pool.query(
      `SELECT id
       FROM dns_api_tokens
       WHERE token_hash = $1
         AND revoked_at IS NULL
       ORDER BY id DESC
       LIMIT 1`,
      [tokenHash]
    );

    if (result.rows.length === 0) {
      res.setHeader('WWW-Authenticate', 'Bearer realm="DNSBlock DNS"');
      return res.status(401).send('Token de acesso invalido.\n');
    }

    await pool.query(
      `UPDATE dns_api_tokens
       SET last_used_at = now(),
           last_used_ip = $2
       WHERE id = $1`,
      [result.rows[0].id, req.ip || null]
    );

    return next();
  } catch (error) {
    console.error('Erro ao validar token DNS:', error);
    return res.status(500).send('Erro ao validar autenticacao do endpoint DNS.\n');
  }
}

async function getOrCreateCurrentBlocklistVersion() {
  return getCurrentBlocklistVersionFromPool(pool);
}

function consumeFlash(req) {
  const flash = req.session.flash || null;
  delete req.session.flash;
  return flash;
}

function renderDomainsForm(res, {
  user,
  message = null,
  error = null,
  inputDomains = '',
  inputNoticeCode = '',
  inputBlockStartDate = '',
  inputBlockEndDate = '',
  invalidDomainsReview = [],
  toast = null,
}) {
  return res.render('domains-new', {
    title: 'Ofícios - DNSBlock',
    user,
    message,
    error,
    inputDomains,
    inputNoticeCode,
    inputBlockStartDate,
    inputBlockEndDate,
    invalidDomainsReview,
    toast,
  });
}

async function getInvalidDomainsReview(userId, { page = 1, pageSize = 10, search = '' } = {}) {
  const offset = (page - 1) * pageSize;
  let where = 'created_by = $1';
  let params = [userId];
  if (search) {
    where += ' AND (original_value ILIKE $2 OR normalized_value ILIKE $2 OR reason ILIKE $2)';
    params.push(`%${search}%`);
  }
  const countResult = await pool.query(
    `SELECT COUNT(*) FROM domain_import_invalids WHERE ${where}`,
    params
  );
  const total = Number(countResult.rows[0].count);
  const dataResult = await pool.query(
    `SELECT original_value, normalized_value, reason, created_at
     FROM domain_import_invalids
     WHERE ${where}
     ORDER BY created_at DESC
     LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
    [...params, pageSize, offset]
  );
  return {
    rows: dataResult.rows,
    total,
    page,
    pageSize,
    search,
    totalPages: Math.ceil(total / pageSize)
  };
}

async function getDnsIntegrationViewData(req) {
  const [dnsTokenResult] = await Promise.all([
    pool.query(
      `SELECT id, token_name, token_prefix, created_at, last_used_at
       FROM dns_api_tokens
       WHERE revoked_at IS NULL
       ORDER BY id DESC
       LIMIT 1`
    ),
  ]);

  const generatedDnsApiToken = req.session.generatedDnsApiToken || null;
  delete req.session.generatedDnsApiToken;

  return {
    activeDnsApiToken: dnsTokenResult.rows.length > 0 ? dnsTokenResult.rows[0] : null,
    generatedDnsApiToken,
    dnsEndpointUrls: {
      version: `${getPublicBaseUrl(req)}/dns/version`,
      blocklist: `${getPublicBaseUrl(req)}/dns/blocklist`,
    },
  };
}

router.get('/api/notices', ensurePermission('dashboard'), async (req, res) => {
  const search = (req.query.search || '').trim();
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.max(1, parseInt(req.query.limit) || 10);
  const offset = (page - 1) * limit;

  try {
    let where = '1=1';
    let params = [];
    if (search) {
      where += ' AND (notice_code ILIKE $1 OR process_number ILIKE $1 OR requesting_organ ILIKE $1)';
      params.push(`%${search}%`);
    }

    const [dataResult, countResult] = await Promise.all([
      pool.query(
        `SELECT id, notice_code, process_number, requesting_organ, created_at, status,
                (SELECT COUNT(*) FROM domains WHERE notice_id = notices.id AND is_active = true AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE domains.domain_name = w.domain_name OR (w.domain_name LIKE '*.%' AND (domains.domain_name = SUBSTRING(w.domain_name FROM 3) OR domains.domain_name LIKE '%.' || SUBSTRING(w.domain_name FROM 3))))) as active_domains
         FROM notices
         WHERE ${where}
         ORDER BY created_at DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      pool.query(`SELECT COUNT(*) FROM notices WHERE ${where}`, params)
    ]);

    res.json({
      notices: dataResult.rows,
      total: parseInt(countResult.rows[0].count),
      page,
      limit
    });
  } catch (error) {
    console.error('Erro na API de ofícios:', error);
    res.status(500).json({ error: 'Erro ao buscar ofícios' });
  }
});

router.get('/api/notices/:id/domains', ensurePermission('dashboard'), async (req, res) => {
  const noticeId = req.params.id === 'null' ? null : parseInt(req.params.id);
  const search = (req.query.search || '').trim();
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.max(1, parseInt(req.query.limit) || 50);
  const offset = (page - 1) * limit;

  try {
    let where = noticeId === null ? 'notice_id IS NULL' : 'notice_id = $1';
    let params = noticeId === null ? [] : [noticeId];

    if (search) {
      where += ` AND domain_name ILIKE $${params.length + 1}`;
      params.push(`%${search}%`);
    }

    where += ' AND is_active = true AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE d.domain_name = w.domain_name OR (w.domain_name LIKE \'*.%\' AND (d.domain_name = SUBSTRING(w.domain_name FROM 3) OR d.domain_name LIKE \'%.\' || SUBSTRING(w.domain_name FROM 3))))';

    const [dataResult, countResult] = await Promise.all([
      pool.query(
        `SELECT d.id, d.domain_name, d.blocked_at as created_at,
                COALESCE((SELECT executed_at FROM domain_executions WHERE domain_id = d.id ORDER BY executed_at DESC LIMIT 1), d.blocked_at) as executed_at
         FROM domains d
         WHERE ${where}
         ORDER BY d.id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      pool.query(`SELECT COUNT(*) FROM domains d WHERE ${where}`, params)
    ]);

    res.json({
      domains: dataResult.rows,
      total: parseInt(countResult.rows[0].count),
      page,
      limit
    });
  } catch (error) {
    console.error('Erro na API de domínios por ofício:', error);
    res.status(500).json({ error: 'Erro ao buscar domínios' });
  }
});

router.get('/api/notices/:id/files', ensurePermission('dashboard'), async (req, res) => {
  try {
    const { id } = req.params;
    const result = await pool.query(
      'SELECT id, original_file_name, mime_type FROM notice_files WHERE notice_id = $1 ORDER BY created_at DESC',
      [id]
    );
    res.json(result.rows);
  } catch (error) {
    console.error('Erro ao buscar arquivos:', error);
    res.status(500).json({ error: 'Erro ao buscar arquivos do ofício.' });
  }
});

router.get('/api/notices/:id/history', ensurePermission('notices'), async (req, res) => {
  const noticeId = Number(req.params.id);
  if (!noticeId || !Number.isInteger(noticeId)) {
    return res.status(400).json({ error: 'Ofício inválido.' });
  }

  try {
    const noticeResult = await pool.query(
      `SELECT n.id, n.notice_code, n.original_file_name, n.process_number, n.requesting_organ,
              n.status, n.notice_type, n.created_at, n.informed_at,
              n.block_start_date, n.block_end_date, n.auto_blocked_at, n.auto_unblocked_at,
              u_created.username AS created_by_username,
              u_informed.username AS informed_by_username,
              COALESCE((SELECT COUNT(*) FROM domains d WHERE d.notice_id = n.id), 0) AS total_domains,
              COALESCE((SELECT COUNT(*) FROM ips i WHERE i.notice_id = n.id), 0) AS total_ips
       FROM notices n
       LEFT JOIN users u_created ON u_created.id = n.uploaded_by
       LEFT JOIN users u_informed ON u_informed.id = n.informed_by
       WHERE n.id = $1`,
      [noticeId]
    );

    if (noticeResult.rows.length === 0) {
      return res.status(404).json({ error: 'Ofício não encontrado.' });
    }

    const notice = noticeResult.rows[0];

    const auditResult = await pool.query(
      `SELECT al.id, al.action, al.username_snapshot, al.ip_address, al.details, al.created_at,
              u.username AS current_username, u.full_name AS current_full_name
       FROM audit_logs al
       LEFT JOIN users u ON u.id = al.user_id
       WHERE (
         al.details->>'noticeId' = $1::text
         OR (al.action = 'domains.delete_by_notice' AND $2::text IS NOT NULL AND al.details->>'noticeCode' = $2::text)
       )
       ORDER BY al.created_at ASC, al.id ASC`,
      [noticeId, notice.notice_code || null]
    );

    const buildTargetSummary = (details, itemLabel, verb) => {
      const parts = [];
      const validCount = Number(details?.validCount || 0);
      const registeredCount = Number(details?.registeredCount || 0);
      const invalidCount = Number(details?.invalidCount || 0);
      if (validCount > 0) parts.push(`${validCount} ${itemLabel} ${verb}`);
      if (registeredCount > 0) parts.push(`${registeredCount} já cadastrado(s)`);
      if (invalidCount > 0) parts.push(`${invalidCount} inválido(s)`);
      return parts.length > 0 ? `${parts.join(' • ')}.` : `Operação de ${itemLabel} executada.`;
    };

    const events = auditResult.rows.map((row) => {
      const details = row.details && typeof row.details === 'object' ? row.details : {};
      const user = row.username_snapshot || row.current_username || row.current_full_name || 'Sistema';
      let stage = 'other';
      let title = row.action;
      let description = 'Evento registrado na auditoria.';
      const meta = {};

      switch (row.action) {
        case 'notices.create': {
          stage = 'registered';
          title = 'Ofício cadastrado';
          const fileCount = Number(details.fileCount || 0);
          description = fileCount > 0
            ? `Ofício registrado no sistema com ${fileCount} anexo(s).`
            : 'Ofício registrado no sistema.';
          break;
        }
        case 'notices.edit':
          stage = 'edited';
          title = 'Ofício editado';
          description = 'Informações do ofício foram atualizadas.';
          break;
        case 'notices.add_files': {
          stage = 'file';
          title = 'Anexo(s) adicionado(s)';
          const count = Number(details.fileCount || 1);
          description = `${count} arquivo(s) anexado(s) ao ofício.`;
          break;
        }
        case 'notices.delete_file':
          stage = 'file_removed';
          title = 'Anexo removido';
          description = details.original_file_name
            ? `Arquivo "${details.original_file_name}" removido do ofício.`
            : 'Anexo removido do ofício.';
          break;
        case 'notices.add_domains':
          stage = 'blocked';
          title = 'Domínios bloqueados';
          description = buildTargetSummary(details, 'domínio(s)', 'bloqueado(s)');
          break;
        case 'notices.schedule_domains':
          stage = 'scheduled';
          title = 'Domínios agendados';
          description = buildTargetSummary(details, 'domínio(s)', 'agendado(s)');
          if (details.scheduledFor) {
            meta.scheduledFor = details.scheduledFor;
          }
          break;
        case 'notices.unblock_domains':
          stage = 'unblocked';
          title = 'Domínios desbloqueados';
          description = buildTargetSummary(details, 'domínio(s)', 'desbloqueado(s)');
          break;
        case 'notices.add_ips':
          stage = 'blocked';
          title = 'IPs bloqueados';
          description = buildTargetSummary(details, 'IP(s)', 'bloqueado(s)');
          break;
        case 'notices.schedule_ips':
          stage = 'scheduled';
          title = 'IPs agendados';
          description = buildTargetSummary(details, 'IP(s)', 'agendado(s)');
          if (details.scheduledFor) {
            meta.scheduledFor = details.scheduledFor;
          }
          break;
        case 'notices.unblock_ips':
          stage = 'unblocked';
          title = 'IPs desbloqueados';
          description = buildTargetSummary(details, 'IP(s)', 'desbloqueado(s)');
          break;
        case 'notices.auto_block': {
          stage = 'blocked';
          title = 'Bloqueio automático executado';
          const parts = [];
          if (Number(details.domainsActivated || 0) > 0) parts.push(`${Number(details.domainsActivated)} domínio(s)`);
          if (Number(details.ipsActivated || 0) > 0) parts.push(`${Number(details.ipsActivated)} IP(s)`);
          description = parts.length > 0
            ? `Bloqueio ativado automaticamente no horário agendado: ${parts.join(' e ')}.`
            : 'Bloqueio automático executado no horário agendado.';
          if (details.scheduledAt) {
            meta.scheduledFor = details.scheduledAt;
          }
          break;
        }
        case 'notices.auto_unblock': {
          stage = 'unblocked';
          title = 'Desbloqueio automático executado';
          const parts = [];
          if (Number(details.domainsDeactivated || 0) > 0) parts.push(`${Number(details.domainsDeactivated)} domínio(s)`);
          if (Number(details.ipsDeactivated || 0) > 0) parts.push(`${Number(details.ipsDeactivated)} IP(s)`);
          description = parts.length > 0
            ? `Desbloqueio executado automaticamente no horário agendado: ${parts.join(' e ')}.`
            : 'Desbloqueio automático executado no horário agendado.';
          if (details.scheduledAt) {
            meta.scheduledFor = details.scheduledAt;
          }
          break;
        }
        case 'notices.inform':
          stage = 'informed';
          title = 'Ofício finalizado (Respondido)';
          description = 'Ofício marcado como respondido.';
          if (details.informedAt) {
            meta.informedAt = details.informedAt;
          }
          break;
        case 'reports.nslookup_start':
          stage = 'report';
          title = 'Relatório NSLookup iniciado';
          description = `${Number(details.totalDomains || 0)} domínio(s) incluído(s)${details.currentVersion ? ` (versão ${details.currentVersion})` : ''}.`;
          break;
        case 'domains.delete_by_notice':
          stage = 'removed';
          title = 'Domínios removidos do ofício';
          description = `${Number(details.affectedRows || 0)} domínio(s) removido(s).`;
          break;
        default:
          break;
      }

      return {
        id: row.id,
        action: row.action,
        stage,
        title,
        description,
        user,
        ipAddress: row.ip_address || null,
        timestamp: row.created_at,
        meta,
      };
    });

    const hasCreateEvent = events.some((e) => e.action === 'notices.create');
    if (!hasCreateEvent && notice.created_at) {
      events.push({
        id: `synthetic-create-${notice.id}`,
        action: 'notices.create',
        stage: 'registered',
        title: 'Ofício cadastrado',
        description: 'Ofício registrado no sistema.',
        user: notice.created_by_username || 'Sistema',
        ipAddress: null,
        timestamp: notice.created_at,
        meta: {},
      });
    }

    const hasTargetEvent = events.some((e) =>
      [
        'notices.add_domains',
        'notices.unblock_domains',
        'notices.add_ips',
        'notices.unblock_ips',
        'notices.schedule_domains',
        'notices.schedule_ips',
        'notices.auto_block',
        'notices.auto_unblock',
      ].includes(e.action)
    );
    const totalDomains = Number(notice.total_domains || 0);
    const totalIps = Number(notice.total_ips || 0);
    if (!hasTargetEvent && (totalDomains > 0 || totalIps > 0 || notice.status === 'blocked' || notice.status === 'unblocked')) {
      const firstTargetRes = await pool.query(
        `SELECT t.created_at, u.username
         FROM (
           SELECT created_at, created_by FROM domains WHERE notice_id = $1
           UNION ALL
           SELECT created_at, created_by FROM ips WHERE notice_id = $1
         ) t
         LEFT JOIN users u ON u.id = t.created_by
         ORDER BY t.created_at ASC
         LIMIT 1`,
        [noticeId]
      );
      if (firstTargetRes.rows.length > 0) {
        const isUnblock = notice.notice_type === 'unblock';
        const targetParts = [];
        if (totalDomains > 0) targetParts.push(`${totalDomains} domínio(s)`);
        if (totalIps > 0) targetParts.push(`${totalIps} IP(s)`);
        events.push({
          id: `synthetic-target-${notice.id}`,
          action: isUnblock ? 'notices.unblock_domains' : 'notices.add_domains',
          stage: isUnblock ? 'unblocked' : 'blocked',
          title: isUnblock ? 'Ofício desbloqueado' : 'Ofício bloqueado',
          description: targetParts.length > 0
            ? `Alvos vinculados: ${targetParts.join(' e ')}.`
            : (isUnblock ? 'Desbloqueio aplicado ao ofício.' : 'Bloqueio aplicado ao ofício.'),
          user: firstTargetRes.rows[0].username || 'Sistema',
          ipAddress: null,
          timestamp: firstTargetRes.rows[0].created_at,
          meta: {},
        });
      }
    }

    const hasInformEvent = events.some((e) => e.action === 'notices.inform');
    if (!hasInformEvent && (notice.status === 'informed' || notice.informed_at)) {
      events.push({
        id: `synthetic-inform-${notice.id}`,
        action: 'notices.inform',
        stage: 'informed',
        title: 'Ofício finalizado (Respondido)',
        description: 'Ofício marcado como respondido.',
        user: notice.informed_by_username || 'Sistema',
        ipAddress: null,
        timestamp: notice.informed_at || notice.created_at,
        meta: notice.informed_at ? { informedAt: notice.informed_at } : {},
      });
    }

    events.sort((a, b) => new Date(a.timestamp).getTime() - new Date(b.timestamp).getTime());

    return res.json({
      notice: {
        id: notice.id,
        notice_code: notice.notice_code,
        original_file_name: notice.original_file_name,
        process_number: notice.process_number,
        requesting_organ: notice.requesting_organ,
        status: notice.status || 'registered',
        notice_type: notice.notice_type || 'block',
        total_domains: totalDomains,
        total_ips: totalIps,
        created_at: notice.created_at,
        informed_at: notice.informed_at,
        block_start_date: notice.block_start_date,
        block_end_date: notice.block_end_date,
        auto_blocked_at: notice.auto_blocked_at,
        auto_unblocked_at: notice.auto_unblocked_at,
      },
      events,
    });
  } catch (error) {
    console.error('Erro ao buscar histórico do ofício:', error);
    return res.status(500).json({ error: 'Erro ao buscar histórico do ofício.' });
  }
});

router.get('/api/domains/global', ensurePermission('dashboard'), async (req, res) => {
  const search = (req.query.search || '').trim();
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.max(1, parseInt(req.query.limit) || 10);
  const offset = (page - 1) * limit;

  try {
    let where = 'd.is_active = true AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE d.domain_name = w.domain_name OR (w.domain_name LIKE \'*.%\' AND (d.domain_name = SUBSTRING(w.domain_name FROM 3) OR d.domain_name LIKE \'%.\' || SUBSTRING(w.domain_name FROM 3))))';
    let params = [];
    if (search) {
      where += ' AND d.domain_name ILIKE $1';
      params.push(`%${search}%`);
    }

    const [dataResult, countResult] = await Promise.all([
      pool.query(
        `SELECT d.id, d.domain_name, d.blocked_at as created_at, n.notice_code,
                COALESCE((SELECT executed_at FROM domain_executions WHERE domain_id = d.id ORDER BY executed_at DESC LIMIT 1), d.blocked_at) as executed_at
         FROM domains d
         LEFT JOIN notices n ON d.notice_id = n.id
         WHERE ${where}
         ORDER BY d.id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      pool.query(`SELECT COUNT(*) FROM domains d WHERE ${where}`, params)
    ]);

    res.json({
      domains: dataResult.rows,
      total: parseInt(countResult.rows[0].count),
      page,
      limit
    });
  } catch (error) {
    console.error('Erro na API de domínios global:', error);
    res.status(500).json({ error: 'Erro ao buscar domínios globais' });
  }
});

router.get('/', (req, res) => {
  if (req.session.user) {
    return res.redirect('/dashboard');
  }

  return res.redirect('/login');
});

router.get('/dashboard', ensurePermission('dashboard'), async (req, res) => {
  const toast = consumeFlash(req);

  try {
    const [{ rows: totalsRows }, { rows: noticesCountRows }] = await Promise.all([
      pool.query(
        `SELECT
            COUNT(*) FILTER (WHERE is_active = true AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE domains.domain_name = w.domain_name OR (w.domain_name LIKE '*.%' AND (domains.domain_name = SUBSTRING(w.domain_name FROM 3) OR domains.domain_name LIKE '%.' || SUBSTRING(w.domain_name FROM 3))))) AS total_count,
            COUNT(*) FILTER (WHERE is_active = true AND notice_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE domains.domain_name = w.domain_name OR (w.domain_name LIKE '*.%' AND (domains.domain_name = SUBSTRING(w.domain_name FROM 3) OR domains.domain_name LIKE '%.' || SUBSTRING(w.domain_name FROM 3))))) AS with_notice_count,
            COUNT(*) FILTER (WHERE is_active = true AND notice_id IS NULL AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE domains.domain_name = w.domain_name OR (w.domain_name LIKE '*.%' AND (domains.domain_name = SUBSTRING(w.domain_name FROM 3) OR domains.domain_name LIKE '%.' || SUBSTRING(w.domain_name FROM 3))))) AS without_notice_count
         FROM domains`
      ),
      pool.query('SELECT COUNT(*) AS total_notices FROM notices')
    ]);

    const totals = {
      ...totalsRows[0],
      total_notices: parseInt(noticesCountRows[0].total_notices)
    };

    return res.render('dashboard', {
      title: 'Dashboard - DNSBlock',
      user: req.session.user,
      totals,
      toast,
      message: null,
      error: null
    });
  } catch (error) {
    console.error('Erro ao carregar dashboard:', error);
    return res.status(500).render('dashboard', {
      title: 'Dashboard - DNSBlock',
      user: req.session.user,
      totals: { total_count: 0, with_notice_count: 0, without_notice_count: 0, total_notices: 0 },
      toast,
      message: null,
      error: 'Erro ao carregar os dados do dashboard.'
    });
  }
});

router.get('/dns/integration', ensurePermission('integration'), async (req, res) => {
  const toast = consumeFlash(req);

  try {
    const viewData = await getDnsIntegrationViewData(req);

    return res.render('dns-integration', {
      title: 'Integração DNS - DNSBlock',
      user: req.session.user,
      message: null,
      error: null,
      toast,
      ...viewData,
    });
  } catch (error) {
    console.error('Erro ao carregar página de integração DNS:', error);
    return res.status(500).render('dns-integration', {
      title: 'Integração DNS - DNSBlock',
      user: req.session.user,
      activeDnsApiToken: null,
      generatedDnsApiToken: null,
      dnsEndpointUrls: {
        version: `${getPublicBaseUrl(req)}/dns/version`,
        blocklist: `${getPublicBaseUrl(req)}/dns/blocklist`,
      },
      message: null,
      error: 'Erro interno ao carregar a integração DNS.',
      toast,
    });
  }
});

router.get('/dns/blocklist/download', ensurePermission('integration'), async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT domain_name
       FROM domains
       WHERE is_active = true AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE domains.domain_name = w.domain_name OR (w.domain_name LIKE '*.%' AND (domains.domain_name = SUBSTRING(w.domain_name FROM 3) OR domains.domain_name LIKE '%.' || SUBSTRING(w.domain_name FROM 3))))
       ORDER BY domain_name ASC`
    );

    const lines = result.rows.map((row) => `local-zone: "${row.domain_name}" always_nxdomain`);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="dnsblock.conf"');
    
    await logAudit(pool, {
      req,
      action: 'dns.download_blocklist',
      details: { count: lines.length }
    });

    return res.send(lines.join('\n'));
  } catch (error) {
    console.error('Erro ao baixar lista de bloqueio:', error);
    return res.status(500).send('Erro ao gerar lista de bloqueio para download.');
  }
});

router.get('/reports/nslookup', ensurePermission('reports'), async (req, res) => {
  const toast = consumeFlash(req);
  let reportJob = null;
  const currentSessionJobId = req.session.nslookupReportJobId || null;

  try {
    const [versionResult, latestGeneralReportResult] = await Promise.all([
      pool.query(
        `SELECT version
         FROM blocklist_versions
         ORDER BY id DESC
         LIMIT 1`
      ),
      pool.query(
        `SELECT job_id, blocklist_version, status, progress, total, processed, report_file_name, error, updated_at, report_scope, notice_id
         FROM blocklist_reports
         WHERE report_scope = 'general'
         ORDER BY id DESC
         LIMIT 1`
      ),
    ]);

    let latestBlocklistVersion = versionResult.rows.length > 0 ? versionResult.rows[0].version : null;
    let latestGeneralReport = latestGeneralReportResult.rows.length > 0 ? latestGeneralReportResult.rows[0] : null;

    if (currentSessionJobId) {
      const currentJob = getJob(currentSessionJobId);
      if (currentJob) {
        reportJob = getPublicJobData(currentJob);
      } else {
        const persistedJobResult = await pool.query(
          `SELECT br.job_id,
                  br.status,
                  br.progress,
                  br.total,
                  br.processed,
                  br.error,
                  br.report_file_name,
                  br.report_scope,
                  br.notice_id,
                  COALESCE(NULLIF(TRIM(n.notice_code), ''), CONCAT('Oficio #', n.id::text)) AS notice_code
           FROM blocklist_reports br
           LEFT JOIN notices n ON n.id = br.notice_id
           WHERE br.job_id = $1
           LIMIT 1`,
          [currentSessionJobId]
        );

        if (persistedJobResult.rows.length > 0) {
          const row = persistedJobResult.rows[0];
          reportJob = {
            id: row.job_id,
            status: row.status,
            progress: Number(row.progress || 0),
            total: Number(row.total || 0),
            processed: Number(row.processed || 0),
            error: row.error || null,
            reportFileName: row.report_file_name || null,
            reportScope: row.report_scope || 'general',
            noticeId: row.notice_id || null,
            noticeCode: row.notice_code || null,
            scopeLabel: row.report_scope === 'notice'
              ? `Oficio ${row.notice_code || row.notice_id || ''}`.trim()
              : 'Geral',
          };
        } else {
          delete req.session.nslookupReportJobId;
        }
      }
    }

    const noticeReportsResult = await pool.query(
      `SELECT
          n.id,
          COALESCE(NULLIF(TRIM(n.notice_code), ''), CONCAT('Oficio #', n.id::text)) AS notice_code,
          COUNT(d.id)::INTEGER AS active_domains,
          last_report.job_id AS latest_job_id,
          last_report.status AS latest_status,
          last_report.progress AS latest_progress,
          last_report.report_file_name AS latest_report_file_name
       FROM notices n
       JOIN domains d
         ON d.notice_id = n.id
        AND d.is_active = true
       LEFT JOIN LATERAL (
         SELECT job_id, status, progress, report_file_name
         FROM blocklist_reports
         WHERE report_scope = 'notice'
           AND notice_id = n.id
           AND ($1::VARCHAR IS NULL OR blocklist_version = $1)
         ORDER BY id DESC
         LIMIT 1
       ) last_report ON true
       GROUP BY n.id, notice_code, last_report.job_id, last_report.status, last_report.progress, last_report.report_file_name
       ORDER BY n.id DESC`,
      [latestBlocklistVersion]
    );

    // If there is no active in-memory job, expose the latest completed report of the current version.
    if (!reportJob && latestGeneralReport && latestBlocklistVersion && latestGeneralReport.blocklist_version === latestBlocklistVersion) {
      reportJob = {
        id: latestGeneralReport.job_id,
        status: latestGeneralReport.status,
        progress: Number(latestGeneralReport.progress || 0),
        total: Number(latestGeneralReport.total || 0),
        processed: Number(latestGeneralReport.processed || 0),
        error: latestGeneralReport.error || null,
        reportFileName: latestGeneralReport.report_file_name || null,
        reportScope: 'general',
        noticeId: null,
        noticeCode: null,
        scopeLabel: 'Geral',
      };
    }

    return res.render('reports-nslookup', {
      title: 'Relatórios - DNSBlock',
      user: req.session.user,
      reportJob,
      latestBlocklistVersion,
      latestGeneralReport,
      noticeReports: noticeReportsResult.rows,
      message: null,
      error: null,
      toast,
    });
  } catch (error) {
    console.error('Erro ao carregar página de relatórios:', error);
    return res.status(500).render('reports-nslookup', {
      title: 'Relatórios - DNSBlock',
      user: req.session.user,
      reportJob,
      latestBlocklistVersion: null,
      latestGeneralReport: null,
      noticeReports: [],
      message: null,
      error: 'Erro interno ao carregar a página de relatórios.',
      toast,
    });
  }
});

router.get('/domains/new', ensureAuthenticated, async (req, res) => {
  const toast = consumeFlash(req);
  const page = parseInt(req.query.page, 10) || 1;
  const pageSize = parseInt(req.query.pageSize, 10) || 5;
  const search = (req.query.search || '').trim();
  try {
    const invalidDomainsReview = await getInvalidDomainsReview(req.session.user.id, { page, pageSize, search });
    return renderDomainsForm(res, {
      user: req.session.user,
      message: null,
      error: null,
      inputDomains: '',
      inputNoticeCode: '',
      inputBlockStartDate: '',
      inputBlockEndDate: '',
      invalidDomainsReview,
      toast,
    });
  } catch (error) {
    console.error('Erro ao carregar domínios inválidos para revisão:', error);
    return renderDomainsForm(res, {
      user: req.session.user,
      message: null,
      error: null,
      inputDomains: '',
      inputNoticeCode: '',
      inputBlockStartDate: '',
      inputBlockEndDate: '',
      invalidDomainsReview: { rows: [], total: 0, page, pageSize, search, totalPages: 1 },
      toast,
    });
  }
});

router.post(
  '/notices',
  ensurePermission('notices.create'),
  upload.array('noticeFile'),
  async (req, res) => {
    const noticeCode = fixEncoding(req.body.noticeCode || '').trim();
    const noticeName = fixEncoding(req.body.noticeName || '').trim();
    const processNumber = fixEncoding(req.body.processNumber || '').trim();
    const requestingOrgan = fixEncoding(req.body.requestingOrgan || '').trim();
    const tzOffsetMinutes = req.body.tzOffsetMinutes;
    const blockStartDate = parseScheduleDateTime(req.body.blockStartDate, tzOffsetMinutes);
    const blockEndDate = parseScheduleDateTime(req.body.blockEndDate, tzOffsetMinutes);
    const noticeType = req.body.noticeType || 'block';
    const files = req.files;

    if (blockStartDate && blockEndDate && new Date(blockEndDate) < new Date(blockStartDate)) {
      removeUploadedFiles(files || []);
      setFlash(req, 'error', 'A data/hora de término deve ser igual ou posterior à data/hora de início.');
      return res.redirect('/notices');
    }

    if (!noticeCode || !noticeName) {
      const invalidDomainsReview = await getInvalidDomainsReview(req.session.user.id).catch(() => ({ rows: [], total: 0, page: 1, pageSize: 5, search: '', totalPages: 1 }));
      return res.status(400).render('domains-new', {
        title: 'Cadastrar Ofício - DNSBlock',
        user: req.session.user,
        message: null,
        error: 'Preencha o número e o nome do ofício.',
        inputNoticeCode: noticeCode,
        invalidDomainsReview,
        toast: null,
      });
    }

    try {
      const noticeResult = await pool.query(
        `INSERT INTO notices (notice_code, original_file_name, uploaded_by, block_start_date, block_end_date, notice_type, process_number, requesting_organ) 
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING id`,
        [noticeCode, noticeName, req.session.user.id, blockStartDate, blockEndDate, noticeType, processNumber || null, requestingOrgan || null]
      );
      
      const newNoticeId = noticeResult.rows[0].id;

      if (files && files.length > 0) {
        for (const file of files) {
          await pool.query(
            `INSERT INTO notice_files (notice_id, original_file_name, stored_file_name, mime_type, file_size, uploaded_by)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [newNoticeId, fixEncoding(file.originalname), file.filename, file.mimetype, file.size, req.session.user.id]
          );
        }
      }

      await logAudit(pool, {
        req,
        action: 'notices.create',
        details: {
          noticeId: newNoticeId,
          noticeCode,
          noticeName,
          processNumber,
          requestingOrgan,
          blockStartDate,
          blockEndDate,
          fileCount: files ? files.length : 0
        },
      });

      setFlash(req, 'success', 'Ofício cadastrado com sucesso!');
      return res.redirect('/notices');
    } catch (error) {
      console.error('Erro ao cadastrar ofício:', error);
      const invalidDomainsReview = await getInvalidDomainsReview(req.session.user.id).catch(() => ({ rows: [], total: 0, page: 1, pageSize: 5, search: '', totalPages: 1 }));
      return res.status(500).render('domains-new', {
        title: 'Cadastrar Ofício - DNSBlock',
        user: req.session.user,
        message: null,
        error: 'Erro interno ao cadastrar ofício.',
        inputNoticeCode: noticeCode,
        invalidDomainsReview,
        toast: null,
      });
    }
  }
);

router.post(
  '/notices/add-files',
  ensurePermission('notices.add_files'),
  upload.array('noticeFile'),
  async (req, res) => {
    const noticeId = Number(req.body.noticeId);
    const files = req.files;

    if (!noticeId || !Number.isInteger(noticeId)) {
      setFlash(req, 'error', 'Ofício inválido.');
      return res.redirect('/notices');
    }

    if (!files || files.length === 0) {
      setFlash(req, 'error', 'Nenhum arquivo enviado.');
      return res.redirect('/notices');
    }

    try {
      // Verifica se o ofício já foi informado
      const noticeCheck = await pool.query("SELECT status FROM notices WHERE id = $1", [noticeId]);
      if (noticeCheck.rows.length > 0 && noticeCheck.rows[0].status === 'informed') {
        setFlash(req, 'error', 'Não é permitido anexar arquivos a um ofício já respondido.');
        return res.redirect('/notices');
      }

      for (const file of files) {
        await pool.query(
          `INSERT INTO notice_files (notice_id, original_file_name, stored_file_name, mime_type, file_size, uploaded_by)
           VALUES ($1, $2, $3, $4, $5, $6)`,
          [noticeId, fixEncoding(file.originalname), file.filename, file.mimetype, file.size, req.session.user.id]
        );
      }

      await logAudit(pool, {
        req,
        action: 'notices.add_files',
        details: {
          noticeId,
          fileCount: files.length
        },
      });

      setFlash(req, 'success', 'Arquivo(s) anexado(s) com sucesso!');
      return res.redirect('/notices');
    } catch (error) {
      console.error('Erro ao anexar arquivos ao ofício:', error);
      setFlash(req, 'error', 'Erro interno ao anexar arquivos.');
      return res.redirect('/notices');
    }
  }
);

  // Blocos de validação de datas removidos após refatoração para fluxo por ofício

  // Trecho removido: lógica antiga de cadastro de domínios não é mais usada
  // Trecho removido: lógica antiga de cadastro de domínios não é mais usada

  // Trecho removido: lógica antiga de cadastro/reativação de domínios não é mais usada

// Marca um ofício como informado/respondido
router.post('/notices/:id/inform', ensurePermission('notices.inform'), async (req, res) => {
  const noticeId = Number(req.params.id);
  const informedAt = req.body.informedAt;
  const userId = req.session.user.id;

  if (!noticeId || !informedAt) {
    return res.status(400).json({ error: 'Dados insuficientes para marcar como informado.' });
  }

  try {
    // Verifica se o ofício tem domínios ou IPs antes de permitir marcar como informado
    const targetCheck = await pool.query(`
      SELECT 
        (SELECT COUNT(*) FROM domains WHERE notice_id = $1) as domain_count,
        (SELECT COUNT(*) FROM ips WHERE notice_id = $1) as ip_count
    `, [noticeId]);
    
    const domainCount = parseInt(targetCheck.rows[0].domain_count || 0);
    const ipCount = parseInt(targetCheck.rows[0].ip_count || 0);

    if (domainCount === 0 && ipCount === 0) {
      return res.status(400).json({ error: 'Não é permitido responder um ofício que não possui alvos (domínios ou IPs) cadastrados.' });
    }

    await pool.query(
      `UPDATE notices 
       SET status = 'informed', 
           informed_at = $1, 
           informed_by = $2 
       WHERE id = $3`,
      [informedAt, userId, noticeId]
    );

      await logAudit(pool, {
        req,
        action: 'notices.inform',
        details: {
          noticeId,
          informedAt
        },
      });

      return res.json({ success: true });
  } catch (error) {
    console.error('Erro ao marcar ofício como informado:', error);
    return res.status(500).json({ error: 'Erro interno ao atualizar status do ofício.' });
  }
});

// Edita um ofício cadastrado
router.post('/notices/:id/edit', ensurePermission('notices.create'), async (req, res) => {
  const noticeId = Number(req.params.id);
  const noticeCode = fixEncoding(req.body.noticeCode || '').trim();
  const noticeName = fixEncoding(req.body.noticeName || '').trim();
  const processNumber = fixEncoding(req.body.processNumber || '').trim();
  const requestingOrgan = fixEncoding(req.body.requestingOrgan || '').trim();
  const tzOffsetMinutes = req.body.tzOffsetMinutes;
  const blockStartDate = parseScheduleDateTime(req.body.blockStartDate, tzOffsetMinutes);
  const blockEndDate = parseScheduleDateTime(req.body.blockEndDate, tzOffsetMinutes);
  const noticeType = req.body.noticeType || 'block';

  if (!noticeId || !noticeCode || !noticeName) {
    setFlash(req, 'error', 'Preencha o número e o nome do ofício.');
    return res.redirect('/notices');
  }

  if (blockStartDate && blockEndDate && new Date(blockEndDate) < new Date(blockStartDate)) {
    setFlash(req, 'error', 'A data/hora de término deve ser igual ou posterior à data/hora de início.');
    return res.redirect('/notices');
  }

  try {
    const checkNotice = await pool.query('SELECT status FROM notices WHERE id = $1', [noticeId]);
    if (checkNotice.rows.length === 0) {
      setFlash(req, 'error', 'Ofício não encontrado.');
      return res.redirect('/notices');
    }
    const currentStatus = checkNotice.rows[0].status || 'registered';
    if (!['registered', 'scheduled'].includes(currentStatus)) {
      setFlash(req, 'error', 'Apenas ofícios no status "Cadastrado" ou "Agendado" podem ser editados.');
      return res.redirect('/notices');
    }

    await pool.query(
      `UPDATE notices 
       SET notice_code = $1, 
           original_file_name = $2, 
           process_number = $3, 
           requesting_organ = $4,
           block_start_date = $5,
           block_end_date = $6,
           notice_type = $7,
           auto_blocked_at = NULL,
           auto_unblocked_at = NULL
       WHERE id = $8`,
      [noticeCode, noticeName, processNumber || null, requestingOrgan || null, blockStartDate, blockEndDate, noticeType, noticeId]
    );

    await logAudit(pool, {
      req,
      action: 'notices.edit',
      details: {
        noticeId,
        noticeCode,
        noticeName,
        processNumber,
        requestingOrgan,
        blockStartDate,
        blockEndDate,
      },
    });

    // Se o ofício estava "Agendado" e o usuário removeu o agendamento futuro, aplica imediatamente
    if (currentStatus === 'scheduled') {
      const now = new Date();
      const endAt = blockEndDate ? new Date(blockEndDate) : null;
      const shouldActivateNow = noticeType !== 'unblock' && !blockStartDate && (!endAt || endAt > now);
      const shouldUnblockNow = noticeType === 'unblock' && !blockStartDate && !blockEndDate;

      if (shouldActivateNow || shouldUnblockNow) {
        const tx = await pool.connect();
        try {
          await tx.query('BEGIN');
          const domRes = await tx.query(
            `UPDATE domains SET is_active = $1, blocked_at = CASE WHEN $1 THEN NOW() ELSE blocked_at END, updated_at = NOW()
             WHERE notice_id = $2 AND is_active = $3`,
            [shouldActivateNow, noticeId, !shouldActivateNow]
          );
          await tx.query(
            `UPDATE ips SET is_active = $1, updated_at = NOW()
             WHERE notice_id = $2 AND is_active = $3`,
            [shouldActivateNow, noticeId, !shouldActivateNow]
          );
          await tx.query(
            'UPDATE notices SET status = $1 WHERE id = $2',
            [shouldActivateNow ? 'blocked' : 'unblocked', noticeId]
          );
          if (domRes.rowCount > 0) {
            await createNextBlocklistVersion(tx, req.session.user.id, shouldActivateNow ? 'block-by-notice-edit' : 'unblock-by-notice-edit');
          }
          await tx.query('COMMIT');
        } catch (txErr) {
          await tx.query('ROLLBACK');
          throw txErr;
        } finally {
          tx.release();
        }
      }
    }

    // Caso o novo horário agendado já esteja vencido, aplica imediatamente
    await processScheduledNotices(pool);

    setFlash(req, 'success', 'Ofício editado com sucesso!');
    return res.redirect('/notices');
  } catch (error) {
    console.error('Erro ao editar ofício:', error);
    setFlash(req, 'error', 'Erro interno ao editar ofício.');
    return res.redirect('/notices');
  }
});

// Exclui um ofício cadastrado
router.post('/notices/:id/delete', ensurePermission('notices.delete_full'), async (req, res) => {
  const noticeId = Number(req.params.id);

  if (!noticeId) {
    setFlash(req, 'error', 'ID do ofício inválido.');
    return res.redirect('/notices');
  }

  try {
    const checkNotice = await pool.query('SELECT status, notice_code FROM notices WHERE id = $1', [noticeId]);
    if (checkNotice.rows.length === 0) {
      setFlash(req, 'error', 'Ofício não encontrado.');
      return res.redirect('/notices');
    }
    const notice = checkNotice.rows[0];
    if (notice.status && notice.status !== 'registered') {
      setFlash(req, 'error', 'Apenas ofícios no status "Cadastrado" podem ser excluídos.');
      return res.redirect('/notices');
    }

    // Busca os arquivos para exclusão do disco
    const filesResult = await pool.query('SELECT stored_file_name FROM notice_files WHERE notice_id = $1', [noticeId]);

    const client = await pool.connect();
    try {
      await client.query('BEGIN');

      // 1. Exclui domínios vinculados (o que remove domain_executions por cascade)
      await client.query('DELETE FROM domains WHERE notice_id = $1', [noticeId]);

      // 2. Exclui IPs vinculados (se houver)
      await client.query('DELETE FROM ips WHERE notice_id = $1', [noticeId]);

      // 3. Exclui relatórios vinculados
      await client.query('DELETE FROM blocklist_reports WHERE notice_id = $1', [noticeId]);

      // 4. Exclui o ofício (o que remove notice_files do banco por cascade)
      await client.query('DELETE FROM notices WHERE id = $1', [noticeId]);

      await client.query('COMMIT');
    } catch (transactionError) {
      await client.query('ROLLBACK');
      throw transactionError;
    } finally {
      client.release();
    }

    // Exclui os arquivos físicos do disco
    if (filesResult.rows.length > 0) {
      for (const fileRow of filesResult.rows) {
        if (fileRow.stored_file_name) {
          const filePath = path.join(uploadsDir, fileRow.stored_file_name);
          try {
            if (fs.existsSync(filePath)) {
              fs.unlinkSync(filePath);
            }
          } catch (fileErr) {
            console.error(`Erro ao remover arquivo físico ${fileRow.stored_file_name}:`, fileErr);
          }
        }
      }
    }

    await logAudit(pool, {
      req,
      action: 'notices.delete_full',
      details: {
        noticeId,
        noticeCode: notice.notice_code
      },
    });

    setFlash(req, 'success', 'Ofício excluído com sucesso!');
    return res.redirect('/notices');
  } catch (error) {
    console.error('Erro ao excluir ofício:', error);
    setFlash(req, 'error', 'Erro interno ao excluir ofício.');
    return res.redirect('/notices');
  }
});


router.get('/notices/:id/download/:fileId', ensureAuthenticated, async (req, res) => {
  const noticeId = Number(req.params.id);
  const fileId = Number(req.params.fileId);

  if (!Number.isInteger(noticeId) || noticeId <= 0 || !Number.isInteger(fileId) || fileId <= 0) {
    return res.status(400).send('Parâmetros inválidos.');
  }

  try {
    const result = await pool.query(
      `SELECT original_file_name, stored_file_name, mime_type
       FROM notice_files
       WHERE id = $1 AND notice_id = $2`,
      [fileId, noticeId]
    );

    if (result.rows.length === 0) {
      return res.status(404).send('Arquivo não encontrado.');
    }

    const fileData = result.rows[0];

    if (!fileData.stored_file_name) {
      return res.status(404).send('Este ofício não possui arquivo anexado.');
    }

    const filePath = path.join(uploadsDir, fileData.stored_file_name);

    if (!fs.existsSync(filePath)) {
      return res.status(404).send('Arquivo não encontrado no servidor.');
    }

    if (fileData.mime_type) {
      res.setHeader('Content-Type', fileData.mime_type);
    }

    return res.download(filePath, fileData.original_file_name || fileData.stored_file_name);
  } catch (error) {
    console.error('Erro ao baixar arquivo do ofício:', error);
    return res.status(500).send('Erro interno ao baixar arquivo.');
  }
});

// Exclui um anexo individual de um ofício (apenas se status = registered)
router.post('/notices/:id/files/:fileId/delete', ensurePermission('notices.add_files'), async (req, res) => {
  const noticeId = Number(req.params.id);
  const fileId = Number(req.params.fileId);

  if (!Number.isInteger(noticeId) || noticeId <= 0 || !Number.isInteger(fileId) || fileId <= 0) {
    return res.status(400).json({ error: 'Parâmetros inválidos.' });
  }

  try {
    // Verifica se o ofício existe e está no status registrado
    const noticeRes = await pool.query('SELECT status FROM notices WHERE id = $1', [noticeId]);
    if (noticeRes.rows.length === 0) {
      return res.status(404).json({ error: 'Ofício não encontrado.' });
    }
    if (noticeRes.rows[0].status && noticeRes.rows[0].status !== 'registered') {
      return res.status(403).json({ error: 'Apenas ofícios no status "Cadastrado" permitem exclusão de anexos.' });
    }

    // Busca o arquivo
    const fileRes = await pool.query(
      'SELECT stored_file_name, original_file_name FROM notice_files WHERE id = $1 AND notice_id = $2',
      [fileId, noticeId]
    );
    if (fileRes.rows.length === 0) {
      return res.status(404).json({ error: 'Anexo não encontrado.' });
    }

    const { stored_file_name, original_file_name } = fileRes.rows[0];

    // Remove do banco
    await pool.query('DELETE FROM notice_files WHERE id = $1', [fileId]);

    // Remove do disco
    if (stored_file_name) {
      const filePath = path.join(uploadsDir, stored_file_name);
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch (fileErr) {
        console.error(`Erro ao remover arquivo físico ${stored_file_name}:`, fileErr);
      }
    }

    await logAudit(pool, {
      req,
      action: 'notices.delete_file',
      details: { noticeId, fileId, original_file_name },
    });

    return res.json({ success: true });
  } catch (error) {
    console.error('Erro ao excluir anexo do ofício:', error);
    return res.status(500).json({ error: 'Erro interno ao excluir anexo.' });
  }
});


router.get('/dns/blocklist', async (req, res) => {
  return ensureDnsApiToken(req, res, async () => {
  try {
    const result = await pool.query(
      `SELECT domain_name
       FROM domains
       WHERE is_active = true AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE domains.domain_name = w.domain_name OR (w.domain_name LIKE '*.%' AND (domains.domain_name = SUBSTRING(w.domain_name FROM 3) OR domains.domain_name LIKE '%.' || SUBSTRING(w.domain_name FROM 3))))
       ORDER BY domain_name ASC`
    );

    const lines = result.rows.map((row) => `local-zone: "${row.domain_name}" always_nxdomain`);
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.send(lines.join('\n'));
  } catch (error) {
    console.error('Erro ao gerar lista de bloqueio para DNS:', error);
    return res.status(500).send('Erro ao gerar lista de bloqueio.');
  }
  });
});

router.get('/dns/version', async (req, res) => {
  return ensureDnsApiToken(req, res, async () => {
  try {
    const currentVersion = await getOrCreateCurrentBlocklistVersion();
    res.setHeader('Content-Type', 'text/plain; charset=utf-8');
    return res.send(`${currentVersion}\n`);
  } catch (error) {
    console.error('Erro ao obter versão da blocklist:', error);
    return res.status(500).send('Erro ao obter versão da blocklist.');
  }
  });
});

router.post('/dns/tokens/generate', ensureAuthenticated, async (req, res) => {
  const plainToken = generateDnsApiTokenValue();
  const tokenHash = hashDnsApiToken(plainToken);
  const tokenPrefix = plainToken.slice(0, 18);

  try {
    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      await client.query(
        `UPDATE dns_api_tokens
         SET revoked_at = now(),
             revoked_by = $1
         WHERE revoked_at IS NULL`,
        [req.session.user.id]
      );

      await client.query(
        `INSERT INTO dns_api_tokens (token_name, token_hash, token_prefix, created_by)
         VALUES ($1, $2, $3, $4)`,
        ['DNS Export', tokenHash, tokenPrefix, req.session.user.id]
      );

      await client.query('COMMIT');
    } catch (transactionError) {
      await client.query('ROLLBACK');
      throw transactionError;
    } finally {
      client.release();
    }

    req.session.generatedDnsApiToken = plainToken;
    await logAudit(pool, {
      req,
      action: 'dns.token_generate',
      details: {
        tokenPrefix,
      },
    });
    return redirectWithFlash(req, res, 'success', 'Novo token DNS gerado. Copie e atualize o servidor BIND agora.', '/dns/integration');
  } catch (error) {
    console.error('Erro ao gerar token DNS:', error);
    return redirectWithFlash(req, res, 'error', 'Erro ao gerar token DNS.', '/dns/integration');
  }
});

router.post('/dns/tokens/revoke', ensureAuthenticated, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE dns_api_tokens
       SET revoked_at = now(),
           revoked_by = $1
       WHERE revoked_at IS NULL`,
      [req.session.user.id]
    );

    if (result.rowCount === 0) {
      return redirectWithFlash(req, res, 'info', 'Nenhum token DNS ativo para revogar.', '/dns/integration');
    }

    delete req.session.generatedDnsApiToken;
    await logAudit(pool, {
      req,
      action: 'dns.token_revoke',
      details: {
        revokedCount: result.rowCount,
      },
    });
    return redirectWithFlash(req, res, 'success', 'Token DNS revogado com sucesso.', '/dns/integration');
  } catch (error) {
    console.error('Erro ao revogar token DNS:', error);
    return redirectWithFlash(req, res, 'error', 'Erro ao revogar token DNS.', '/dns/integration');
  }
});

router.post('/reports/nslookup/start', ensureAuthenticated, async (req, res) => {
  try {
    const rawNoticeId = String(req.body.noticeId || '').trim();
    const requestedNoticeId = rawNoticeId ? Number(rawNoticeId) : null;
    const isNoticeReport = Number.isInteger(requestedNoticeId) && requestedNoticeId > 0;

    const currentVersion = await getOrCreateCurrentBlocklistVersion();

    let noticeInfo = null;
    if (isNoticeReport) {
      const noticeResult = await pool.query(
        `SELECT id,
                COALESCE(NULLIF(TRIM(notice_code), ''), CONCAT('Oficio #', id::text)) AS notice_code
         FROM notices
         WHERE id = $1
         LIMIT 1`,
        [requestedNoticeId]
      );

      if (noticeResult.rows.length === 0) {
        return redirectWithFlash(req, res, 'error', 'Oficio informado nao foi encontrado.', '/reports/nslookup');
      }

      noticeInfo = noticeResult.rows[0];
    }

    const reportScope = isNoticeReport ? 'notice' : 'general';
    const scopedNoticeId = isNoticeReport ? requestedNoticeId : null;
    const scopeLabel = isNoticeReport ? `Oficio ${noticeInfo.notice_code}` : 'Geral';

    const reportForCurrentVersion = await pool.query(
      `SELECT id, job_id, status, blocklist_version
       FROM blocklist_reports
       WHERE blocklist_version = $1
         AND report_scope = $2
         AND ($3::BIGINT IS NULL AND notice_id IS NULL OR notice_id = $3)
       ORDER BY id DESC
       LIMIT 1`,
      [currentVersion, reportScope, scopedNoticeId]
    );

    if (reportForCurrentVersion.rows.length > 0) {
      const existingReport = reportForCurrentVersion.rows[0];
      if (existingReport.status === 'completed') {
        req.session.nslookupReportJobId = existingReport.job_id;
        return redirectWithFlash(
          req,
          res,
          'info',
          `Ja existe relatorio concluido (${scopeLabel}) para a versao ${currentVersion}. Gere um novo apenas apos mudanca de versao.`,
          '/reports/nslookup'
        );
      }

      if (existingReport.status === 'queued' || existingReport.status === 'running') {
        req.session.nslookupReportJobId = existingReport.job_id;
        return redirectWithFlash(
          req,
          res,
          'info',
          `Ja existe relatorio em execucao (${scopeLabel}) para a versao ${currentVersion}.`,
          '/reports/nslookup'
        );
      }
    }

    const existingJobId = req.session.nslookupReportJobId;
    if (existingJobId) {
      const existingJob = getJob(existingJobId);
      if (existingJob && (existingJob.status === 'queued' || existingJob.status === 'running')) {
        return redirectWithFlash(req, res, 'info', 'Ja existe um relatorio em execucao. Aguarde a conclusao.', '/reports/nslookup');
      }
    }

    let domainsResult;

    if (isNoticeReport) {
      domainsResult = await pool.query(
        `SELECT domain_name
         FROM domains
         WHERE is_active = true
           AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE domains.domain_name = w.domain_name OR (w.domain_name LIKE '*.%' AND (domains.domain_name = SUBSTRING(w.domain_name FROM 3) OR domains.domain_name LIKE '%.' || SUBSTRING(w.domain_name FROM 3))))
           AND notice_id = $1
         ORDER BY domain_name ASC`,
        [scopedNoticeId]
      );
    } else {
      domainsResult = await pool.query(
        `SELECT domain_name
         FROM domains
         WHERE is_active = true
           AND NOT EXISTS (SELECT 1 FROM whitelist w WHERE domains.domain_name = w.domain_name OR (w.domain_name LIKE '*.%' AND (domains.domain_name = SUBSTRING(w.domain_name FROM 3) OR domains.domain_name LIKE '%.' || SUBSTRING(w.domain_name FROM 3))))
         ORDER BY domain_name ASC`
      );
    }

    const domains = domainsResult.rows.map((row) => row.domain_name);

    if (domains.length === 0) {
      const emptyScopeLabel = isNoticeReport ? `do ${scopeLabel}` : 'ativos';
      return redirectWithFlash(req, res, 'info', `Nao ha dominios ${emptyScopeLabel} para gerar o relatorio.`, '/reports/nslookup');
    }

    const job = createNslookupJob(domains, req.session.user.username, {
      reportScope,
      noticeId: scopedNoticeId,
      noticeCode: noticeInfo ? noticeInfo.notice_code : null,
      scopeLabel,
      onStart: (jobState) => {
        pool
          .query(
            `UPDATE blocklist_reports
             SET status = 'running',
                 progress = $2,
                 processed = $3,
                 total = $4,
                 updated_at = now()
             WHERE job_id = $1`,
            [jobState.id, jobState.progress, jobState.processed, jobState.total]
          )
          .catch((err) => console.error('Erro ao atualizar status running do relatório:', err));
      },
      onProgress: (jobState) => {
        pool
          .query(
            `UPDATE blocklist_reports
             SET progress = $2,
                 processed = $3,
                 total = $4,
                 updated_at = now()
             WHERE job_id = $1`,
            [jobState.id, jobState.progress, jobState.processed, jobState.total]
          )
          .catch((err) => console.error('Erro ao atualizar progresso do relatório:', err));
      },
      onComplete: (jobState) => {
        pool
          .query(
            `UPDATE blocklist_reports
             SET status = 'completed',
                 progress = 100,
                 processed = $3,
                 total = $4,
                 report_file_name = $2,
                 updated_at = now()
             WHERE job_id = $1`,
            [jobState.id, jobState.reportFileName, jobState.processed, jobState.total]
          )
          .catch((err) => console.error('Erro ao finalizar relatório:', err));
      },
      onError: (jobState) => {
        pool
          .query(
            `UPDATE blocklist_reports
             SET status = 'failed',
                 error = $2,
                 updated_at = now()
             WHERE job_id = $1`,
            [jobState.id, jobState.error || 'Falha ao gerar relatório.']
          )
          .catch((err) => console.error('Erro ao marcar falha do relatório:', err));
      },
    });

    await pool.query(
      `INSERT INTO blocklist_reports (
          job_id,
          blocklist_version,
          report_scope,
          notice_id,
          status,
          progress,
          total,
          processed,
          requested_by
        )
       VALUES ($1, $2, $3, $4, 'queued', 0, $5, 0, $6)`,
      [job.id, currentVersion, reportScope, scopedNoticeId, job.total, req.session.user.id]
    );

    req.session.nslookupReportJobId = job.id;

    await logAudit(pool, {
      req,
      action: 'reports.nslookup_start',
      details: {
        jobId: job.id,
        reportScope,
        noticeId: scopedNoticeId,
        noticeCode: noticeInfo ? noticeInfo.notice_code : null,
        currentVersion,
        totalDomains: domains.length,
      },
    });

    return redirectWithFlash(
      req,
      res,
      'success',
      `Relatorio ${scopeLabel.toLowerCase()} iniciado em background. Acompanhe o progresso abaixo.`,
      '/reports/nslookup'
    );
  } catch (error) {
    console.error('Erro ao iniciar relatorio nslookup:', error);
    return redirectWithFlash(req, res, 'error', 'Erro ao iniciar relatorio de verificacao.', '/reports/nslookup');
  }
});

router.get('/reports/nslookup/status', ensureAuthenticated, (req, res) => {
  const jobId = req.query.jobId || req.session.nslookupReportJobId;

  if (!jobId) {
    return res.json({ status: 'idle', progress: 0 });
  }

  const job = getJob(jobId);
  if (!job) {
    pool
      .query(
        `SELECT br.job_id,
                br.status,
                br.progress,
                br.total,
                br.processed,
                br.error,
                br.report_file_name,
                br.report_scope,
                br.notice_id,
                COALESCE(NULLIF(TRIM(n.notice_code), ''), CONCAT('Oficio #', n.id::text)) AS notice_code
         FROM blocklist_reports br
         LEFT JOIN notices n ON n.id = br.notice_id
         WHERE job_id = $1
         LIMIT 1`,
        [jobId]
      )
      .then((result) => {
        if (result.rows.length === 0) {
          return res.json({ status: 'idle', progress: 0 });
        }

        const row = result.rows[0];
        return res.json({
          id: row.job_id,
          status: row.status,
          progress: row.progress,
          total: row.total,
          processed: row.processed,
          error: row.error,
          reportFileName: row.report_file_name,
          reportScope: row.report_scope || 'general',
          noticeId: row.notice_id,
          noticeCode: row.notice_code,
          scopeLabel: row.report_scope === 'notice'
            ? `Oficio ${row.notice_code || row.notice_id || ''}`.trim()
            : 'Geral',
        });
      })
      .catch((error) => {
        console.error('Erro ao consultar status do relatório no banco:', error);
        return res.json({ status: 'idle', progress: 0 });
      });
    return;
  }

  return res.json(getPublicJobData(job));
});

router.get('/reports/nslookup/download', ensureAuthenticated, (req, res) => {
  const jobId = req.query.jobId || req.session.nslookupReportJobId;

  if (!jobId) {
    return res.status(404).send('Relatorio nao encontrado.');
  }

  const job = getJob(jobId);

  // Fast path: current in-memory job completed.
  if (job && job.status === 'completed' && job.reportPath && fs.existsSync(job.reportPath)) {
    return res.download(job.reportPath, job.reportFileName || 'dns-report.pdf');
  }

  // Fallback: resolve from persisted report metadata (works after app restart).
  return pool
    .query(
      `SELECT status, report_file_name
       FROM blocklist_reports
       WHERE job_id = $1
       LIMIT 1`,
      [jobId]
    )
    .then((result) => {
      if (result.rows.length === 0) {
        return res.status(404).send('Relatorio nao encontrado.');
      }

      const row = result.rows[0];
      if (row.status !== 'completed' || !row.report_file_name) {
        return res.status(400).send('Relatorio ainda nao esta pronto para download.');
      }

      const reportPath = path.join(reportsDir, row.report_file_name);
      if (!fs.existsSync(reportPath)) {
        return res.status(404).send('Arquivo do relatorio nao encontrado.');
      }

      return res.download(reportPath, row.report_file_name);
    })
    .catch((error) => {
      console.error('Erro ao baixar relatorio persistido:', error);
      return res.status(500).send('Erro ao baixar relatorio.');
    });
});

router.post('/domains/execute-block', ensureAuthenticated, async (req, res) => {
  setFlash(req, 'info', 'Os domínios agora são bloqueados automaticamente no cadastro.');
  return res.redirect('/dashboard');
});

router.post('/domains/delete/by-domain', ensureAuthenticated, async (req, res) => {
  const domainInput = req.body.domainName || '';
  const normalizedDomain = normalizeDomain(domainInput);

  if (!normalizedDomain || !isValidDomain(normalizedDomain)) {
    const errMsg = 'Informe o nome do domínio para exclusão.';
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.status(400).json({ error: errMsg });
    }
    setFlash(req, 'error', errMsg);
    return res.redirect('/dashboard');
  }

  try {
    const client = await pool.connect();

    let result;

    try {
      await client.query('BEGIN');

      result = await client.query(
        `UPDATE domains
         SET is_active = false,
             updated_at = now()
         WHERE domain_name = $1
           AND is_active = true`,
        [normalizedDomain]
      );

      if (result.rowCount > 0) {
        await createNextBlocklistVersion(client, req.session.user.id, 'delete-by-domain');
      }

      await client.query('COMMIT');
    } catch (transactionError) {
      await client.query('ROLLBACK');
      throw transactionError;
    } finally {
      client.release();
    }

    if (result.rowCount === 0) {
      const infoMsg = `Nenhum domínio ativo encontrado com o nome ${normalizedDomain}.`;
      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.json({ success: true, message: infoMsg });
      }
      setFlash(req, 'info', infoMsg);
      return res.redirect('/dashboard');
    }

    await logAudit(pool, {
      req,
      action: 'domains.delete_by_domain',
      details: {
        domainName: normalizedDomain,
        affectedRows: result.rowCount,
      },
    });

    const successMsg = `Domínio ${normalizedDomain} excluído com sucesso.`;
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.json({ success: true, message: successMsg });
    }

    setFlash(req, 'success', successMsg);
    return res.redirect('/dashboard');
  } catch (error) {
    console.error('Erro ao excluir domínio por nome:', error);
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.status(500).json({ error: 'Erro ao excluir domínio por nome.' });
    }
    setFlash(req, 'error', 'Erro ao excluir domínio por nome.');
    return res.redirect('/dashboard');
  }
});

router.post('/domains/delete/by-notice', ensureAuthenticated, async (req, res) => {
  const noticeCode = (req.body.noticeCode || '').trim();

  if (!noticeCode) {
    const errMsg = 'Informe o número do ofício para exclusão.';
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.status(400).json({ error: errMsg });
    }
    setFlash(req, 'error', errMsg);
    return res.redirect('/dashboard');
  }

  try {
    const client = await pool.connect();

    let result;

    try {
      await client.query('BEGIN');

      result = await client.query(
        `UPDATE domains d
         SET is_active = false,
             updated_at = now()
         FROM notices n
         WHERE d.notice_id = n.id
           AND d.is_active = true
           AND lower(n.notice_code) = lower($1)`,
        [noticeCode]
      );

      if (result.rowCount > 0) {
        await createNextBlocklistVersion(client, req.session.user.id, 'delete-by-notice');
      }

      await client.query('COMMIT');
    } catch (transactionError) {
      await client.query('ROLLBACK');
      throw transactionError;
    } finally {
      client.release();
    }

    if (result.rowCount === 0) {
      const infoMsg = `Nenhum domínio ativo encontrado para o ofício ${noticeCode}.`;
      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.json({ success: true, message: infoMsg });
      }
      setFlash(req, 'info', infoMsg);
      return res.redirect('/dashboard');
    }

    await logAudit(pool, {
      req,
      action: 'domains.delete_by_notice',
      details: {
        noticeCode,
        affectedRows: result.rowCount,
      },
    });

    const successMsg = `Exclusão concluída. ${result.rowCount} domínio(s) removido(s) do ofício ${noticeCode}.`;
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.json({ success: true, message: successMsg });
    }

    setFlash(req, 'success', successMsg);
    return res.redirect('/dashboard');
  } catch (error) {
    console.error('Erro ao excluir domínios por ofício:', error);
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.status(500).json({ error: 'Erro ao excluir domínios por ofício.' });
    }
    setFlash(req, 'error', 'Erro ao excluir domínios por ofício.');
    return res.redirect('/dashboard');
  }
});

router.post('/domains/delete/all', ensureAuthenticated, async (req, res) => {
  try {
    const client = await pool.connect();

    let result;

    try {
      await client.query('BEGIN');

      result = await client.query(
        `UPDATE domains
         SET is_active = false,
             updated_at = now()
         WHERE is_active = true`
      );

      if (result.rowCount > 0) {
        await createNextBlocklistVersion(client, req.session.user.id, 'delete-all');
      }

      await client.query('COMMIT');
    } catch (transactionError) {
      await client.query('ROLLBACK');
      throw transactionError;
    } finally {
      client.release();
    }

    if (result.rowCount === 0) {
      const infoMsg = 'Nenhum domínio ativo para excluir.';
      if (req.headers.accept && req.headers.accept.includes('application/json')) {
        return res.json({ success: true, message: infoMsg });
      }
      setFlash(req, 'info', infoMsg);
      return res.redirect('/dashboard');
    }

    await logAudit(pool, {
      req,
      action: 'domains.delete_all',
      details: {
        affectedRows: result.rowCount,
      },
    });

    const successMsg = `Exclusão concluída. ${result.rowCount} domínio(s) removido(s) da blocklist.`;
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.json({ success: true, message: successMsg });
    }

    setFlash(req, 'success', successMsg);
    return res.redirect('/dashboard');
  } catch (error) {
    console.error('Erro ao excluir todos os domínios:', error);
    if (req.headers.accept && req.headers.accept.includes('application/json')) {
      return res.status(500).json({ error: 'Erro ao excluir todos os domínios.' });
    }
    setFlash(req, 'error', 'Erro ao excluir todos os domínios.');
    return res.redirect('/dashboard');
  }
});

// Listagem de ofícios cadastrados com paginação, busca e download
router.get('/notices', ensurePermission('notices'), async (req, res) => {
  const search = (req.query.search || '').trim();
  let where = '1=1';
  let params = [];
  if (search) {
    where += ' AND (n.notice_code ILIKE $1 OR n.process_number ILIKE $1 OR n.requesting_organ ILIKE $1)';
    params.push(`%${search}%`);
  }
  const [dataResult, statsResult] = await Promise.all([
    pool.query(
      `SELECT n.id, n.notice_code, n.process_number, n.requesting_organ, n.original_file_name, n.created_at, n.uploaded_by, n.id as notice_id,
              n.status, n.informed_at, n.informed_by, n.notice_type, n.block_start_date, n.block_end_date,
              n.auto_blocked_at, n.auto_unblocked_at,
              (SELECT username FROM users WHERE id = n.uploaded_by) as username,
              (SELECT username FROM users WHERE id = n.informed_by) as informer_username,
              COALESCE((SELECT COUNT(*) FROM domains d WHERE d.notice_id = n.id), 0) as total_domains,
              COALESCE((SELECT COUNT(*) FROM ips i WHERE i.notice_id = n.id), 0) as total_ips,
              COALESCE(
                (SELECT json_agg(json_build_object('id', nf.id, 'original_file_name', nf.original_file_name))
                 FROM notice_files nf WHERE nf.notice_id = n.id),
                '[]'::json
              ) as files
       FROM notices n
       WHERE ${where}
       ORDER BY n.created_at DESC`,
      params
    ),
    pool.query(
      `SELECT 
        COUNT(*) as total,
        COUNT(*) FILTER (WHERE status = 'scheduled') as scheduled,
        COUNT(*) FILTER (WHERE status = 'blocked') as blocked,
        COUNT(*) FILTER (WHERE status = 'unblocked') as unblocked,
        COUNT(*) FILTER (WHERE status = 'informed') as informed
       FROM notices`
    )
  ]);

  const stats = statsResult.rows[0];
  const flash = req.session.flash || null;
  if (req.session.flash) delete req.session.flash;
  
  return res.render('notices-list', {
    title: 'Ofícios cadastrados',
    user: req.session.user,
    notices: dataResult.rows,
    search,
    flash,
    totals: {
      total: Number(stats.total || 0),
      scheduled: Number(stats.scheduled || 0),
      blocked: Number(stats.blocked || 0),
      unblocked: Number(stats.unblocked || 0),
      informed: Number(stats.informed || 0)
    }
  });
});

// Verifica se domínios já existem no banco (usado pelo modal de adição rápida)
router.post('/domains/check-exists', ensureAuthenticated, async (req, res) => {
  try {
    const { domains } = req.body;
    if (!Array.isArray(domains) || domains.length === 0) {
      return res.json({ registered: [] });
    }
    
    // Filtra duplicatas e limita para evitar abusos
    const uniqueDomains = [...new Set(domains)].slice(0, 500);
    
    const result = await pool.query(
      'SELECT domain_name FROM domains WHERE domain_name = ANY($1)',
      [uniqueDomains]
    );
    
    const registered = result.rows.map(r => r.domain_name);
    return res.json({ registered });
  } catch (error) {
    console.error('Erro ao verificar domínios:', error);
    return res.status(500).json({ error: 'Erro interno' });
  }
});

const memoryUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: MAX_MEMORY_UPLOAD_SIZE_MB * 1024 * 1024 } // Limite configurável para PDFs em memória
});

const NON_DOMAIN_EXTENSIONS = new Set([
  'pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'rtf',
  'txt', 'csv', 'json', 'xml', 'yaml', 'yml', 'ini', 'log', 'md',
  'png', 'jpg', 'jpeg', 'gif', 'bmp', 'svg', 'webp', 'ico', 'tif', 'tiff',
  'zip', 'rar', '7z', 'tar', 'gz', 'bz2',
  'mp3', 'mp4', 'avi', 'mov', 'mkv', 'wav',
  'exe', 'dll', 'bin', 'sh', 'bat', 'msi', 'apk',
  'js', 'mjs', 'cjs', 'ts', 'css', 'scss', 'html', 'htm', 'php', 'asp', 'aspx', 'jsp', 'py', 'java', 'sql',
]);

const INSTITUTIONAL_DOMAIN_NOISE = [
  'policiacivil.pe.gov.br',
  'anatel.gov.br',
  'google.com',
  'adobe.com',
  'gov.br',
  'jus.br',
  'mp.br',
  'w3.org',
  'schemas.openxmlformats.org',
  'schemas.microsoft.com',
  'purl.org',
];

function sanitizeExtractedText(rawText, { isExcel = false } = {}) {
  let text = String(rawText || '').replace(/\r\n/g, '\n');

  if (!isExcel) {
    // Corrige apenas quebras de linha no meio de domínios (ex: "site.\ncom", "site\n.com", "meu-\nsite.com")
    // sem colar domínios que estão em linhas separadas.
    text = text
      .replace(/([a-z0-9-][.-])\n[ \t]*([a-z0-9])/g, '$1$2')
      .replace(/([a-z0-9])\n[ \t]*(\.[a-z]{2,})/gi, '$1$2');
  }

  return text;
}

function extractDomainsWithRegex(text) {
  // Remove endereços de e-mail para não capturar o domínio após o @ (nem subdomínios dele)
  const textWithoutEmails = String(text || '').replace(
    /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,24}/gi,
    ' '
  );
  // Consome URLs completas de uma vez (evitando capturar falsos domínios dentro do caminho da URL)
  const domainRegex =
    /(?:https?:\/\/[a-z0-9.-]+(?::\d+)?(?:\/[^\s"'<>()]*)?|\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}\b)/gi;
  return textWithoutEmails.match(domainRegex) || [];
}

function normalizeAndFilterExtractedDomains(rawDomains, { usedAI = false } = {}) {
  const normalizedSet = new Set();

  for (const raw of rawDomains || []) {
    if (!raw || typeof raw !== 'string') continue;
    let domain = raw
      .trim()
      .toLowerCase()
      .replace(/^h[tx]{2}ps?:\/\//i, '')
      .split(/[/?#]/)[0]
      .replace(/:\d+$/, '')
      .replace(/^\.+|\.+$/g, '');

    if (!domain || domain.includes('@')) continue;
    normalizedSet.add(domain);
  }

  return Array.from(normalizedSet).filter((d) => {
    const parts = d.split('.');
    const tld = parts[parts.length - 1];

    if (!usedAI && NON_DOMAIN_EXTENSIONS.has(tld)) {
      return false;
    }

    const isBlacklisted = INSTITUTIONAL_DOMAIN_NOISE.some(
      (noise) => d === noise || d.endsWith(`.${noise}`)
    );

    return !isBlacklisted && isValidDomain(d);
  });
}

async function runDomainExtractionPipeline(rawText, { isExcel = false, pdfBuffer = null } = {}) {
  const text = sanitizeExtractedText(rawText, { isExcel });

  let rawDomains = [];
  let usedAI = false;
  let aiModel = null;
  let aiMode = null;
  let aiWarning = null;
  let chunksProcessed = 0;

  if ((process.env.GEMINI_API_KEY || '').trim()) {
    try {
      const aiResult = await extractDomainsWithAI(text, { pdfBuffer });
      rawDomains = aiResult.domains || [];
      aiModel = aiResult.model || null;
      aiMode = aiResult.mode || null;
      chunksProcessed = aiResult.chunksProcessed || 1;
      usedAI = true;
      if (aiResult.truncated) {
        aiWarning =
          'Um ou mais trechos atingiram o limite máximo de saída (MAX_TOKENS). Confira se todos os domínios foram incluídos.';
      }
    } catch (aiErr) {
      aiWarning = aiErr.message || 'Falha na comunicação com a IA.';
      console.warn('IA falhou, usando Regex fallback:', aiWarning);
      rawDomains = extractDomainsWithRegex(text);
    }
  } else {
    aiWarning = 'GEMINI_API_KEY não configurada no servidor. Extração executada via Regex.';
    rawDomains = extractDomainsWithRegex(text);
  }

  const domains = normalizeAndFilterExtractedDomains(rawDomains, { usedAI });

  return {
    domains,
    extractionMethod: usedAI ? 'ai' : 'regex',
    aiModel,
    aiMode,
    chunksProcessed,
    aiWarning,
  };
}

// Rota para extrair domínios de um arquivo PDF
router.post('/api/domains/extract-pdf', ensureAuthenticated, memoryUpload.single('pdfFile'), async (req, res) => {
  req.setTimeout(10 * 60 * 1000);
  res.setTimeout(10 * 60 * 1000);

  if (!req.file) {
    return res.status(400).json({ error: 'Nenhum arquivo enviado.' });
  }

  try {
    const dataBuffer = req.file.buffer;
    const parser = new PDFParse({ data: dataBuffer });
    const data = await parser.getText();
    const rawText = data.text;
    await parser.destroy();

    const result = await runDomainExtractionPipeline(rawText, {
      isExcel: false,
      pdfBuffer: dataBuffer,
    });

    return res.json({
      success: true,
      count: result.domains.length,
      domains: result.domains,
      extractionMethod: result.extractionMethod,
      aiModel: result.aiModel,
      aiMode: result.aiMode,
      chunksProcessed: result.chunksProcessed,
      aiWarning: result.aiWarning,
    });
  } catch (error) {
    console.error('Erro ao processar PDF:', error);
    return res.status(500).json({ error: 'Falha ao ler o PDF. Certifique-se de que é um documento válido.' });
  }
});

router.post('/api/domains/extract-from-attachment', ensurePermission('dashboard'), async (req, res) => {
  req.setTimeout(10 * 60 * 1000);
  res.setTimeout(10 * 60 * 1000);

  try {
    const { fileId } = req.body;
    if (!fileId) return res.status(400).json({ error: 'ID do arquivo não informado.' });

    const fileRes = await pool.query('SELECT stored_file_name, original_file_name FROM notice_files WHERE id = $1', [fileId]);
    if (fileRes.rows.length === 0) return res.status(404).json({ error: 'Arquivo não encontrado.' });

    const filePath = path.join(uploadsDir, fileRes.rows[0].stored_file_name);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'Arquivo físico não encontrado no servidor.' });

    let rawText = '';
    let pdfBuffer = null;
    const isExcel =
      fileRes.rows[0].original_file_name.toLowerCase().endsWith('.xlsx') ||
      fileRes.rows[0].original_file_name.toLowerCase().endsWith('.xls');

    if (isExcel) {
      const workbook = XLSX.readFile(filePath);
      // Extrai texto de todas as planilhas
      workbook.SheetNames.forEach((sheetName) => {
        const worksheet = workbook.Sheets[sheetName];
        rawText += XLSX.utils.sheet_to_txt(worksheet) + '\n';
      });
    } else {
      pdfBuffer = fs.readFileSync(filePath);
      const parser = new PDFParse({ data: pdfBuffer });
      const data = await parser.getText();
      rawText = data.text;
      await parser.destroy();
    }

    const result = await runDomainExtractionPipeline(rawText, { isExcel, pdfBuffer });

    return res.json({
      success: true,
      count: result.domains.length,
      domains: result.domains,
      extractionMethod: result.extractionMethod,
      aiModel: result.aiModel,
      aiMode: result.aiMode,
      chunksProcessed: result.chunksProcessed,
      aiWarning: result.aiWarning,
    });
  } catch (error) {
    console.error('ERRO CRÍTICO NO PROCESSO DE EXTRAÇÃO:', error);
    return res.status(500).json({
      error: 'Falha ao processar o arquivo.',
      details: error.message,
    });
  }
});

// --- Whitelist Endpoints ---

router.get('/api/whitelist', ensurePermission('dashboard'), async (req, res) => {
  const search = (req.query.search || '').trim();
  const page = Math.max(1, parseInt(req.query.page) || 1);
  const limit = Math.max(1, parseInt(req.query.limit) || 10);
  const offset = (page - 1) * limit;

  try {
    let where = '1=1';
    let params = [];
    if (search) {
      where += ' AND w.domain_name ILIKE $1';
      params.push(`%${search}%`);
    }

    const [dataResult, countResult] = await Promise.all([
      pool.query(
        `SELECT w.id, w.domain_name, w.created_at, u.full_name as created_by_name
         FROM whitelist w
         LEFT JOIN users u ON w.created_by = u.id
         WHERE ${where}
         ORDER BY w.id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
      pool.query(`SELECT COUNT(*) FROM whitelist w WHERE ${where}`, params)
    ]);

    res.json({
      domains: dataResult.rows,
      total: parseInt(countResult.rows[0].count),
      page,
      limit
    });
  } catch (error) {
    console.error('Erro na API de whitelist:', error);
    res.status(500).json({ error: 'Erro ao buscar whitelist' });
  }
});

router.post('/api/whitelist', ensurePermission('whitelist.manage'), async (req, res) => {
  const domainInput = (req.body.domainName || '').trim();
  const userId = req.session.user.id;

  let testDomain = domainInput.toLowerCase();
  if (testDomain.startsWith('*.')) {
    testDomain = testDomain.slice(2);
  }

  if (!domainInput || !isValidDomain(testDomain)) {
    return res.status(400).json({ error: 'Informe um domínio válido (ex: google.com ou *.gov.br).' });
  }

  const domain = normalizeDomain(domainInput);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // Verifica se já está na whitelist
    const existing = await client.query('SELECT id FROM whitelist WHERE domain_name = $1', [domain]);
    if (existing.rows.length > 0) {
      await client.query('ROLLBACK');
      return res.status(400).json({ error: 'Domínio já cadastrado na whitelist.' });
    }

    // Insere na whitelist
    await client.query(
      'INSERT INTO whitelist (domain_name, created_by) VALUES ($1, $2)',
      [domain, userId]
    );

    // Cria nova versão da blocklist para alertar DNS
    await createNextBlocklistVersion(client, userId, 'add-to-whitelist');

    await client.query('COMMIT');

    await logAudit(pool, {
      req,
      action: 'whitelist.add',
      details: { domainName: domain }
    });

    return res.json({ success: true, message: `Domínio ${domain} adicionado à whitelist com sucesso.` });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao adicionar à whitelist:', error);
    return res.status(500).json({ error: 'Erro ao adicionar domínio à whitelist.' });
  } finally {
    client.release();
  }
});

router.post('/api/whitelist/delete', ensurePermission('whitelist.manage'), async (req, res) => {
  const domainInput = (req.body.domainName || '').trim();
  const userId = req.session.user.id;

  if (!domainInput) {
    return res.status(400).json({ error: 'Informe o domínio a ser removido.' });
  }

  const domain = normalizeDomain(domainInput);
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const result = await client.query(
      'DELETE FROM whitelist WHERE domain_name = $1',
      [domain]
    );

    if (result.rowCount === 0) {
      await client.query('ROLLBACK');
      return res.status(404).json({ error: 'Domínio não encontrado na whitelist.' });
    }

    // Cria nova versão da blocklist para alertar DNS
    await createNextBlocklistVersion(client, userId, 'remove-from-whitelist');

    await client.query('COMMIT');

    await logAudit(pool, {
      req,
      action: 'whitelist.delete',
      details: { domainName: domain }
    });

    return res.json({ success: true, message: `Domínio ${domain} removido da whitelist com sucesso.` });
  } catch (error) {
    await client.query('ROLLBACK');
    console.error('Erro ao remover da whitelist:', error);
    return res.status(500).json({ error: 'Erro ao remover domínio da whitelist.' });
  } finally {
    client.release();
  }
});

module.exports = router;
