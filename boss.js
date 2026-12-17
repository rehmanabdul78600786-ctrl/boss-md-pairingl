const express = require('express');
const cors = require('cors');
const { makeWASocket, useMultiFileAuthState, fetchLatestBaileysVersion } = require('@whiskeysockets/baileys');
const pino = require('pino');
const fs = require('fs');
const path = require('path');

const app = express();
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

// Create sessions folder
const sessionsDir = path.join(__dirname, 'sessions');
if (!fs.existsSync(sessionsDir)) fs.mkdirSync(sessionsDir);

// Store active sessions
const activeSessions = new Map();

// ========== PAIRING API ==========
app.post('/api/pair', async (req, res) => {
    try {
        let phone = String(req.body.phone || '').replace(/[^0-9]/g, '');
        if (!phone) return res.json({ success: false, error: 'Phone number required' });
        if (phone.startsWith('0')) phone = '92' + phone.slice(1);
        if (!phone.startsWith('92')) phone = '92' + phone;
        if (phone.length !== 12) return res.json({ success: false, error: 'Invalid phone number' });

        // Close older pairing attempts for same phone
        for (const [oldId, old] of activeSessions) { if (old.phone === phone) { try { old.sock.end(); } catch(e){} activeSessions.delete(oldId); } }
        const sessionId = `BOSS_${Date.now()}_${Math.random().toString(36).substring(2, 10).toUpperCase()}`;
        const sessionDir = path.join(sessionsDir, sessionId);
        fs.mkdirSync(sessionDir, { recursive: true });

        const { state, saveCreds } = await useMultiFileAuthState(sessionDir);
        const { version } = await fetchLatestBaileysVersion();
        const sock = makeWASocket({
            version,
            auth: state,
            logger: pino({ level: 'silent' }),
            browser: ['Ubuntu', 'Chrome', '20.0.04'],
            syncFullHistory: false,
            markOnlineOnConnect: false
        });
        sock.ev.on('creds.update', saveCreds);
        activeSessions.set(sessionId, { sock, phone, status: 'pairing', createdAt: Date.now() });

        let sessionSent = false;
        sock.ev.on('connection.update', async (update) => {
            if (update.connection === 'open' && !sessionSent) {
                sessionSent = true;
                const s = activeSessions.get(sessionId);
                if (s) { s.status = 'connected'; activeSessions.set(sessionId, s); }
                try {
                    // The bot loads SESSION_ID as "BOSS-MD~" + base64(creds.json)
                    // (see boss-new- index.js), so send that exact format to the
                    // paired number itself. The bare folder name (sessionId)
                    // cannot be used by the bot, and this server deletes the
                    // session folder after 1 hour.
                    // Give creds.update a moment to flush the final creds.
                    await new Promise(r => setTimeout(r, 3000));
                    const credsPath = path.join(sessionDir, 'creds.json');
                    const encoded = fs.readFileSync(credsPath).toString('base64');
                    await sock.sendMessage(`${phone}@s.whatsapp.net`, { text: `🎉 *WELCOME TO BOSS MD*\n✅ Your session is ready!\n🆔 SESSION_ID (copy the full line below and keep it private):\nBOSS-MD~${encoded}` });
                } catch (e) { console.log('Welcome message error:', e.message); }
            }
        });

        // Wait for the socket to reach WhatsApp before requesting the code;
        // requesting immediately is what made pairing fail.
        const pairingCode = await new Promise((resolve, reject) => {
            let done = false;
            const timer = setTimeout(() => { if (!done) { done = true; reject(new Error('WhatsApp connection timeout, try again')); } }, 45000);
            const ask = async () => {
                if (done) return;
                try {
                    const code = await sock.requestPairingCode(phone);
                    if (!done) { done = true; clearTimeout(timer); resolve(code); }
                } catch (e) {
                    if (!done) { done = true; clearTimeout(timer); reject(e); }
                }
            };
            sock.ev.on('connection.update', (update) => {
                if (update.qr) ask();
            });
        });

        res.json({ success: true, sessionId, pairingCode, command: `.sg ${sessionId}`, message: 'Pairing code generated. Enter it in WhatsApp Linked Devices.' });
    } catch (error) {
        console.error('Pairing error:', error);
        res.json({ success: false, error: error.message });
    }
});

// ========== CHECK SESSION STATUS ==========
app.get('/api/session/:id', (req, res) => {
    const session = activeSessions.get(req.params.id);
    if (!session) {
        return res.json({ success: false, status: 'expired' });
    }
    res.json({
        success: true,
        status: session.status,
        phone: session.phone
    });
});

// ========== SERVER STATUS ==========
app.get('/api/status', (req, res) => {
    res.json({
        success: true,
        status: 'online',
        bot: 'BOSS MD',
        activeSessions: activeSessions.size,
        timestamp: new Date().toISOString()
    });
});

// ========== OWNER INFO ==========
app.get('/api/owner', (req, res) => {
    res.json({
        success: true,
        name: 'Abdul Rehman',
        number: '923076411099',
        repo: 'https://github.com/rehmanabdul78600786-ctrl',
        image: 'https://files.catbox.moe/ny73ui.jpg'
    });
});

// ========== CLEANUP OLD SESSIONS ==========
setInterval(() => {
    const now = Date.now();
    for (const [id, session] of activeSessions) {
        if (now - session.createdAt > 3600000) { // 1 hour
            activeSessions.delete(id);
            const sessionDir = path.join(sessionsDir, id);
            if (fs.existsSync(sessionDir)) {
                fs.rmSync(sessionDir, { recursive: true, force: true });
            }
            console.log(`Cleaned session: ${id}`);
        }
    }
}, 300000);

// ========== SERVE FRONTEND ==========
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'pair.html'));
});

// ========== START SERVER ==========
const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
    console.log(`
╔══════════════════════════════════════╗
║  🚀 BOSS MD PAIRING SERVER READY    ║
╠══════════════════════════════════════╣
║  📡 Port: ${PORT}                         ║
║  🔗 URL: http://localhost:${PORT}         ║
║  📱 Owner: 923076411099                   ║
║  🟢 Status: ONLINE                        ║
╚══════════════════════════════════════╝
    `);
});
