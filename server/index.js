const express = require('express');
const cors = require('cors');
const http = require('http');
const dotenv = require('dotenv');
const helmet = require('helmet');
const morgan = require('morgan');
const mongoose = require('mongoose');
const path = require('path');
const fs = require('fs');
const { Server } = require('socket.io');
const connectDB = require('./config/db');
const issueRoutes = require('./routes/issues');
const workerRoutes = require('./routes/workers');

dotenv.config({ path: path.join(__dirname, '.env') });

const app = express();
const port = process.env.PORT || 5000;
const server = http.createServer(app);

app.use(helmet({ contentSecurityPolicy: false, crossOriginEmbedderPolicy: false }));
const clientOrigin = process.env.CLIENT_URL || 'http://localhost:5173';
const isAllowedOrigin = (origin) => {
    const isLocalDevOrigin = /^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(origin || '');
    const isCloudflareQuickTunnel = /^https:\/\/[a-z0-9-]+\.trycloudflare\.com$/i.test(origin || '');
    const isHostedDomain = /^https:\/\/[a-z0-9-]+\.(vercel\.app|onrender\.com|netlify\.app)$/i.test(origin || '');
    return !origin || origin === clientOrigin || isLocalDevOrigin || isCloudflareQuickTunnel || isHostedDomain;
};
const checkOrigin = (origin, callback) => {
    if (isAllowedOrigin(origin)) return callback(null, true);
    return callback(new Error('Origin is not allowed by CORS.'));
};
app.use(cors({ origin: checkOrigin }));
const io = new Server(server, { cors: { origin: checkOrigin } });
app.set('io', io);
app.use(express.json({ limit: '15mb' }));
app.use(express.urlencoded({ limit: '15mb', extended: true }));
app.use(morgan('dev'));

// Static files from built client
const clientDistPath = path.join(__dirname, '../client/dist');
if (fs.existsSync(clientDistPath)) {
    app.use(express.static(clientDistPath));
}

app.get('/api/health', (req, res) => {
    const connectionState = mongoose.connection.readyState;
    res.json({
        status: 'ok',
        service: 'Campus Fix API',
        storageMode: connectionState === 1 ? 'mongodb' : connectionState === 2 ? 'connecting' : 'local',
    });
});

app.use('/api/issues', (req, res, next) => {
    if (req.method !== 'GET' && process.env.MONGODB_URI && mongoose.connection.readyState === 2) {
        return res.status(503).json({ message: 'The database is still connecting. Please retry shortly.' });
    }
    return next();
});

app.use('/api/issues', issueRoutes);
app.use('/api/workers', workerRoutes);

const dns = require('dns').promises;

const DISPOSABLE_EMAIL_DOMAINS = new Set([
    'mailinator.com', 'tempmail.com', '10minutemail.com', 'guerrillamail.com', 'guerrillamailblock.com',
    'sharklasers.com', 'grr.la', 'yopmail.com', 'trashmail.com', 'trashmail.at', 'trashmail.net',
    'fakemailgenerator.com', 'fakeinbox.com', 'dispostable.com', 'throwawaymail.com', 'getairmail.com',
    'mohmal.com', 'burnermail.io', 'inboxkitten.com', 'maildrop.cc', 'getnada.com', 'temp-mail.org',
    'mytemp.email', 'dropmail.me', 'disposablemail.com', 'discard.email', 'crazymail.com', 'minuteinbox.com'
]);

const COMMON_DOMAIN_TYPOS = {
    'gmai.com': 'gmail.com', 'gmial.com': 'gmail.com', 'gamil.com': 'gmail.com',
    'gmaill.com': 'gmail.com', 'gmal.com': 'gmail.com', 'yaho.com': 'yahoo.com',
    'hotmial.com': 'hotmail.com', 'outlok.com': 'outlook.com', 'icld.com': 'icloud.com'
};

const FAKE_USERNAMES = new Set([
    'test', 'testing', 'tester', 'fake', 'fakeemail', 'asdf', 'asdfgh', 'asdfghjk',
    'dummy', 'temp', 'temporary', 'sample', 'example', 'nobody', 'noone', 'null',
    'undefined', 'none', 'noemail', 'spam', 'random', 'qwerty', '12345', '123456',
    'user', 'student', 'admin', 'administrator', 'root'
]);

const FAKE_DOMAINS = new Set([
    'fake.com', 'example.com', 'test.com', 'asdf.com', 'invalid.com', 'none.com',
    'sample.com', 'domain.com', 'xyz.com'
]);

app.post('/api/validate-email', async (req, res) => {
    try {
        const { email } = req.body;
        if (!email || typeof email !== 'string') {
            return res.status(400).json({ valid: false, message: 'Campus email address is required.' });
        }
        const trimmed = email.trim().toLowerCase();
        const parts = trimmed.split('@');
        if (parts.length !== 2 || !parts[0] || !parts[1]) {
            return res.status(400).json({ valid: false, message: 'Invalid email format. Please enter an address like yourname@gmail.com' });
        }
        const [userPart, domain] = parts;
        if (userPart.length < 2) {
            return res.status(400).json({ valid: false, message: 'Email username is too short.' });
        }
        if (FAKE_USERNAMES.has(userPart) || /^(test|fake|asdf|dummy|qwerty|none|noemail|temp\d*)[0-9_.-]*$/.test(userPart)) {
            return res.status(400).json({ valid: false, message: 'Placeholder or fake email username detected. Please enter your real email address.' });
        }
        if (COMMON_DOMAIN_TYPOS[domain]) {
            return res.status(400).json({ valid: false, message: `Domain typo detected. Did you mean @${COMMON_DOMAIN_TYPOS[domain]}?` });
        }
        if (DISPOSABLE_EMAIL_DOMAINS.has(domain) || domain.includes('tempmail') || domain.includes('disposable') || domain.includes('10minute') || domain.includes('mailinator')) {
            return res.status(400).json({ valid: false, message: 'Temporary or disposable email services are blocked. Please use your real email.' });
        }
        if (FAKE_DOMAINS.has(domain)) {
            return res.status(400).json({ valid: false, message: 'This is not an active email domain. Please enter your real email address.' });
        }

        // Live DNS MX check
        try {
            const mxRecords = await dns.resolveMx(domain);
            if (!mxRecords || mxRecords.length === 0) {
                return res.status(400).json({ valid: false, message: `The domain @${domain} does not have active mail servers.` });
            }
            const hasValidMx = mxRecords.some(r => r.exchange && r.exchange !== '.' && r.exchange !== '0 .');
            if (!hasValidMx) {
                return res.status(400).json({ valid: false, message: `The domain @${domain} does not accept emails.` });
            }
            return res.json({ valid: true, domain, verified: true });
        } catch (dnsErr) {
            if (dnsErr.code === 'ENOTFOUND' || dnsErr.code === 'NODATA') {
                return res.status(400).json({ valid: false, message: `The email domain "@${domain}" does not exist on the internet.` });
            }
            return res.json({ valid: true, warning: 'DNS check skipped' });
        }
    } catch (err) {
        return res.status(500).json({ valid: false, message: 'Email validation error. Please try again.' });
    }
});

// Fallback all non-API GET requests to index.html for SPA (Express 5 safe)
if (fs.existsSync(clientDistPath)) {
    app.use((req, res, next) => {
        if (req.method !== 'GET') return next();
        if (req.path.startsWith('/api')) return next();
        res.sendFile(path.join(clientDistPath, 'index.html'));
    });
}

app.use((error, req, res, next) => {
    console.error(error);
    res.status(error.status || 500).json({ message: error.message || 'Something went wrong.' });
});

server.listen(port, () => {
    console.log(`Campus Fix API listening on port ${port}`);
    connectDB()
        .then((connected) => {
            if (connected) io.emit('storage:ready');
            else console.warn('Campus Fix is using local JSON storage.');
        })
        .catch((error) => {
            console.error(`Database initialization failed: ${error.message}`);
        });
});

server.on('error', (error) => {
    console.error(`Campus Fix API could not listen on port ${port}: ${error.message}`);
    process.exitCode = 1;
});
