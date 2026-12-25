import { encryptionReady, protectSession, limitRequests, Pairings } from './src/safety.js';
import { randomUUID } from 'node:crypto';
import express from 'express';
import fs from 'fs';
import path from 'path';
import pino from 'pino';
import mongoose from 'mongoose';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { fileURLToPath } from 'url';
import makeWASocket, {
    useMultiFileAuthState,
    delay,
    DisconnectReason,
    fetchLatestBaileysVersion,
    Browsers
} from '@whiskeysockets/baileys';
import qrcode from 'qrcode';
import { verifyLicense, generateRandomKey, clientGenerateKey } from './src/licenseManager.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const app = express();
const PORT = process.env.PORT || 8000;
const HOST = '0.0.0.0';
const ADMIN_SECRET = process.env.ADMIN_SECRET?.trim();
if (!ADMIN_SECRET || ADMIN_SECRET.length < 24) console.warn('Admin disabled. Set a strong ADMIN_SECRET of at least 24 characters.');
const proxyAgent = process.env.PROXY_URL ? new HttpsProxyAgent(process.env.PROXY_URL) : undefined;
if (proxyAgent) {
    console.log('ℹ️ Proxy enabled for WhatsApp connections');
}

// ─── MONGODB SETUP ─────────────────────────────────────────────────────────
if (process.env.MONGO_URI) {
    mongoose.connect(process.env.MONGO_URI)
        .then(() => console.log('✅ Connected to MongoDB'))
        .catch(err => console.error('❌ MongoDB Connection Error:', err.message));
} else {
    console.warn('⚠️ MONGO_URI is not set. Named sessions and license persistence require MongoDB.');
}

const sessionSchema = new mongoose.Schema({
    sessionId: { type: String, required: true },
    sessionName: { type: String, unique: true, sparse: true },
    sessionData: { type: String, required: true },
    createdAt: { type: Date, default: Date.now }
});
const Session = mongoose.models.Session || mongoose.model('Session', sessionSchema);

const licenseSchema = new mongoose.Schema({
    key: { type: String, unique: true },
    durationDays: { type: Number, default: 30 },
    expiresAt: Date,
    isActivated: { type: Boolean, default: false },
    boundSession: { type: String, default: null }
}, { timestamps: true });
const License = mongoose.models.License || mongoose.model('License', licenseSchema);

if (process.env.TRUST_PROXY_HOPS === '1') app.set('trust proxy', 1);
app.use((req, res, next) => {
    res.set('Cache-Control', 'no-store');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('X-Content-Type-Options', 'nosniff');
    next();
});
app.use(['/pair', '/qr'], limitRequests(6));
app.use('/api/admin/login', limitRequests(6));
app.use('/api/admin', limitRequests(60));
app.use('/api/client-generate-key', limitRequests(2, 3600000));
app.use(['/api/verify-license', '/api/license-status'], limitRequests(60));
app.use(express.json({ limit: '8kb' }));
app.use(express.urlencoded({ extended: false, limit: '8kb' }));
app.use(express.static(path.join(__dirname, 'public')));

const activePairings = new Pairings();
function beginPairing(res) {
    if (!encryptionReady()) {
        res.status(503).json({ error: 'Session storage is not configured.' });
        return null;
    }
    if (activePairings.size >= 40) {
        res.status(503).json({ error: 'Pairing is busy. Please retry later.' });
        return null;
    }
    try {
        return activePairings.begin(id => fs.mkdtempSync(path.join('/tmp', 'xym-' + id + '-')), cleanupFolder);
    } catch {
        res.status(503).json({ error: 'Temporary storage unavailable.' });
        return null;
    }
}

function cleanupFolder(folderPath) {
    if (!folderPath) return;
    try {
        fs.rmSync(folderPath, { recursive: true, force: true });
    } catch (_) {}
}

function ensureMongoReady(res, errorMessage = 'MongoDB is required for this operation.') {
    if (!process.env.MONGO_URI || mongoose.connection.readyState !== 1) {
        res.status(503).json({ error: errorMessage });
        return false;
    }
    return true;
}

// ─── SERVER-SIDE ADMIN AUTH MIDDLEWARE & ROUTES ────────────────────────────
function extractAdminSecret(req) {
    const headerSecret = req.headers['x-admin-secret'];
    if (typeof headerSecret === 'string' && headerSecret.trim()) {
        return headerSecret.trim();
    }
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
        return authHeader.slice(7).trim();
    }



    if (typeof req.body?.secret === 'string' && req.body.secret.trim()) {
        return req.body.secret.trim();
    }
    return '';
}

function requireAdmin(req, res, next) {
    const providedSecret = extractAdminSecret(req);
    if (!ADMIN_SECRET || ADMIN_SECRET.length < 24 || !providedSecret || providedSecret !== ADMIN_SECRET) {
        return res.status(401).json({ success: false, error: 'Unauthorized: Invalid or missing admin secret.' });
    }
    return next();
}

app.post('/api/admin/login', (req, res) => {
    const secret = extractAdminSecret(req);
    if (!ADMIN_SECRET || ADMIN_SECRET.length < 24 || !secret || secret !== ADMIN_SECRET) {
        return res.status(401).json({ success: false, error: 'Access Denied: Incorrect Admin Key!' });
    }
    return res.json({ success: true, message: 'Admin authenticated.' });
});

app.get('/api/admin/keys', requireAdmin, async (req, res) => {
    try {
        if (!ensureMongoReady(res, 'Database unavailable.')) return;

        const keys = await License.find().sort({ createdAt: -1, _id: -1 });
        return res.json({ success: true, keys });
    } catch (err) {
        console.error('Fetch keys error:', err);
        return res.status(500).json({ success: false, error: 'Failed to fetch keys' });
    }
});

app.post('/api/admin/generate', requireAdmin, async (req, res) => {
    try {
        if (!ensureMongoReady(res, 'Database unavailable.')) return;

        const rawDays = Number(req.body?.durationDays);
        const durationDays = Number.isFinite(rawDays) && rawDays > 0 && rawDays <= 3650
            ? Math.floor(rawDays)
            : 30;

        const newKey = generateRandomKey();
        const license = await License.create({ key: newKey, durationDays });
        return res.json({ success: true, license });
    } catch (err) {
        console.error('Admin generate key error:', err);
        return res.status(500).json({ success: false, error: 'Failed to create key' });
    }
});

app.delete('/api/admin/revoke/:id', requireAdmin, async (req, res) => {
    try {
        if (!ensureMongoReady(res, 'Database unavailable.')) return;

        const { id } = req.params;
        if (!mongoose.Types.ObjectId.isValid(id)) {
            return res.status(400).json({ success: false, error: 'Invalid license ID.' });
        }

        const deleted = await License.findByIdAndDelete(id);
        if (!deleted) {
            return res.status(404).json({ success: false, error: 'License key not found.' });
        }

        return res.json({ success: true });
    } catch (err) {
        console.error('Revoke key error:', err);
        return res.status(500).json({ success: false, error: 'Failed to revoke key' });
    }
});

// ─── PAGE ROUTES ───────────────────────────────────────────────────────────
app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'site.html'));
});

app.get('/license-portal', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'license.html'));
});

app.get('/admin', (req, res) => {
    res.sendFile(path.join(__dirname, 'public', 'admin-dashboard.html'));
});

// ─── CLIENT LICENSE ROUTES ─────────────────────────────────────────────────
app.post(['/api/verify-license', '/api/license-status'], async (req, res) => {
    try {
        const key = typeof req.body?.key === 'string' ? req.body.key.trim() : '';
        const session = req.path === '/api/license-status' ? null : req.body?.session;
        if (req.path !== '/api/license-status' && (typeof session !== 'string' || !/^[a-f0-9]{32}$/.test(session))) {
            return res.status(400).json({ valid: false, message: 'Session identity required.' });
        }
        if (!key) {
            return res.status(400).json({ valid: false, message: 'License key is required.' });
        }
        if (!ensureMongoReady(res, 'Database unavailable for license verification.')) return;

        const result = await verifyLicense(key, session);
        return res.json({ valid: result.valid, message: result.message, expiresAt: result.expiresAt });
    } catch (err) {
        console.error('Verify error:', err);
        return res.status(500).json({ valid: false, message: 'Internal server error.' });
    }
});

app.post('/api/client-generate-key', async (req, res) => {
    try {
        if (!ensureMongoReady(res, 'Database unavailable for key generation.')) return;

        const newKey = await clientGenerateKey();
        return res.json({ key: newKey });
    } catch (err) {
        console.error('Client key generation error:', err);
        return res.status(400).json({ error: 'Failed to generate license key.' });
    }
});

// ─── WHATSAPP PAIRING LOGIC ────────────────────────────────────────────────
function normalizeSessionName(value) {
    if (typeof value !== 'string') return null;
    const name = value.trim().toLowerCase();
    return /^[a-z0-9][a-z0-9_-]{2,39}$/.test(name) ? name : null;
}

async function getBaileysVersion() {
    try {
        const { version, isLatest } = await fetchLatestBaileysVersion();
        console.log(`ℹ️ Using Baileys WA version: ${version.join('.')} (isLatest: ${isLatest})`);
        return version;
    } catch (err) {
        console.warn('⚠️ Could not fetch latest Baileys version, using default:', err.message);
        return undefined;
    }
}

function startPairingSocket({ sessionId, sessionName, sessionFolder, state: initialAuthState, saveCreds: initialSaveCreds, generateQr, version }) {
    let socket;
    let restartCount = 0;
    let completed = false;
    let authState = initialAuthState;
    let saveCredsHandler = initialSaveCreds;
    let saveCredentials = Promise.resolve();
    let saveError;

    activePairings.attach(sessionId, () => {
        completed = true;
        try { socket?.ws.close(); } catch {}
    });
    const start = () => {
        if (completed) return;
        activePairings.set(sessionId, {
            status: restartCount ? 'linking' : 'connecting',
            message: restartCount ? 'Reconnecting to WhatsApp...' : 'Connecting to WhatsApp...'
        });

        socket = makeWASocket({
            ...(version ? { version } : {}),
            ...(proxyAgent ? { agent: proxyAgent, fetchAgent: proxyAgent } : {}),
            auth: authState,
            printQRInTerminal: false,
            logger: pino({ level: 'warn' }),
            browser: Browsers.macOS('Desktop'),
            syncFullHistory: false,
        });

        const currentSocket = socket;

        currentSocket.ev.on('creds.update', (update) => {
            if (completed || currentSocket !== socket) return;
            saveCredentials = saveCredentials
                .then(() => saveCredsHandler(update))
                .catch((error) => {
                    saveError = error;
                    console.error(`Could not save credentials for session ${sessionId}:`, error);
                });
        });

        currentSocket.ev.on('connection.update', async (update) => {
            const { connection, qr, lastDisconnect } = update;
            try {
                if (currentSocket !== socket || completed) return;

                if (qr && generateQr) {
                    const qrDataUrl = await qrcode.toDataURL(qr);
                    activePairings.set(sessionId, {
                        status: 'waiting',
                        qr: qrDataUrl,
                        message: 'Scan the QR code with WhatsApp to connect.'
                    });
                }

                if (connection === 'open') {
                    activePairings.set(sessionId, {
                        status: 'linking',
                        message: 'WhatsApp linked. Saving your session...'
                    });

                    await saveCredentials;
                    if (saveError) throw new Error('Could not save WhatsApp session credentials');
                    await delay(3000);
                    if (completed || currentSocket !== socket) return;
                    const files = fs.readdirSync(sessionFolder);
                    const sessionObj = {};
                    for (const file of files) {
                        if (file !== '.done') {
                            sessionObj[file] = fs.readFileSync(path.join(sessionFolder, file), 'utf8');
                        }
                    }

                    const base64Session = Buffer.from(JSON.stringify(sessionObj)).toString('base64');
                    const protectedData = protectSession(sessionName, base64Session);

                    if (!process.env.MONGO_URI || mongoose.connection.readyState !== 1) {
                        throw new Error('MongoDB is required to save named pairing sessions.');
                    }

                    await Session.create({
                        sessionId: randomUUID(),
                        sessionName,
                        sessionData: protectedData
                    });

                    completed = true;
                    activePairings.set(sessionId, {
                        status: 'connected',
                        sessionName,
                        message: `Session "${sessionName}" linked and saved!`
                    });

                    // ─── AUTO WELCOME MESSAGES ──────────────────────────────
                    try {
                        const rawId = currentSocket.user?.id || '';
                        const pairedNumber = rawId.includes(':')
                            ? rawId.split(':')[0] + '@s.whatsapp.net'
                            : rawId.replace(/@.*/, '') + '@s.whatsapp.net';

                        const ownerNum = (process.env.OWNER_NUMBER || '').replace(/[^0-9]/g, '');
                        const ownerJid = ownerNum ? ownerNum + '@s.whatsapp.net' : null;
                        const ownerInstagram = process.env.OWNER_INSTAGRAM || '@xymbot';
                        const supportNum = (process.env.SUPPORT_NUMBER || ownerNum || '').replace(/[^0-9]/g, '');
                        const supportJid = supportNum ? supportNum + '@s.whatsapp.net' : null;

                        const greeting =
`╔══════════════════════════╗
║   🤖  *XYMBOT CONNECTED*   ║
╚══════════════════════════╝

✅ Your WhatsApp has been successfully paired!

━━━━━━━━━━━━━━━━━━━━━━━━━
📋 *Session Name:* ${sessionName}
━━━━━━━━━━━━━━━━━━━━━━━━━

📞 *Customer Support:* ${supportJid ? '+' + supportNum : 'N/A'}
📸 *Instagram:* ${ownerInstagram}

━━━━━━━━━━━━━━━━━━━━━━━━━
_Powered by Xymbot_ 🚀`;

                        // Send to paired number
                        await currentSocket.sendMessage(pairedNumber, { text: greeting });

                        // Also notify the owner
                        if (ownerJid && ownerJid !== pairedNumber) {
                            await currentSocket.sendMessage(ownerJid, {
                                text: `🔔 *New Xymbot Session Connected!*\n\n📋 Session: *${sessionName}*\n📱 Number: +${rawId.split(':')[0]}\n\n_A new device has just paired via your Xymbot portal._`
                            });
                        }

                        console.log('Welcome messages sent.');
                    } catch (msgErr) {
                        console.error('⚠️ Could not send welcome messages:', msgErr.message);
                        // Non-fatal — session is still saved
                    }
                    // ────────────────────────────────────────────────────────

                    cleanupFolder(sessionFolder);
                    try { currentSocket.ws.close(); } catch (_) {}
                } else if (connection === 'close') {
                    if (activePairings.get(sessionId)?.status === 'connected') return;

                    const statusCode = lastDisconnect?.error?.output?.statusCode
                        || lastDisconnect?.error?.statusCode
                        || (String(lastDisconnect?.error?.message || '').includes('515') ? 515 : null);
                    const detail = lastDisconnect?.error?.message || 'WhatsApp connection closed';
                    console.error(`❌ Socket closed for ${sessionId} | statusCode=${statusCode} | detail=${detail}`);
                    const isRestartRequired = statusCode === 515
                        || statusCode === DisconnectReason?.restartRequired
                        || String(detail).includes('515')
                        || String(detail).toLowerCase().includes('restart required');

                    if (isRestartRequired && restartCount < 5) {
                        restartCount += 1;
                        activePairings.set(sessionId, {
                            status: 'linking',
                            message: 'WhatsApp requested connection restart. Reconnecting...'
                        });
                        await saveCredentials;
                        await delay(2000);
                        if (!completed) {
                            try {
                                const refreshedAuth = await useMultiFileAuthState(sessionFolder);
                                authState = refreshedAuth.state;
                                saveCredsHandler = refreshedAuth.saveCreds;
                            } catch (refreshErr) {
                                console.warn('Could not refresh auth state from disk:', refreshErr.message);
                            }
                            start();
                        }
                        return;
                    }

                    cleanupFolder(sessionFolder);
                    activePairings.set(sessionId, {
                        status: 'error',
                        error: `Connection closed: ${detail}`,
                        message: `Connection closed: ${detail}`
                    });
                }
            } catch (error) {
                cleanupFolder(sessionFolder);
                activePairings.set(sessionId, {
                    status: 'error',
                    error: 'Failed to complete session.',
                    message: 'Failed to complete session.'
                });
            }
        });

        return currentSocket;
    };

    return start();
}

app.post('/pair', async (req, res) => {
    let phone = req.body?.phone;
    if (!phone) return res.status(400).json({ error: 'Phone number is required' });
    if (typeof phone !== 'string' || !/^[1-9][0-9]{6,14}$/.test(phone)) {
        return res.status(400).json({ error: 'Enter 7–15 digits including country code.' });
    }

    const sessionName = normalizeSessionName(req.body?.custom);
    if (!sessionName) {
        return res.status(400).json({ error: 'Enter a valid custom session name (3-40 alphanumeric chars).' });
    }

    if (!ensureMongoReady(res, 'MongoDB is required for named sessions.')) return;

    const job = beginPairing(res);
    if (!job) return;
    const { sessionId, sessionFolder } = job;
    activePairings.set(sessionId, { status: 'connecting', message: 'Connecting to WhatsApp...' });

    try {
        if (await Session.exists({ sessionName })) {
            cleanupFolder(sessionFolder);
            activePairings.delete(sessionId);
            return res.status(409).json({ error: 'This custom session name is already in use.' });
        }

        const [{ state, saveCreds }, version] = await Promise.all([
            useMultiFileAuthState(sessionFolder),
            getBaileysVersion()
        ]);
        const socket = startPairingSocket({
            sessionId,
            sessionName,
            sessionFolder,
            state,
            saveCreds,
            generateQr: false,
            version
        });

        if (socket.authState.creds.registered) {
            activePairings.delete(sessionId);
            return res.status(400).json({ error: 'Session already registered.' });
        }

        const pairingCode = await new Promise((resolve, reject) => {
            let settled = false;
            let codeRequested = false;

            const finishResolve = (code) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                clearTimeout(fallbackTimer);
                socket.ev.off('connection.update', handleUpdate);
                resolve(code);
            };

            const finishReject = (err) => {
                if (settled) return;
                settled = true;
                clearTimeout(timeout);
                clearTimeout(fallbackTimer);
                socket.ev.off('connection.update', handleUpdate);
                reject(err);
            };

            const timeout = setTimeout(() => {
                finishReject(new Error('Pairing code generation timed out waiting for connection.'));
            }, 25000);

            const triggerCode = async () => {
                if (codeRequested || settled) return;
                codeRequested = true;
                try {
                    await delay(1500);
                    const code = await socket.requestPairingCode(phone);
                    finishResolve(code);
                } catch (err) {
                    finishReject(err);
                }
            };

            const handleUpdate = async (update) => {
                if (update.connection === 'connecting' || update.connection === 'open' || update.qr) {
                    await triggerCode();
                } else if (update.connection === 'close') {
                    finishReject(new Error(update.lastDisconnect?.error?.message || 'Socket closed before pairing code was generated.'));
                }
            };

            socket.ev.on('connection.update', handleUpdate);

            const fallbackTimer = setTimeout(() => {
                triggerCode();
            }, 4000);
        });

        const statusPayload = {
            status: 'waiting',
            code: pairingCode,
            message: 'Enter the code in WhatsApp and keep this page open.'
        };
        activePairings.set(sessionId, statusPayload);
        return res.json({ code: pairingCode, id: sessionId });
    } catch (error) {
        console.error(`Pairing failed for ${sessionId}:`, error);
        activePairings.delete(sessionId);
        const errMsg = 'Failed to generate code. Please try again.';
        activePairings.set(sessionId, { status: 'error', error: errMsg, message: errMsg });
        return res.status(502).json({ error: errMsg });
    }
});

app.post('/qr', async (req, res) => {
    const sessionName = normalizeSessionName(req.body?.custom);
    if (!sessionName) {
        return res.status(400).json({ error: 'Enter a valid custom session name (3-40 alphanumeric chars).' });
    }

    if (!ensureMongoReady(res, 'MongoDB is required for named sessions.')) return;

    const job = beginPairing(res);
    if (!job) return;
    const { sessionId, sessionFolder } = job;
    activePairings.set(sessionId, { status: 'connecting', message: 'Initializing QR session...' });

    try {
        if (await Session.exists({ sessionName })) {
            cleanupFolder(sessionFolder);
            activePairings.delete(sessionId);
            return res.status(409).json({ error: 'This custom session name is already in use.' });
        }

        const [{ state, saveCreds }, version] = await Promise.all([
            useMultiFileAuthState(sessionFolder),
            getBaileysVersion()
        ]);
        startPairingSocket({
            sessionId,
            sessionName,
            sessionFolder,
            state,
            saveCreds,
            generateQr: true,
            version
        });

        return res.json({ id: sessionId });
    } catch (error) {
        console.error(`QR initialization failed for ${sessionId}:`, error);
        activePairings.delete(sessionId);
        const errMsg = 'Failed to initialize QR session.';
        activePairings.set(sessionId, { status: 'error', error: errMsg, message: errMsg });
        return res.status(500).json({ error: errMsg });
    }
});

app.get('/status', (req, res) => {
    const id = req.query.id;
    if (!id || !activePairings.has(id)) {
        return res.json({ status: 'error', error: 'Pairing expired. Start again.', message: 'Pairing expired.' });
    }
    return res.json(activePairings.get(id));
});

app.listen(PORT, HOST, () => {
    console.log(`✅ Server running on http://${HOST}:${PORT}`);
});

export default app;

