import { Hono } from 'hono';
import { GENESIS_HASH, logEvent, prepareEvent, withChainRetry } from '../audit';
import { checkCertificate, formatVerificationCode, getCertificateRow, issueCertificateIfComplete } from '../certificate';
import { certificatePdfResponse } from '../certificatePdf';
import { sendEmail } from '../email';
import { Env, clientIp, hoursFromNow, hoursUntil, isEmail, maskEmail, nowIso, randomToken, sha256Hex, uuid } from '../lib';
import { DUMMY_PASSWORD_HASH, verifyPassword } from '../password';
import { hitRateLimit, overLimit, peekRateLimit } from '../ratelimit';
import { createDoctorSession, revokeDoctorSession } from '../sessions';
import { AppEnv, Prescription, practiceScope, readJson, requireDoctor } from './common';
import { registerAccountRoutes, registerOfficeEmailRoute, registerSignInRoutes, startMfaChallenge } from './accounts';
import type { DoctorSession } from '../sessions';
import { registerEvergreenRoutes, registerPreviewRoutes } from './evergreen';

export const doctor = new Hono<AppEnv>();

const LOGIN_WINDOW_SECONDS = 15 * 60;
const LOGIN_MAX_FAILURES_PER_EMAIL = 5;
const LOGIN_MAX_FAILURES_PER_IP = 20;

// ---------------------------------------------------------------- sign in

// Registered before requireDoctor, so it's the only unauthenticated route.
doctor.post('/login', async (c) => {
  const body = await readJson(c);
  const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
  const password = typeof body.password === 'string' ? body.password : '';
  if (!email || !password) return c.json({ error: 'Email and password are required.' }, 400);

  const emailKey = `login:email:${email}`;
  const ipKey = `login:ip:${clientIp(c.req.raw) ?? 'unknown'}`;
  if (
    (await peekRateLimit(c.env, emailKey, LOGIN_WINDOW_SECONDS)) >= LOGIN_MAX_FAILURES_PER_EMAIL ||
    (await peekRateLimit(c.env, ipKey, LOGIN_WINDOW_SECONDS)) >= LOGIN_MAX_FAILURES_PER_IP
  ) {
    return c.json({ error: 'Too many failed sign-in attempts. Try again in 15 minutes.' }, 429);
  }

  const doc = await c.env.DB.prepare(`SELECT id, name, email, password_hash, disabled_at, totp_enabled_at FROM doctors WHERE email = ?`)
    .bind(email).first<{ id: string; name: string; email: string; password_hash: string; disabled_at: string | null; totp_enabled_at: string | null }>();
  // Always run the hash, so response time doesn't reveal whether the email exists.
  const passwordOk = await verifyPassword(password, doc?.password_hash ?? DUMMY_PASSWORD_HASH);

  if (!doc || !passwordOk || doc.disabled_at) {
    await hitRateLimit(c.env, emailKey, LOGIN_WINDOW_SECONDS);
    await hitRateLimit(c.env, ipKey, LOGIN_WINDOW_SECONDS);
    return c.json({ error: 'Invalid email or password.' }, 401);
  }

  // Two-step sign-in: the password was right; now the authenticator code.
  if (doc.totp_enabled_at) {
    await startMfaChallenge(c, doc.id);
    return c.json({ mfaRequired: true });
  }
  await createDoctorSession(c, doc.id);
  return c.json({ doctor: { id: doc.id, name: doc.name, email: doc.email } });
});

// The second sign-in step, and joining a practice from an emailed invite.
registerSignInRoutes(doctor);

// Every route below requires a signed-in doctor.
doctor.use('*', requireDoctor);

// The practice's team, and two-step sign-in setup.
registerAccountRoutes(doctor);
registerOfficeEmailRoute(doctor);

doctor.post('/logout', async (c) => {
  await revokeDoctorSession(c);
  return c.json({ ok: true });
});

doctor.get('/me', async (c) => {
  const d = c.get('doctor');
  const practice = d.practiceId
    ? await c.env.DB.prepare(`SELECT id, name, require_mfa FROM practices WHERE id = ?`).bind(d.practiceId).first<{ id: string; name: string; require_mfa: number }>()
    : null;
  return c.json({
    id: d.doctorId, name: d.name, email: d.email, role: d.role,
    practice: practice ? { id: practice.id, name: practice.name, requireMfa: !!practice.require_mfa } : null,
    // The doctors an invite can be sent for: everyone in the practice, or just this doctor.
    doctors: await prescribingDoctors(c.env, d),
    mfaEnabled: d.mfaEnabled,
    mfaSetupRequired: d.practiceRequiresMfa && !d.mfaEnabled,
  });
});

// --------------------------------------------------------------- library

// Procedures + their videos, for the "prescribe" picker. Paginate/search
// server-side once the library grows past a page or two.
doctor.get('/procedures', async (c) => {
  const { results } = await c.env.DB.prepare(
    `SELECT p.id, p.name, COUNT(v.id) AS video_count, COALESCE(SUM(v.duration_seconds), 0) AS total_seconds,
            (SELECT id FROM videos fv WHERE fv.procedure_id = p.id ORDER BY fv.order_index LIMIT 1) AS first_video_id,
            (SELECT poster_r2_key IS NOT NULL FROM videos fv WHERE fv.procedure_id = p.id ORDER BY fv.order_index LIMIT 1) AS first_video_has_poster
     FROM procedures p LEFT JOIN videos v ON v.procedure_id = p.id
     GROUP BY p.id ORDER BY p.name`
  ).all();
  return c.json(results);
});

// One procedure's videos, in order, each with a preview playlist.
doctor.get('/procedures/:id/videos', async (c) => {
  const procedure = await c.env.DB.prepare(`SELECT id, name FROM procedures WHERE id = ?`).bind(c.req.param('id')).first<{ id: string; name: string }>();
  if (!procedure) return c.json({ error: 'Not found.' }, 404);
  const { results } = await c.env.DB.prepare(
    `SELECT id, title, order_index, duration_seconds, poster_r2_key, captions_vtt IS NOT NULL AS has_captions FROM videos WHERE procedure_id = ? ORDER BY order_index`
  ).bind(procedure.id).all<{ id: string; title: string; order_index: number; duration_seconds: number; poster_r2_key: string | null; has_captions: number }>();
  return c.json({
    procedure,
    videos: results.map((v) => ({
      id: v.id, title: v.title, order: v.order_index, durationSeconds: v.duration_seconds,
      playlist: `preview/${v.id}/playlist.m3u8`,
      poster: v.poster_r2_key ? `preview/${v.id}/poster.jpg` : null,
      captions: v.has_captions ? `preview/${v.id}/captions.vtt` : null,
    })),
  });
});

// The evergreen explainer videos (GET /api/doctor/evergreen and playlists),
// and previews of procedure videos (GET /api/doctor/preview/:videoId/...).
registerEvergreenRoutes(doctor, '/evergreen');
registerPreviewRoutes(doctor, '/preview');

// -------------------------------------------------------------- patients

// The signed-in doctor's patients with live progress, cancelled links
// included; a link replaced by a resend is shown as its replacement. Link
// tokens are never returned here -- only their hashes are stored.
// ?archived=1 lists only the archived ones (e.g. test invites hidden before
// launch), so they can still be found.
doctor.get('/patients', async (c) => {
  const archived = c.req.query('archived') === '1';
  const scope = practiceScope(c.get('doctor'));
  const { results } = await c.env.DB.prepare(
    `SELECT pr.id, pr.patient_name, pr.patient_email, pr.created_at, pr.expires_at, pr.revoked_at, pr.revoked_reason, pr.archived_at,
            pr.procedure_id, proc.name AS procedure_name,
            (SELECT MIN(ps.created_at) FROM patient_sessions ps WHERE ps.prescription_id = pr.id) AS confirmed_at,
            (SELECT COUNT(*) FROM video_progress vp
               WHERE vp.prescription_id = pr.id AND vp.understood_at IS NOT NULL) AS videos_done,
            (SELECT COUNT(*) FROM video_progress vp WHERE vp.prescription_id = pr.id) AS videos_total,
            (SELECT issued_at FROM certificates cert WHERE cert.prescription_id = pr.id) AS certified_at,
            (SELECT COUNT(*) FROM patient_questions pq WHERE pq.prescription_id = pr.id AND pq.answered_at IS NULL) AS open_questions,
            pd.name AS doctor_name, sb.name AS sent_by_name
     FROM prescriptions pr
     JOIN procedures proc ON proc.id = pr.procedure_id
     JOIN doctors pd ON pd.id = pr.doctor_id
     LEFT JOIN doctors sb ON sb.id = pr.created_by
     WHERE ${scope.sql} AND (pr.archived_at IS NOT NULL) = ?
       AND NOT EXISTS (SELECT 1 FROM prescriptions nx WHERE nx.replaces_prescription_id = pr.id)
     ORDER BY pr.created_at DESC`
  ).bind(...scope.binds, archived ? 1 : 0).all();
  return c.json(results.map((r: any) => ({ ...r, hours_left: Math.max(0, hoursUntil(r.expires_at)) })));
});

// Per-video progress for one of this doctor's prescriptions.
doctor.get('/prescriptions/:id', async (c) => {
  const p = await c.env.DB.prepare(
    `SELECT pr.id, pr.patient_name, pr.patient_email, pr.created_at, pr.expires_at, pr.revoked_at, pr.revoked_reason,
            pr.replaces_prescription_id, pr.archived_at, pr.acknowledged_at,
            (SELECT id FROM prescriptions nx WHERE nx.replaces_prescription_id = pr.id) AS replaced_by,
            (SELECT issued_at FROM certificates cert WHERE cert.prescription_id = pr.id) AS certified_at,
            proc.name AS procedure_name, pd.name AS doctor_name, sb.name AS sent_by_name
     FROM prescriptions pr JOIN procedures proc ON proc.id = pr.procedure_id
     JOIN doctors pd ON pd.id = pr.doctor_id LEFT JOIN doctors sb ON sb.id = pr.created_by
     WHERE pr.id = ? AND ${practiceScope(c.get('doctor')).sql}`
  ).bind(c.req.param('id'), ...practiceScope(c.get('doctor')).binds).first<any>();
  if (!p) return c.json({ error: 'Not found.' }, 404);

  const { results: videos } = await c.env.DB.prepare(
    `SELECT v.id, v.title, v.order_index, v.duration_seconds, vp.started_at, vp.completed_at, vp.understood_at, vp.seek_attempts, vp.pause_count,
            (SELECT MAX(pb.allowed_ms) FROM playback_sessions pb WHERE pb.prescription_id = vp.prescription_id AND pb.video_id = v.id) AS watched_ms,
            (SELECT MAX(pb.last_heartbeat_at) FROM playback_sessions pb WHERE pb.prescription_id = vp.prescription_id AND pb.video_id = v.id) AS last_watched_at,
            (SELECT COUNT(*) FROM attention_checks ac JOIN playback_sessions pb ON pb.id = ac.playback_id
               WHERE pb.prescription_id = vp.prescription_id AND pb.video_id = v.id AND ac.outcome = 'passed') AS checks_passed,
            (SELECT COUNT(*) FROM attention_checks ac JOIN playback_sessions pb ON pb.id = ac.playback_id
               WHERE pb.prescription_id = vp.prescription_id AND pb.video_id = v.id AND ac.outcome = 'missed') AS checks_missed
     FROM video_progress vp JOIN videos v ON v.id = vp.video_id
     WHERE vp.prescription_id = ? ORDER BY v.order_index`
  ).bind(p.id).all<any>();
  const confirmed = await c.env.DB.prepare(`SELECT MIN(created_at) AS at FROM patient_sessions WHERE prescription_id = ?`).bind(p.id).first<{ at: string | null }>();
  // How far each video got: all of it once complete, else the furthest the
  // server released in any playback of it.
  for (const v of videos) {
    const total = v.duration_seconds * 1000;
    v.watched_ms = v.completed_at ? total : Math.min(total, v.watched_ms ?? 0);
  }
  // The patient's answers to each video's understanding questions.
  const { results: answers } = await c.env.DB.prepare(
    `SELECT a.video_id, a.question_id, a.chosen_index, a.correct, a.answered_at, q.position, q.prompt, q.choices, q.correct_index
     FROM question_answers a JOIN video_questions q ON q.id = a.question_id
     WHERE a.prescription_id = ? ORDER BY q.position, a.answered_at, a.rowid`
  ).bind(p.id).all<any>();
  for (const v of videos) {
    const mine = answers.filter((a) => a.video_id === v.id);
    const byQuestion = new Map<string, any>();
    for (const a of mine) {
      const choices = JSON.parse(a.choices) as string[];
      const q = byQuestion.get(a.question_id) ?? { position: a.position, prompt: a.prompt, answer: choices[a.correct_index], attempts: 0, wrong_answers: [] as string[], correct: false };
      q.attempts++;
      if (a.correct) q.correct = true;
      else q.wrong_answers.push(choices[a.chosen_index]);
      byQuestion.set(a.question_id, q);
    }
    v.questions = [...byQuestion.values()];
    v.questions_total = (await c.env.DB.prepare(`SELECT COUNT(*) AS n FROM video_questions WHERE video_id = ? AND retired_at IS NULL`).bind(v.id).first<{ n: number }>())?.n ?? 0;
  }
  const { results: patientQuestions } = await c.env.DB.prepare(
    `SELECT id, question, created_at, answered_at FROM patient_questions WHERE prescription_id = ? ORDER BY created_at`
  ).bind(p.id).all();
  const lastActivity = videos.map((v) => v.last_watched_at).filter(Boolean).sort().pop() ?? null;
  return c.json({
    ...p, hours_left: Math.max(0, hoursUntil(p.expires_at)), confirmed_at: confirmed?.at ?? null, last_activity_at: lastActivity, videos,
    patient_questions: patientQuestions,
  });
});

// The doctor has answered a patient's question (by phone, at the visit...).
doctor.post('/prescriptions/:id/questions/:questionId/answered', async (c) => {
  const owned = await getOwnedPrescription(c.env, c.req.param('id'), c.get('doctor'));
  if (!owned) return c.json({ error: 'Not found.' }, 404);
  const done = await c.env.DB.prepare(`UPDATE patient_questions SET answered_at = COALESCE(answered_at, ?) WHERE id = ? AND prescription_id = ?`)
    .bind(nowIso(), c.req.param('questionId'), owned.id).run();
  if (done.meta.changes !== 1) return c.json({ error: 'Not found.' }, 404);
  return c.json({ ok: true });
});

// The full certificate (the public verify page shows only a summary).
doctor.get('/prescriptions/:id/certificate', async (c) => {
  const owned = await getOwnedPrescription(c.env, c.req.param('id'), c.get('doctor'));
  if (!owned) return c.json({ error: 'Not found.' }, 404);

  const row = await issueCertificateIfComplete(c.env, owned.id);
  if (!row) return c.json({ error: 'Not all videos are complete yet.' }, 409);
  const check = await checkCertificate(c.env, row);
  return c.json({
    certificate: check.payload,
    payload: row.payload,
    signature: row.signature,
    verificationCode: formatVerificationCode(row.verification_code),
    integrity: { valid: check.valid, problems: check.problems },
  });
});

// The certificate as a PDF, for the patient's chart.
doctor.get('/prescriptions/:id/certificate.pdf', async (c) => {
  const owned = await getOwnedPrescription(c.env, c.req.param('id'), c.get('doctor'));
  if (!owned) return c.json({ error: 'Not found.' }, 404);
  const row = await issueCertificateIfComplete(c.env, owned.id);
  if (!row) return c.json({ error: 'Not all videos are complete yet.' }, 409);
  return certificatePdfResponse(row, c.env.APP_ORIGIN);
});

// ------------------------------------------------------------- prescribe

interface NewPrescription {
  doctorId: string;     // the prescribing doctor
  doctorName: string;
  createdBy: string;    // the account that sent it (the doctor, or staff)
  procedure: { id: string; name: string };
  patientName: string;
  patientEmail: string;
  ip: string | null;
  // Resend: the prescription this one replaces. Its revocation is written in
  // the same transaction, so there's never a moment with two live links.
  replaces?: { id: string; stmts: (newId: string) => Promise<D1PreparedStatement[]> };
}

// Creates the prescription, one progress row per video and the first audit
// event in a single transaction, then emails the patient their 48h link.
async function createPrescription(env: Env, input: NewPrescription): Promise<
  { ok: true; prescriptionId: string; watchUrl: string; expiresAt: string; emailSent: boolean } | { ok: false; status: 400 | 409; error: string }
> {
  const { results: videos } = await env.DB.prepare(`SELECT id FROM videos WHERE procedure_id = ? ORDER BY order_index`)
    .bind(input.procedure.id).all<{ id: string }>();
  if (videos.length === 0) return { ok: false, status: 400, error: 'This procedure has no videos yet.' };

  const prescriptionId = uuid();
  const token = randomToken();
  const tokenHash = await sha256Hex(token);
  const createdAt = nowIso();
  const expiresAt = hoursFromNow(Number(env.LINK_EXPIRY_HOURS || 48));

  try {
    await withChainRetry(
      async () => {
        const first = await prepareEvent(
          env,
          {
            prescriptionId, type: 'prescribed', ip: input.ip,
            meta: {
              doctor_id: input.doctorId, procedure_id: input.procedure.id, video_count: videos.length, expires_at: expiresAt,
              ...(input.replaces ? { replaces_prescription_id: input.replaces.id } : {}),
            },
          },
          { head: { seq: 0, hash: GENESIS_HASH } }
        );
        return [
          ...(input.replaces ? await input.replaces.stmts(prescriptionId) : []),
          env.DB.prepare(
            `INSERT INTO prescriptions (id, doctor_id, procedure_id, patient_name, patient_email, link_token_hash, created_at, expires_at, replaces_prescription_id, created_by)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          ).bind(prescriptionId, input.doctorId, input.procedure.id, input.patientName, input.patientEmail, tokenHash, createdAt, expiresAt, input.replaces?.id ?? null, input.createdBy),
          ...videos.map((v) =>
            env.DB.prepare(`INSERT INTO video_progress (id, prescription_id, video_id) VALUES (?, ?, ?)`).bind(uuid(), prescriptionId, v.id)
          ),
          first.stmt,
        ];
      },
      async (stmts) => { await env.DB.batch(stmts); }
    );
  } catch (err) {
    // Two resends of the same link racing: only one may replace it.
    if (/UNIQUE constraint failed: prescriptions\.replaces_prescription_id/.test(String((err as any)?.message ?? err))) {
      return { ok: false, status: 409, error: 'This link has already been resent.' };
    }
    throw err;
  }

  const watchUrl = `${env.APP_ORIGIN}/watch/${token}`;
  let emailSent = true;
  try {
    await sendEmail(env, {
      to: input.patientEmail,
      subject: input.replaces
        ? `Your new link for your ${input.procedure.name} information videos`
        : `${input.doctorName} has shared your ${input.procedure.name} information videos`,
      text:
        `Hello ${input.patientName},\n\n` +
        (input.replaces
          ? `${input.doctorName} has sent you a new link for your ${input.procedure.name} videos. Any earlier link no longer works.\n\n`
          : `${input.doctorName} has asked you to watch a short series of videos about your ${input.procedure.name}.\n\n`) +
        `Open this link to start (it expires in 48 hours):\n${watchUrl}\n\n` +
        `We'll email a one-time code to this address to confirm it's you before the first video.\n\n` +
        `You don't have to watch everything at once. Your place is always saved: if you stop or step away, open this ` +
        `same link again, on any phone or computer, and you'll continue right where you left off. Please keep this email ` +
        `until you've finished.`,
    });
    await logEvent(env, { prescriptionId, type: 'link_sent', meta: { channel: 'email', to: maskEmail(input.patientEmail) } });
  } catch (err) {
    emailSent = false;
    console.error('link email failed', err);
    await logEvent(env, { prescriptionId, type: 'link_send_failed', meta: { channel: 'email', to: maskEmail(input.patientEmail), error: String(err).slice(0, 200) } });
  }

  return { ok: true, prescriptionId, watchUrl, expiresAt, emailSent };
}

function revokePatientSessions(env: Env, prescriptionId: string, at: string): D1PreparedStatement {
  return env.DB.prepare(`UPDATE patient_sessions SET revoked_at = ? WHERE prescription_id = ? AND revoked_at IS NULL`).bind(at, prescriptionId);
}

// One of the invites this account may see: its own, or its practice's.
async function getOwnedPrescription(env: Env, id: string, d: DoctorSession): Promise<Prescription | null> {
  const scope = practiceScope(d);
  return env.DB.prepare(`SELECT * FROM prescriptions pr WHERE pr.id = ? AND ${scope.sql}`).bind(id, ...scope.binds).first<Prescription>();
}

// The doctors this account can send invites for: everyone with the doctor
// role in its practice, or itself when working alone.
async function prescribingDoctors(env: Env, d: DoctorSession): Promise<Array<{ id: string; name: string }>> {
  if (!d.practiceId) return d.role === 'doctor' ? [{ id: d.doctorId, name: d.name }] : [];
  const { results } = await env.DB.prepare(
    `SELECT id, name FROM doctors WHERE practice_id = ? AND role = 'doctor' AND disabled_at IS NULL ORDER BY name`
  ).bind(d.practiceId).all<{ id: string; name: string }>();
  return results;
}

// Each invite sends an email, so a doctor account (including a shared demo
// login) can send at most INVITES_PER_HOUR an hour and INVITES_PER_DAY a day.
const INVITES_PER_HOUR = 30;
const INVITES_PER_DAY = 100;
async function tooManyInvites(env: Env, doctorId: string): Promise<boolean> {
  const hour = await overLimit(env, `invites-h:${doctorId}`, INVITES_PER_HOUR, 3600);
  const day = await overLimit(env, `invites-d:${doctorId}`, INVITES_PER_DAY, 86400);
  return hour || day;
}
const TOO_MANY_INVITES = 'You have sent a lot of invites in a short time. Please try again later.';

doctor.post('/prescribe', async (c) => {
  if (await tooManyInvites(c.env, c.get('doctor').doctorId)) return c.json({ error: TOO_MANY_INVITES }, 429);
  const body = await readJson(c);
  const patientName = typeof body.patient_name === 'string' ? body.patient_name.trim() : '';
  const patientEmail = typeof body.patient_email === 'string' ? body.patient_email.trim() : '';
  const procedureId = typeof body.procedure_id === 'string' ? body.procedure_id : '';
  if (!patientName || patientName.length > 200) return c.json({ error: 'patient_name is required.' }, 400);
  if (!isEmail(patientEmail)) return c.json({ error: 'A valid patient_email is required.' }, 400);

  const procedure = await c.env.DB.prepare(`SELECT id, name FROM procedures WHERE id = ?`).bind(procedureId).first<{ id: string; name: string }>();
  if (!procedure) return c.json({ error: 'Unknown procedure.' }, 404);

  // Staff send invites on behalf of one of the practice's doctors; a doctor
  // may send for a colleague in the practice, or (by default) for themself.
  const me = c.get('doctor');
  const allowed = await prescribingDoctors(c.env, me);
  const wanted = typeof body.doctor_id === 'string' && body.doctor_id ? body.doctor_id : me.role === 'doctor' ? me.doctorId : '';
  const prescriber = allowed.find((d) => d.id === wanted);
  if (!prescriber) {
    return c.json({ error: me.role === 'staff' ? 'Choose the doctor this invite is from.' : 'That doctor is not in your practice.' }, 400);
  }

  const result = await createPrescription(c.env, {
    doctorId: prescriber.id, doctorName: prescriber.name, createdBy: me.doctorId, procedure, patientName, patientEmail, ip: clientIp(c.req.raw),
  });
  if (!result.ok) return c.json({ error: result.error }, result.status);
  // The link is shown to the doctor once, here. It can't be retrieved later.
  const { ok: _ok, ...response } = result;
  return c.json(response, 201);
});

// ---------------------------------------------------- resend and cancel

// Resend = a new prescription with a new token, a fresh 48 hours and fresh
// progress; the old link is revoked in the same transaction. Works for live,
// expired or cancelled links (e.g. to fix a mistyped email), but not for a
// set that's already certified, and each link can be replaced only once.
doctor.post('/prescriptions/:id/resend', async (c) => {
  const doctor = c.get('doctor');
  const old = await getOwnedPrescription(c.env, c.req.param('id'), doctor);
  if (!old) return c.json({ error: 'Not found.' }, 404);
  if (await tooManyInvites(c.env, doctor.doctorId)) return c.json({ error: TOO_MANY_INVITES }, 429);
  if (await getCertificateRow(c.env, old.id)) return c.json({ error: 'This patient has already completed every video.' }, 409);
  const replaced = await c.env.DB.prepare(`SELECT id FROM prescriptions WHERE replaces_prescription_id = ?`).bind(old.id).first<{ id: string }>();
  if (replaced) return c.json({ error: 'This link has already been resent.', replacedBy: replaced.id }, 409);

  const body = await readJson(c);
  const patientEmail = body.patient_email === undefined ? old.patient_email : typeof body.patient_email === 'string' ? body.patient_email.trim() : '';
  if (!isEmail(patientEmail)) return c.json({ error: 'A valid patient_email is required.' }, 400);

  const procedure = await c.env.DB.prepare(`SELECT id, name FROM procedures WHERE id = ?`).bind(old.procedure_id).first<{ id: string; name: string }>();
  if (!procedure) return c.json({ error: 'Unknown procedure.' }, 404);

  // The new link comes from the same prescribing doctor, whoever resends it.
  const prescriber = await c.env.DB.prepare(`SELECT id, name FROM doctors WHERE id = ?`).bind(old.doctor_id).first<{ id: string; name: string }>();
  if (!prescriber) return c.json({ error: 'Not found.' }, 404);
  const ip = clientIp(c.req.raw);
  const result = await createPrescription(c.env, {
    doctorId: prescriber.id, doctorName: prescriber.name, createdBy: doctor.doctorId, procedure, patientName: old.patient_name, patientEmail, ip,
    replaces: {
      id: old.id,
      stmts: async (newId) => {
        const at = nowIso();
        const ev = await prepareEvent(c.env, {
          prescriptionId: old.id, type: 'link_replaced', ip,
          meta: {
            replaced_by: newId, by_doctor: doctor.doctorId, was: old.revoked_at ? `revoked:${old.revoked_reason}` : hoursUntil(old.expires_at) <= 0 ? 'expired' : 'active',
            ...(patientEmail !== old.patient_email ? { new_destination: maskEmail(patientEmail) } : {}),
          },
        });
        return [
          ev.stmt,
          c.env.DB.prepare(`UPDATE prescriptions SET revoked_at = COALESCE(revoked_at, ?), revoked_reason = COALESCE(revoked_reason, 'resent') WHERE id = ?`).bind(at, old.id),
          revokePatientSessions(c.env, old.id, at),
        ];
      },
    },
  });
  if (!result.ok) return c.json({ error: result.error }, result.status);
  const { ok: _ok, ...response } = result;
  return c.json({ ...response, replaces: old.id }, 201);
});

// Cancel = revoke the link now. The patient can no longer open it and any
// verified sessions end. Not allowed once the set is certified, so the
// patient keeps access to their certificate.
doctor.post('/prescriptions/:id/cancel', async (c) => {
  const doctor = c.get('doctor');
  const p = await getOwnedPrescription(c.env, c.req.param('id'), doctor);
  if (!p) return c.json({ error: 'Not found.' }, 404);
  if (p.revoked_at) return c.json({ ok: true, alreadyCancelled: true, revokedReason: p.revoked_reason });
  if (await getCertificateRow(c.env, p.id)) return c.json({ error: 'This patient has already completed every video.' }, 409);

  const body = await readJson(c);
  const note = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
  const at = nowIso();
  await withChainRetry(
    () => prepareEvent(
      c.env,
      { prescriptionId: p.id, type: 'link_cancelled', ip: clientIp(c.req.raw), meta: { by_doctor: doctor.doctorId, ...(note ? { reason: note } : {}) } },
      // Logged only if this request is the one that revoked the link.
      { onlyIfPreviousChanged: true }
    ),
    async (ev) => {
      await c.env.DB.batch([
        c.env.DB.prepare(`UPDATE prescriptions SET revoked_at = ?, revoked_reason = 'cancelled' WHERE id = ? AND revoked_at IS NULL`).bind(at, p.id),
        ev.stmt,
        revokePatientSessions(c.env, p.id, at),
      ]);
    }
  );
  return c.json({ ok: true });
});
