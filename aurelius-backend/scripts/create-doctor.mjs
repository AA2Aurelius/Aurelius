// Creates a doctor account, or resets an existing doctor's password. There
// is deliberately no public sign-up or password-reset route.
//
//   npm run create-doctor -- --invite --name "Dr. Jane Smith" --email jane@clinic.com --practice "Smith Orthopedics" [--remote]
//   npm run create-doctor -- --name "Dr. Jane Smith" --email jane@clinic.com [--remote]
//   npm run create-doctor -- --reset --email jane@clinic.com [--remote]
//   npm run create-doctor -- --email old@clinic.com --new-email new@clinic.com [--remote]
//   npm run create-doctor -- --name "Pat Lee" --email pat@clinic.com --practice "Smith Orthopedics" --role staff [--remote]
//   npm run create-doctor -- --reset-2fa --email jane@clinic.com [--remote]
//
// --invite (recommended) asks for no password: the person gets an email
// within about 15 minutes with a link (valid 7 days) to choose their own
// password, so nobody else ever handles it. The live site's 15-minute job
// sends it; locally, nothing sends it.
//
// --practice puts the new account in that practice (created if there's no
// practice by that name yet); everyone in a practice sees its invites.
// --role staff makes a staff account, which sends invites on a doctor's
// behalf; the default is doctor. Doctors can also add people themselves,
// from Team in the doctor portal.
//
// --reset-2fa turns off two-step sign-in for an account whose phone and
// recovery codes are both lost, and signs it out everywhere; they set it up
// again at their next sign-in (if their practice requires it).
//
// Prompts for the password (not echoed), hashes it the same way the Worker
// does (PBKDF2-SHA256, 100,000 iterations), and writes it with
// `wrangler d1 execute` -- to the local database by default, or the
// deployed one with --remote.
//
// --reset keeps the account (and so its link to every prescription and
// audit record) and only replaces the password. It also signs the doctor out
// of every open session and clears the failed-sign-in lockout for the email.
//
// --new-email keeps the account and password and changes the email, which is
// both the sign-in name and where the doctor's reminder emails go. The
// doctor is signed out and signs back in with the new email.
import { spawnSync } from 'node:child_process';
import { pbkdf2Sync, randomBytes, randomUUID } from 'node:crypto';
import { unlinkSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';

const ITERATIONS = 100_000;

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i === -1 ? undefined : process.argv[i + 1];
}

// One readline for every prompt, echoing only the prompt text itself.
// Lines are queued so input typed (or piped) ahead of a prompt isn't lost.
const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
let currentPrompt = '';
rl._writeToOutput = (s) => { if (s.includes(currentPrompt)) rl.output.write(s); };
const lines = [];
const waiting = [];
rl.on('line', (line) => (waiting.length ? waiting.shift()(line) : lines.push(line)));
rl.on('close', () => { while (waiting.length) waiting.shift()(''); });

function promptHidden(question) {
  currentPrompt = question;
  process.stdout.write(question);
  return new Promise((resolve) => {
    const done = (answer) => { process.stdout.write('\n'); resolve(answer); };
    lines.length ? done(lines.shift()) : waiting.push(done);
  });
}

const b64url = (buf) => buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const sqlString = (s) => `'${String(s).replace(/'/g, "''")}'`;

const name = arg('name');
const email = arg('email')?.trim().toLowerCase();
const reset = process.argv.includes('--reset');
const reset2fa = process.argv.includes('--reset-2fa');
const invite = process.argv.includes('--invite');
const practiceName = arg('practice')?.trim();
const role = arg('role') ?? 'doctor';
if (role !== 'doctor' && role !== 'staff') {
  console.error('--role must be doctor or staff.');
  process.exit(1);
}
const newEmail = arg('new-email')?.trim().toLowerCase();
const target = process.argv.includes('--remote') ? '--remote' : '--local';
const isEmail = (e) => !!e && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(e);
if ((!reset && !reset2fa && !newEmail && !name) || !isEmail(email) || (newEmail !== undefined && !isEmail(newEmail))) {
  console.error('Usage: npm run create-doctor -- --invite --name "Dr. Jane Smith" --email jane@clinic.com --practice "Smith Orthopedics" [--remote]');
  console.error('   or: npm run create-doctor -- --name "Dr. Jane Smith" --email jane@clinic.com [--remote]');
  console.error('   or: npm run create-doctor -- --reset --email jane@clinic.com [--remote]');
  console.error('   or: npm run create-doctor -- --email old@clinic.com --new-email new@clinic.com [--remote]');
  process.exit(1);
}

function run(sql) {
  const file = '.create-doctor.sql';
  writeFileSync(file, sql, { mode: 0o600 });
  try {
    const r = spawnSync('npx', ['wrangler', 'd1', 'execute', 'aurelius-db', target, `--file=${file}`], { stdio: 'inherit' });
    if (r.status !== 0) process.exit(r.status ?? 1);
  } finally {
    unlinkSync(file);
  }
}

function findDoctor(address) {
  return queryOne(`SELECT name FROM doctors WHERE email = ${sqlString(address)}`);
}

function queryOne(sql) {
  const r = spawnSync('npx', ['wrangler', 'd1', 'execute', 'aurelius-db', target, '--json',
    `--command=${sql}`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'inherit'] });
  if (r.status !== 0) process.exit(r.status ?? 1);
  try {
    return JSON.parse(r.stdout.slice(r.stdout.indexOf('['))).flatMap((x) => x.results ?? [])[0] ?? null;
  } catch {
    console.error(`Unexpected output from wrangler:\n${r.stdout}`);
    process.exit(1);
  }
}

const where = target === '--remote' ? '' : ' in the local database (add --remote for the live one)';

if (reset2fa) {
  const doc = findDoctor(email);
  if (!doc) {
    console.error(`No account with the email ${email}${where}.`);
    process.exit(1);
  }
  rl.close();
  const now = new Date().toISOString();
  run(
    `UPDATE doctors SET totp_secret_enc = NULL, totp_pending_enc = NULL, totp_enabled_at = NULL, totp_last_step = NULL, recovery_codes = NULL WHERE email = ${sqlString(email)};\n` +
    `UPDATE doctor_sessions SET revoked_at = ${sqlString(now)} WHERE revoked_at IS NULL AND doctor_id = (SELECT id FROM doctors WHERE email = ${sqlString(email)});\n`
  );
  console.log(`Two-step sign-in is off for ${doc.name} <${email}>, and they were signed out everywhere.`);
  process.exit(0);
}

if (invite) {
  if (reset || reset2fa || newEmail || !name) {
    console.error('--invite needs --name and --email (and usually --practice), and no other option.');
    process.exit(1);
  }
  rl.close();
  if (findDoctor(email)) {
    console.error(`Someone already has an account with ${email}${where}.`);
    process.exit(1);
  }
  if (queryOne(`SELECT id FROM invite_requests WHERE email = ${sqlString(email)} AND sent_at IS NULL`)) {
    console.error(`An invitation to ${email} is already waiting to be sent${where}.`);
    process.exit(1);
  }
  const practice = practiceName || `${name}'s practice`;
  const now = new Date().toISOString();
  run(
    `INSERT INTO practices (id, name, created_at) SELECT ${sqlString(randomUUID())}, ${sqlString(practice)}, ${sqlString(now)} ` +
    `WHERE NOT EXISTS (SELECT 1 FROM practices WHERE name = ${sqlString(practice)} COLLATE NOCASE);\n` +
    `INSERT INTO invite_requests (id, practice_id, name, email, role, created_at) VALUES (` +
    `${sqlString(randomUUID())}, (SELECT id FROM practices WHERE name = ${sqlString(practice)} COLLATE NOCASE ORDER BY created_at LIMIT 1), ` +
    `${sqlString(name)}, ${sqlString(email)}, ${sqlString(role)}, ${sqlString(now)});\n`
  );
  // Wrangler asks for confirmation on the live database; answering no
  // writes nothing but still exits normally, so check it was saved.
  if (!queryOne(`SELECT id FROM invite_requests WHERE email = ${sqlString(email)} AND sent_at IS NULL`)) {
    console.error('Nothing was saved, so no invitation will be sent. Run the command again and answer y to send it.');
    process.exit(1);
  }
  console.log(
    `Invitation queued for ${name} <${email}> (${role}, ${practice}).\n` +
    (target === '--remote'
      ? 'Within about 15 minutes they get an email with a link to choose their own password (valid 7 days).'
      : 'This is the local database: nothing sends it. Add --remote for the live site.')
  );
  process.exit(0);
}

if (reset || newEmail) {
  // Fail before asking for anything if there's no such account.
  const doc = findDoctor(email);
  if (!doc) {
    console.error(`No doctor account with the email ${email}${where}.`);
    process.exit(1);
  }
  if (newEmail) {
    if (newEmail === email) {
      console.error('The new email is the same as the current one.');
      process.exit(1);
    }
    if (findDoctor(newEmail)) {
      console.error(`Another doctor account already uses ${newEmail}${where}.`);
      process.exit(1);
    }
    rl.close();
    const now = new Date().toISOString();
    run(
      `UPDATE doctor_sessions SET revoked_at = ${sqlString(now)} WHERE revoked_at IS NULL ` +
      `AND doctor_id = (SELECT id FROM doctors WHERE email = ${sqlString(email)});\n` +
      `UPDATE doctors SET email = ${sqlString(newEmail)} WHERE email = ${sqlString(email)};\n` +
      `DELETE FROM rate_limits WHERE key IN (${sqlString(`login:email:${email}`)}, ${sqlString(`login:email:${newEmail}`)});\n`
    );
    console.log(`${doc.name}'s email is now ${newEmail}. Sign in with it (same password); reminder emails go there too.`);
    process.exit(0);
  }
  console.log(`Resetting the password for ${doc.name} <${email}>.`);
}

const password = await promptHidden(`${reset ? 'New password' : 'Password'} (min 12 characters): `);
if (password.length < 12) {
  console.error('Password must be at least 12 characters.');
  process.exit(1);
}
if ((await promptHidden('Confirm password: ')) !== password) {
  console.error('Passwords do not match.');
  process.exit(1);
}
rl.close();

const salt = randomBytes(16);
const hash = pbkdf2Sync(password, salt, ITERATIONS, 32, 'sha256');
const passwordHash = `pbkdf2-sha256$${ITERATIONS}$${b64url(salt)}$${b64url(hash)}`;

const now = new Date().toISOString();
const sql = reset
  ? `UPDATE doctors SET password_hash = ${sqlString(passwordHash)} WHERE email = ${sqlString(email)};\n` +
    // Sign out everywhere: anyone holding an old session loses it now.
    `UPDATE doctor_sessions SET revoked_at = ${sqlString(now)} WHERE revoked_at IS NULL ` +
    `AND doctor_id = (SELECT id FROM doctors WHERE email = ${sqlString(email)});\n` +
    `DELETE FROM rate_limits WHERE key = ${sqlString(`login:email:${email}`)};\n`
  : (practiceName
      ? `INSERT INTO practices (id, name, created_at) SELECT ${sqlString(randomUUID())}, ${sqlString(practiceName)}, ${sqlString(now)} ` +
        `WHERE NOT EXISTS (SELECT 1 FROM practices WHERE name = ${sqlString(practiceName)} COLLATE NOCASE);\n`
      : '') +
    `INSERT INTO doctors (id, name, email, password_hash, created_at, role, practice_id) VALUES (` +
    `${sqlString(randomUUID())}, ${sqlString(name)}, ${sqlString(email)}, ${sqlString(passwordHash)}, ${sqlString(now)}, ${sqlString(role)}, ` +
    (practiceName ? `(SELECT id FROM practices WHERE name = ${sqlString(practiceName)} COLLATE NOCASE ORDER BY created_at LIMIT 1)` : 'NULL') + `);\n`;

run(sql);
console.log(reset ? `Password reset for ${email}. Any signed-in sessions were ended.` : `Created ${role === 'staff' ? 'staff account' : 'doctor'} ${email}${practiceName ? ` in ${practiceName}` : ''}.`);
