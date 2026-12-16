function getVersionDatePrefix(date = new Date()) {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}${month}${day}`;
}

async function createNextBlocklistVersion(client, changedBy = null, reason = null) {
  const prefix = getVersionDatePrefix();

  const lastVersionResult = await client.query(
    `SELECT version
     FROM blocklist_versions
     ORDER BY id DESC
     LIMIT 1`
  );

  let increment = 0;

  if (lastVersionResult.rows.length > 0) {
    const lastVersion = String(lastVersionResult.rows[0].version || '');
    if (lastVersion.startsWith(prefix)) {
      const suffix = Number.parseInt(lastVersion.slice(8), 10);
      increment = Number.isNaN(suffix) ? 0 : suffix + 1;
    }
  }

  const nextVersion = `${prefix}${String(increment).padStart(2, '0')}`;

  await client.query(
    `INSERT INTO blocklist_versions (version, changed_by, reason)
     VALUES ($1, $2, $3)`,
    [nextVersion, changedBy, reason]
  );

  return nextVersion;
}

async function getOrCreateCurrentBlocklistVersion(pool) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    const existingVersion = await client.query(
      `SELECT version
       FROM blocklist_versions
       ORDER BY id DESC
       LIMIT 1`
    );

    if (existingVersion.rows.length > 0) {
      await client.query('COMMIT');
      return existingVersion.rows[0].version;
    }

    const createdVersion = await createNextBlocklistVersion(client, null, 'initial');
    await client.query('COMMIT');
    return createdVersion;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}

module.exports = {
  getVersionDatePrefix,
  createNextBlocklistVersion,
  getOrCreateCurrentBlocklistVersion,
};
