const nodemailer = require('nodemailer');
const crypto = require('crypto');

// SMTP_PASS is stored encrypted at rest (AES-256-GCM) using a key from
// ASSIST_ENCRYPTION_KEY (32 raw bytes, base64-encoded in .env). Every other
// setting stays plaintext - only this one is a real credential.
const ENC_PREFIX = 'enc:v1:'; // marks a value as encrypted-by-us, vs legacy plaintext from before this existed
let encryptionKey = null;
function getEncryptionKey() {
  if (encryptionKey) return encryptionKey;
  const raw = process.env.ASSIST_ENCRYPTION_KEY;
  if (!raw) throw new Error('ASSIST_ENCRYPTION_KEY is not set in .env - required to store the SMTP password securely');
  const key = Buffer.from(raw, 'base64');
  if (key.length !== 32) throw new Error('ASSIST_ENCRYPTION_KEY must be 32 bytes, base64-encoded');
  encryptionKey = key;
  return key;
}

function encryptSecret(plaintext) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const authTag = cipher.getAuthTag();
  return ENC_PREFIX + Buffer.concat([iv, authTag, encrypted]).toString('base64');
}

function decryptSecret(stored) {
  if (!stored) return stored;
  if (!stored.startsWith(ENC_PREFIX)) return stored; // legacy plaintext value from before encryption existed
  const raw = Buffer.from(stored.slice(ENC_PREFIX.length), 'base64');
  const iv = raw.subarray(0, 12);
  const authTag = raw.subarray(12, 28);
  const encrypted = raw.subarray(28);
  const decipher = crypto.createDecipheriv('aes-256-gcm', getEncryptionKey(), iv);
  decipher.setAuthTag(authTag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

async function getSetting(pool, key) {
  const { rows } = await pool.query('SELECT value FROM settings WHERE key = $1', [key]);
  return rows[0]?.value ?? null;
}

async function setSetting(pool, key, value) {
  await pool.query(
    `INSERT INTO settings (key, value) VALUES ($1, $2)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`,
    [key, value]
  );
}

// SMTP_PASS specifically goes through this instead of setSetting directly,
// so it's always encrypted before it touches the database.
async function setEncryptedSetting(pool, key, plaintext) {
  await setSetting(pool, key, encryptSecret(plaintext));
}

async function getSmtpSettings(pool) {
  const { rows } = await pool.query(
    `SELECT key, value FROM settings WHERE key = ANY($1)`,
    [['SMTP_HOST', 'SMTP_PORT', 'SMTP_SECURE', 'SMTP_USER', 'SMTP_PASS', 'SMTP_FROM']]
  );
  const map = Object.fromEntries(rows.map((r) => [r.key, r.value]));
  return {
    host: map.SMTP_HOST || '',
    port: Number(map.SMTP_PORT) || 587,
    secure: map.SMTP_SECURE === 'true',
    user: map.SMTP_USER || '',
    pass: decryptSecret(map.SMTP_PASS) || '',
    from: map.SMTP_FROM || map.SMTP_USER || '',
  };
}

async function getTransport(pool) {
  const s = await getSmtpSettings(pool);
  if (!s.host || !s.user) throw new Error('SMTP is not configured yet - set it on the Settings page first');
  return nodemailer.createTransport({
    host: s.host,
    port: s.port,
    secure: s.secure,
    auth: { user: s.user, pass: s.pass },
  });
}

async function sendLoginCode(pool, email, code) {
  const s = await getSmtpSettings(pool);
  const transport = await getTransport(pool);
  await transport.sendMail({
    from: s.from,
    to: email,
    subject: 'Your Agent Assist login code',
    text: `Your login code is ${code}. It expires in 10 minutes.`,
  });
}

async function sendTestEmail(pool, to) {
  const s = await getSmtpSettings(pool);
  const transport = await getTransport(pool);
  await transport.sendMail({
    from: s.from,
    to,
    subject: 'Agent Assist - test email',
    text: 'This is a test email confirming your SMTP settings are working correctly.',
  });
}

module.exports = { getSetting, setSetting, setEncryptedSetting, decryptSecret, getSmtpSettings, sendLoginCode, sendTestEmail };
