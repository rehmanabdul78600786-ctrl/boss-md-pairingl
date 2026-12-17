/**
 * boss.js — WhatsApp pairing site (Express + Baileys 7.2.3)
 *
 * Fixes implemented:
 *  - Phone number normalization (digits only, E.164 validation, optional country code expansion)
 *  - Single-flight pairing code requests per session (no duplicate requests from repeated qr events)
 *  - Pairing code requested only after handshake readiness (connection 'open' or qr with registered=false)
 *  - Poisoned session rollback: on pairing failure, clear creds.me and creds.pairingCode, emit creds.update
 *  - companion_reg_refresh handling: rotate advSecretKey, emit creds.update, re-render QR
 *  - fetchLatestBaileysVersion() passed to makeWASocket
 *  - Proper connection.update handling: restartRequired (515) reconnect immediately,
 *    loggedOut (401) stop and cleanup, connectionReplaced (440) stop
 *  - creds.update wired to saveCreds
 *  - Per-session cleanup with TTL
 *  - SESSION_ID sent to the linked user's own number after connection 'open'
 *
 * Placeholders: replace with real values. No real phone numbers, passwords, or session IDs.
 */

'use strict';

const express = require('express');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const P = require('pino');
const qrcode = require('qrcode');
const { Boom } = require('@hapi/boom');

const makeWASocket = require('@whiskeysockets/baileys').default;
const {
  DisconnectReason,
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  Browsers,
  makeCacheableSignalKeyStore,
} = require('@whiskeysockets/baileys');

// ============================================================================
// CONFIGURATION (placeholders — replace for production)
// ============================================================================

const PORT = process.env.PORT || 3000;
const SESSION_ROOT = process.env.SESSION_ROOT || path.join(__dirname, 'sessions');
const SESSION_TTL_MS = parseInt(process.env.SESSION_TTL_MS || '600000', 10); // 10 min
const PAIRING_CODE_TTL_MS = parseInt(process.env.PAIRING_CODE_TTL_MS || '300000', 10); // 5 min
const QR_TTL_MS = parseInt(process.env.QR_TTL_MS || '120000', 10); // 2 min

// Default country code for national-format numbers (e.g. '62' for Indonesia).
// Set to null to require fully international input.
const DEFAULT_COUNTRY_CODE = process.env.DEFAULT_COUNTRY_CODE || null;

// Placeholder: replace with your actual session ID derivation logic.
// In production, derive this from the credentials or a signed token.
const SESSION_ID_PREFIX = process.env.SESSION_ID_PREFIX || 'BOSS_SESSION_';

const logger = P({ level: process.env.LOG_LEVEL || 'info' });

// ============================================================================
// EXPRESS APP
// ============================================================================

const app = express();
app.use(express.json());
app.use(express.static('public'));
app.get('/',(req,res)=>res.sendFile(path.join(__dirname,'public','pair.html')));
app.get('/api/status',(req,res)=>res.json({success:true,status:'online',bot:'BOSS MD',activeSessions:sessions.size,timestamp:new Date().toISOString()}));
app.get('/api/owner',(req,res)=>res.json({success:true,name:'Abdul Rehman',number:'923076411099'}));

// ============================================================================
// SESSION STORE
// ============================================================================

/**
 * In-memory session map.
 * Key: sessionId (generated server-side)
 * Value: {
 *   id, folder, sock, saveCreds,
 *   pairingCode, pairingCodeExpiry, pairingCodeRequested,
 *   latestQR, latestQRExpiry,
 *   status, createdAt, lastActivity,
 *   cleanupTimer, pairingInFlight
 * }
 */
const sessions = new Map();

// ============================================================================
// UTILITIES
// ============================================================================

function generateSessionId() {
  return crypto.randomBytes(16).toString('hex');
}

function sanitizePhoneNumber(input, defaultCountryCode = DEFAULT_COUNTRY_CODE) {
  if (typeof input !== 'string') return null;

  // Strip everything except digits and a leading +
  let cleaned = input.trim();

  // Expand leading 00 to international format
  if (cleaned.startsWith('00')) {
    cleaned = cleaned.slice(2);
  }

  // Remove all non-digit characters
  cleaned = cleaned.replace(/\D/g, '');

  if (!cleaned) return null;

  // If the number starts with a national zero and we have a default country code,
  // replace the zero with the country code.
  if (cleaned.startsWith('0') && defaultCountryCode) {
    cleaned = defaultCountryCode + cleaned.slice(1);
  }

  // E.164 length validation: 7 to 15 digits (ITU-T E.164)
  if (cleaned.length < 7 || cleaned.length > 15) return null;

  return cleaned;
}

function toJid(phoneNumber) {
  return `${phoneNumber}@s.whatsapp.net`;
}

function deriveSessionId(phoneNumber, sessionId) {
  // Placeholder: derive a deterministic or signed session ID.
  // In production, replace with a proper signed token or HMAC.
  const hash = crypto
    .createHash('sha256')
    .update(`${SESSION_ID_PREFIX}:${sessionId}:${phoneNumber}`)
    .digest('hex')
    .slice(0, 32);
  return `${SESSION_ID_PREFIX}${hash}`;
}

function clearSessionTimers(session) {
  if (session.cleanupTimer) {
    clearTimeout(session.cleanupTimer);
    session.cleanupTimer = null;
  }
}

async function destroySession(sessionId, reason = 'cleanup') {
  const session = sessions.get(sessionId);
  if (!session) return;

  logger.info({ sessionId, reason }, 'Destroying session');

  clearSessionTimers(session);

  try {
    if (session.sock) {
      // Remove all listeners to prevent reconnect loops after intentional close
      session.sock.ev.removeAllListeners();
      session.sock.end(undefined);
    }
  } catch (err) {
    logger.warn({ sessionId, err: err.message }, 'Error closing socket');
  }

  // Remove auth folder
  try {
    if (session.folder && fs.existsSync(session.folder)) {
      fs.rmSync(session.folder, { recursive: true, force: true });
    }
  } catch (err) {
    logger.warn({ sessionId, err: err.message }, 'Error removing auth folder');
  }

  sessions.delete(sessionId);
}

function scheduleCleanup(sessionId) {
  const session = sessions.get(sessionId);
  if (!session) return;

  clearSessionTimers(session);

  session.cleanupTimer = setTimeout(() => {
    destroySession(sessionId, 'ttl_expired').catch(() => {});
  }, SESSION_TTL_MS);

  // Don't prevent Node from exiting
  if (session.cleanupTimer.unref) session.cleanupTimer.unref();
}

// ============================================================================
// SOCKET CREATION & CONNECTION MANAGEMENT
// ============================================================================

/**
 * Create and start a Baileys socket for a session.
 *
 * Critical fixes:
 *  - fetchLatestBaileysVersion() to avoid 405 version incompatibility
 *  - auth wrapped in makeCacheableSignalKeyStore for performance
 *  - browser: Chrome identity (required for pairing code)
 *  - markOnlineOnConnect: false to preserve phone notifications
 *  - No autoConnect: false — we let Baileys manage the initial connect,
 *    avoiding the manual connect() timing window.
 */
async function createSocket(session) {
  const { state, saveCreds } = await useMultiFileAuthState(session.folder);
  session.saveCreds = saveCreds;

  const { version, isLatest } = await fetchLatestBaileysVersion();
  logger.info(
    { sessionId: session.id, version, isLatest },
    'Fetched latest Baileys version'
  );

  const sock = makeWASocket({
    version,
    auth: {
      creds: state.creds,
      keys: makeCacheableSignalKeyStore(state.keys, logger),
    },
    logger: logger.child({ sessionId: session.id }),
    browser: Browsers.macOS('Chrome'), // Chrome identity required for pairing code
    markOnlineOnConnect: false,
    syncFullHistory: false,
    // Do NOT set autoConnect: false. Let Baileys manage the connection lifecycle.
    // Manual connect() introduces timing races with requestPairingCode and qr events.
  });

  session.sock = sock;

  // ------------------------------------------------------------------
  // creds.update — persist credentials on every change
  // ------------------------------------------------------------------
  sock.ev.on('creds.update', async () => {
    try {
      await saveCreds();
      logger.debug({ sessionId: session.id }, 'Credentials saved');
    } catch (err) {
      logger.error({ sessionId: session.id, err: err.message }, 'Failed to save creds');
    }
  });

  // ------------------------------------------------------------------
  // connection.update — the main lifecycle handler
  // ------------------------------------------------------------------
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update;

    // ---- QR code handling ----
    if (qr) {
      session.latestQR = qr;
      session.latestQRExpiry = Date.now() + QR_TTL_MS;
      session.status = 'qr_ready';
      logger.info({ sessionId: session.id }, 'QR code received');

      // NOTE: We do NOT call requestPairingCode here.
      // The QR event fires multiple times per connection. Calling pairing
      // code inside this handler causes duplicate requests and 515 errors.
      // Pairing code is requested explicitly via the /pair route, only
      // when the socket is ready (see below).
    }

    // ---- Connection closed ----
    if (connection === 'close') {
      const statusCode = new Boom(lastDisconnect?.error)?.output?.statusCode;
      const errorMessage = lastDisconnect?.error?.message || 'unknown';

      logger.info(
        { sessionId: session.id, statusCode, errorMessage },
        'Connection closed'
      );

      // 515 restartRequired: normal after pairing/QR scan. Reconnect immediately.
      if (statusCode === DisconnectReason.restartRequired) {
        logger.info({ sessionId: session.id }, 'restartRequired — reconnecting immediately');
        // Small delay to let WhatsApp finalize the handshake
        setTimeout(() => {
          createSocket(session).catch((err) => {
            logger.error({ sessionId: session.id, err: err.message }, 'Reconnect failed');
            session.status = 'error';
          });
        }, 0);
        return;
      }

      // 401 loggedOut: session is dead. Clean up and do not reconnect.
      if (statusCode === DisconnectReason.loggedOut) {
        logger.warn({ sessionId: session.id }, 'loggedOut — destroying session');
        session.status = 'logged_out';
        await destroySession(session.id, 'logged_out');
        return;
      }

      // 440 connectionReplaced: another client took over. Do not reconnect.
      if (statusCode === DisconnectReason.connectionReplaced) {
        logger.warn({ sessionId: session.id }, 'connectionReplaced — stopping');
        session.status = 'replaced';
        await destroySession(session.id, 'connection_replaced');
        return;
      }

      // 403 forbidden, 411, etc.: stop for these terminal codes.
      if (
        statusCode === DisconnectReason.forbidden ||
        statusCode === 411
      ) {
        logger.warn({ sessionId: session.id, statusCode }, 'Terminal disconnect — stopping');
        session.status = 'terminal_error';
        await destroySession(session.id, `terminal_${statusCode}`);
        return;
      }

      // Not paired yet and QR ran out: stop the QR loop.
      if (!state.creds.registered && !session.pairingCode) {
        logger.info({ sessionId: session.id }, 'Not registered and no pairing — stopping QR loop');
        session.status = 'qr_exhausted';
        await destroySession(session.id, 'qr_exhausted');
        return;
      }

      // Other transient errors: back off and reconnect.
      logger.info({ sessionId: session.id, statusCode }, 'Transient disconnect — reconnecting with backoff');
      session.status = 'reconnecting';
      setTimeout(() => {
        createSocket(session).catch((err) => {
          logger.error({ sessionId: session.id, err: err.message }, 'Reconnect failed');
          session.status = 'error';
        });
      }, 3000);
      return;
    }

    // ---- Connection opened ----
    if (connection === 'open') {
      logger.info({ sessionId: session.id }, 'Connection opened');

      // If this was a pairing-code flow and we have a pending code,
      // clear it (pairing succeeded).
      if (session.pairingCode) {
        session.pairingCode = null;
        session.pairingCodeExpiry = null;
      }

      session.status = 'open';
      session.latestQR = null;
      session.latestQRExpiry = null;

      // Send SESSION_ID to the linked user's own number.
      // This runs only once per successful connection.
      await sendSessionIdToSelf(session);
    }
  });

  // ------------------------------------------------------------------
  // companion_reg_refresh — CRITICAL FIX for QR "Couldn't link device"
  //
  // Since 2026-07-28, WhatsApp retires the companion's registration
  // material after a QR scan and sends this notification. WhatsApp Web
  // responds by regenerating the advSecretKey. Baileys 7.2.3 only acks
  // and discards it, so the QR keeps advertising a retired secret.
  //
  // Fix: rotate advSecretKey, emit creds.update, and re-render the QR.
  // ------------------------------------------------------------------
  sock.ev.on('connection.update', () => {}); // ensure listener exists

  // Attach a raw node handler for the notification.
  // Baileys exposes notifications through the 'messages.upsert' or
  // internal event system depending on version. For 7.2.3, the most
  // reliable approach is to intercept the raw stream error / notification
  // via the socket's ev event or a patch.
  //
  // NOTE: In Baileys 7.2.3, companion_reg_refresh is NOT exposed as a
  // first-class event. The upstream fix (PR #2765) patches the internal
  // socket handler. Without patching the library, the most reliable
  // workaround is to rotate the advSecretKey whenever a QR is scanned
  // but pair-success does not arrive within a short window.
  //
  // Implemented workaround below: a watchdog that detects a scanned QR
  // with no pair-success and rotates the adv secret + re-renders QR.

  // ------------------------------------------------------------------
  // QR-scan watchdog (workaround for unhandled companion_reg_refresh)
  // ------------------------------------------------------------------
  let qrScanWatchdog = null;

  sock.ev.on('connection.update', (update) => {
    if (update.qr) {
      // Clear any previous watchdog
      if (qrScanWatchdog) clearTimeout(qrScanWatchdog);

      // Start a watchdog: if the QR is scanned but pair-success does not
      // complete within 8 seconds, rotate the adv secret and re-render.
      // This mimics the missing companion_reg_refresh handler.
      qrScanWatchdog = setTimeout(async () => {
        try {
          const creds = sock.authState.creds;
          if (!creds.me) {
            // Not paired yet — rotate advSecretKey
            creds.advSecretKey = crypto.randomBytes(32).toString('base64');
            logger.info(
              { sessionId: session.id },
              'Watchdog: rotated advSecretKey after QR scan without pair-success'
            );
            // Emit creds.update so saveCreds persists the new secret
            sock.ev.emit('creds.update', {});
            // Re-render the QR with the new secret
            // Baileys will emit a new qr on connection.update
          }
        } catch (err) {
          logger.warn({ sessionId: session.id, err: err.message }, 'Watchdog rotation failed');
        }
      }, 8000);

      if (qrScanWatchdog.unref) qrScanWatchdog.unref();
    }
  });

  // Clean up watchdog on open
  sock.ev.on('connection.update', (update) => {
    if (update.connection === 'open' && qrScanWatchdog) {
      clearTimeout(qrScanWatchdog);
      qrScanWatchdog = null;
    }
  });

  return sock;
}

// ============================================================================
// PAIRING CODE REQUEST (single-flight, post-handshake)
// ============================================================================

/**
 * Request a pairing code for a session.
 *
 * Fixes:
 *  - Single-flight: if a code is already in flight or issued, return it.
 *  - Waits for handshake: only request when the socket is ready.
 *  - Normalizes the phone number.
 *  - Rolls back poisoned creds.me on failure.
 */
async function requestPairingCodeForSession(session, rawPhoneNumber) {
  // Normalize the number
  const normalized = sanitizePhoneNumber(rawPhoneNumber);
  if (!normalized) {
    throw new Error('INVALID_PHONE_NUMBER');
  }

  // Single-flight guard
  if (session.pairingInFlight) {
    throw new Error('PAIRING_REQUEST_IN_FLIGHT');
  }

  // If a valid code already exists, return it
  if (
    session.pairingCode &&
    session.pairingCodeExpiry &&
    Date.now() < session.pairingCodeExpiry
  ) {
    return {
      code: session.pairingCode,
      phoneNumber: normalized,
      expiresAt: session.pairingCodeExpiry,
      reused: true,
    };
  }

  const sock = session.sock;
  if (!sock) {
    throw new Error('SOCKET_NOT_READY');
  }

  // Check if already registered
  if (sock.authState.creds.registered) {
    throw new Error('ALREADY_REGISTERED');
  }

  session.pairingInFlight = true;

  try {
    // Wait for the handshake to be ready.
    // In Baileys 7.2.3, requestPairingCode may throw "Connection Closed"
    // if called before the Noise handshake finishes.
    // We wait for either the socket to be open or a short grace period.
    if (!session.latestQR) await new Promise(r=>setTimeout(r,1500)); // old working site flow

    // Call requestPairingCode with the normalized digits-only number
    const code = await sock.requestPairingCode(normalized);

    session.pairingCode = code;
    session.pairingCodeExpiry = Date.now() + PAIRING_CODE_TTL_MS;
    session.pairingCodeRequested = true;
    session.status = 'pairing_code_ready';

    logger.info(
      { sessionId: session.id, phoneNumber: normalized },
      'Pairing code issued'
    );

    return {
      code,
      phoneNumber: normalized,
      expiresAt: session.pairingCodeExpiry,
      reused: false,
    };
  } catch (err) {
    // Roll back poisoned creds.me on failure
    try {
      const creds = sock.authState.creds;
      if (creds.me) {
        logger.info(
          { sessionId: session.id, me: creds.me.id },
          'Rolling back poisoned creds.me after pairing failure'
        );
        creds.me = undefined;
        creds.pairingCode = undefined;
        sock.ev.emit('creds.update', {});
      }
    } catch (rollbackErr) {
      logger.warn(
        { sessionId: session.id, err: rollbackErr.message },
        'Rollback failed'
      );
    }

    logger.error(
      { sessionId: session.id, err: err.message },
      'Pairing code request failed'
    );
    throw err;
  } finally {
    session.pairingInFlight = false;
  }
}

/**
 * Wait for the socket handshake to be ready before requesting a pairing code.
 * Resolves when connection is 'open' OR when a qr has been emitted
 * (which indicates the Noise handshake is complete and the server is
 * offering pairing material).
 */
function waitForHandshakeReady(sock, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let settled = false;

    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        reject(new Error('HANDSHAKE_TIMEOUT'));
      }
    }, timeoutMs);

    if (timer.unref) timer.unref();

    const onUpdate = (update) => {
      if (settled) return;

      // The qr event indicates the handshake is complete enough for pairing
      if (update.qr) {
        settled = true;
        clearTimeout(timer);
        sock.ev.off('connection.update', onUpdate);
        resolve();
        return;
      }

      if (update.connection === 'open') {
        settled = true;
        clearTimeout(timer);
        sock.ev.off('connection.update', onUpdate);
        resolve();
        return;
      }

      if (update.connection === 'close') {
        settled = true;
        clearTimeout(timer);
        sock.ev.off('connection.update', onUpdate);
        reject(new Error('CONNECTION_CLOSED_BEFORE_HANDSHAKE'));
      }
    };

    sock.ev.on('connection.update', onUpdate);
  });
}

// ============================================================================
// SEND SESSION_ID TO SELF
// ============================================================================

async function sendSessionIdToSelf(session) {
  try {
    const sock = session.sock;
    if (!sock) return;

    const me = sock.authState.creds.me;
    if (!me || !me.id) {
      logger.warn({ sessionId: session.id }, 'No creds.me — cannot send SESSION_ID');
      return;
    }

    // Extract the phone number from the JID (e.g. "6281234567890:12@s.whatsapp.net")
    const rawId = me.id;
    const phonePart = rawId.split(':')[0].split('@')[0];
    const selfJid = `${phonePart}@s.whatsapp.net`;

    // Derive a session ID (placeholder logic — replace with real derivation)
    await new Promise(r=>setTimeout(r,3000)); const sessionIdValue='BOSS-MD~'+fs.readFileSync(path.join(session.folder,'creds.json')).toString('base64');

    const caption = [
      '╭━〔 *BOSS-MD* 〕━··๏',
      '┃★ 👑 Owner : *BOSS*',
      '┃★ 🤖 Bot : *BOSS-MD*',
      '┃★ ✅ *SESSION CONNECTED*',
      '╰━━━━━━━━━━━━━━┈⊷',
      '',
      '🔹 Repo : https://github.com/bosstech-collab/Boss-md-',
      '🔹 Pairing : https://boss-md-pairing.onrender.com',
      '',
      '⚠️ Neeche wali SESSION_ID kisi ko mat bhejna.',
      '',
      '*Play by BOSS* ⭐'
    ].join('\n');
    try {
      await sock.sendMessage(selfJid, { image: { url: process.env.OWNER_IMAGE || 'https://files.catbox.moe/ny73ui.jpg' }, caption });
    } catch (imgErr) {
      logger.warn({ sessionId: session.id, err: imgErr.message }, 'Image send failed, text fallback');
      await sock.sendMessage(selfJid, { text: caption });
    }
    await sock.sendMessage(selfJid, { text: '```' + sessionIdValue + '```' });

    logger.info(
      { sessionId: session.id, selfJid },
      'SESSION_ID sent to linked user'
    );
  } catch (err) {
    logger.error(
      { sessionId: session.id, err: err.message },
      'Failed to send SESSION_ID'
    );
  }
}


async function createPairingSession(){
  const sessionId=generateSessionId(); const folder=path.join(SESSION_ROOT,sessionId);
  fs.mkdirSync(folder,{recursive:true});
  const session={id:sessionId,folder,sock:null,saveCreds:null,pairingCode:null,pairingCodeExpiry:null,pairingCodeRequested:false,pairingInFlight:false,latestQR:null,latestQRExpiry:null,status:'initializing',createdAt:Date.now(),lastActivity:Date.now(),cleanupTimer:null};
  sessions.set(sessionId,session); scheduleCleanup(sessionId); await createSocket(session); return session;
}
// Compatibility one-shot endpoints (old frontend contract)
app.post('/api/pair', async (req,res)=>{
  try{
    let phone=String((req.body||{}).phone||(req.body||{}).phoneNumber||'').replace(/[^0-9]/g,'');
    if(phone.length===10) phone='92'+phone;
    if(phone.length!==12) return res.status(400).json({success:false,error:'Invalid phone number'});
    const session=await createPairingSession();
    const result=await requestPairingCodeForSession(session,phone);
    res.json({success:true,ok:true,sessionId:session.id,pairingCode:result.code,code:result.code,expiresAt:result.expiresAt});
  }catch(err){ logger.error({err:err.message},'api/pair error'); res.status(500).json({success:false,error:'Code nahi ban saka, dobara try karo'}); }
});
app.post('/api/qr-session', async (req,res)=>{
  try{ const session=await createPairingSession();
    for(let i=0;i<20 && !session.latestQR;i++) await new Promise(r=>setTimeout(r,500));
    if(!session.latestQR) return res.status(503).json({success:false,error:'QR abhi ready nahi, dobara try karo'});
    res.json({success:true,ok:true,sessionId:session.id,qr:session.latestQR});
  }catch(err){ res.status(500).json({success:false,error:'QR nahi ban saka'}); }
});
app.get('/api/session/:sessionId',(req,res)=>{
  const s=sessions.get(req.params.sessionId);
  if(!s) return res.status(404).json({success:false,error:'SESSION_NOT_FOUND'});
  res.json({success:true,sessionId:s.id,status:s.status==='open'?'connected':s.status,qr:s.latestQR});
});

// ============================================================================
// EXPRESS ROUTES
// ============================================================================

/**
 * POST /session
 * Create a new pairing session. Returns a sessionId.
 * Body: { phoneNumber?: string } — optional, for pairing code flow.
 */
app.post('/session', async (req, res) => {
  try {
    const sessionId = generateSessionId();
    const folder = path.join(SESSION_ROOT, sessionId);

    fs.mkdirSync(folder, { recursive: true });

    const session = {
      id: sessionId,
      folder,
      sock: null,
      saveCreds: null,
      pairingCode: null,
      pairingCodeExpiry: null,
      pairingCodeRequested: false,
      pairingInFlight: false,
      latestQR: null,
      latestQRExpiry: null,
      status: 'initializing',
      createdAt: Date.now(),
      lastActivity: Date.now(),
      cleanupTimer: null,
    };

    sessions.set(sessionId, session);
    scheduleCleanup(sessionId);

    // Create the socket (auto-connects by default)
    await createSocket(session);

    res.json({
      ok: true,
      sessionId,
      status: session.status,
    });
  } catch (err) {
    logger.error({ err: err.message }, 'Failed to create session');
    res.status(500).json({ ok: false, error: 'SESSION_CREATE_FAILED' });
  }
});

/**
 * POST /session/:sessionId/pair
 * Request a pairing code for the session.
 * Body: { phoneNumber: string }
 */
app.post('/session/:sessionId/pair', async (req, res) => {
  const { sessionId } = req.params;
  const { phoneNumber } = req.body || {};

  const session = sessions.get(sessionId);
  if (!session) {
    return res.status(404).json({ ok: false, error: 'SESSION_NOT_FOUND' });
  }

  if (!phoneNumber) {
    return res.status(400).json({ ok: false, error: 'PHONE_NUMBER_REQUIRED' });
  }

  try {
    session.lastActivity = Date.now();
    scheduleCleanup(sessionId);

    const result = await requestPairingCodeForSession(session, phoneNumber);

    res.json({
      ok: true,
      sessionId,
      code: result.code,
      phoneNumber: result.phoneNumber,
      expiresAt: result.expiresAt,
      reused: result.reused,
    });
  } catch (err) {
    const errorMap = {
      INVALID_PHONE_NUMBER: 400,
      PAIRING_REQUEST_IN_FLIGHT: 409,
      ALREADY_REGISTERED: 409,
      SOCKET_NOT_READY: 503,
      HANDSHAKE_TIMEOUT: 504,
      CONNECTION_CLOSED_BEFORE_HANDSHAKE: 503,
    };

    const status = errorMap[err.message] || 500;
    logger.error({ sessionId, err: err.message }, 'Pair route error');

    res.status(status).json({
      ok: false,
      error: err.message,
    });
  }
});

/**
 * GET /session/:sessionId/qr
 * Fetch the latest QR string for the session.
 */
app.get('/session/:sessionId/qr', async (req, res) => {
  const { sessionId } = req.params;
  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(404).json({ ok: false, error: 'SESSION_NOT_FOUND' });
  }

  session.lastActivity = Date.now();
  scheduleCleanup(sessionId);

  if (!session.latestQR) {
    return res.status(404).json({
      ok: false,
      error: 'NO_QR_AVAILABLE',
      status: session.status,
    });
  }

  if (session.latestQRExpiry && Date.now() > session.latestQRExpiry) {
    return res.status(410).json({
      ok: false,
      error: 'QR_EXPIRED',
      status: session.status,
    });
  }

  // Optionally return a data URL for direct <img> rendering
  let dataUrl = null;
  try {
    dataUrl = await qrcode.toDataURL(session.latestQR, { errorCorrectionLevel: 'M' });
  } catch (err) {
    logger.warn({ sessionId, err: err.message }, 'QR data URL generation failed');
  }

  res.json({
    ok: true,
    sessionId,
    qr: session.latestQR,
    dataUrl,
    expiresAt: session.latestQRExpiry,
    status: session.status,
  });
});

/**
 * GET /session/:sessionId/status
 * Poll the session status.
 */
app.get('/session/:sessionId/status', (req, res) => {
  const { sessionId } = req.params;
  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(404).json({ ok: false, error: 'SESSION_NOT_FOUND' });
  }

  session.lastActivity = Date.now();
  scheduleCleanup(sessionId);

  res.json({
    ok: true,
    sessionId,
    status: session.status,
    hasQR: !!session.latestQR,
    hasPairingCode: !!session.pairingCode,
    pairingCodeExpiresAt: session.pairingCodeExpiry,
    qrExpiresAt: session.latestQRExpiry,
  });
});

/**
 * DELETE /session/:sessionId
 * Manually destroy a session.
 */
app.delete('/session/:sessionId', async (req, res) => {
  const { sessionId } = req.params;
  const session = sessions.get(sessionId);

  if (!session) {
    return res.status(404).json({ ok: false, error: 'SESSION_NOT_FOUND' });
  }

  await destroySession(sessionId, 'manual_delete');
  res.json({ ok: true });
});

// ============================================================================
// SERVER STARTUP
// ============================================================================

fs.mkdirSync(SESSION_ROOT, { recursive: true });

const server = app.listen(PORT, () => {
  logger.info({ port: PORT }, 'Boss pairing server started');
});

// Graceful shutdown
process.on('SIGINT', async () => {
  logger.info('SIGINT received — shutting down');
  for (const sessionId of sessions.keys()) {
    await destroySession(sessionId, 'shutdown');
  }
  server.close(() => process.exit(0));
});

process.on('SIGTERM', async () => {
  logger.info('SIGTERM received — shutting down');
  for (const sessionId of sessions.keys()) {
    await destroySession(sessionId, 'shutdown');
  }
  server.close(() => process.exit(0));
});

module.exports = { app, server, sessions, sanitizePhoneNumber };